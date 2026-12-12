// seat-exec.ts — `catalyst seat exec -- COMMAND...` and `catalyst seat credential-file --out PATH`:
// hand a held account's credential to a harness without it ever reaching a terminal (CTC-12198).
//
// ⛔ THE CREDENTIAL GOES ONLY INTO THE CHILD'S ENVIRONMENT OR A MODE-600 FILE. Nothing here prints it,
// logs it or passes it in argv. Every line printed is built from the hold's names, ids and times.
//
// Both verbs call the checkout: a session this state already holds is renewed on the same account
// (the state file never keeps the credential, so a renewal is how it is fetched again), and a new
// session is checked out with the same flags `seat checkout` takes. exec then runs the command with
// the credential in its environment, renews the hold while the command runs, and keeps the hold when
// the command exits unless `--release` asks to give it back. A hold nobody renews lapses on its own
// four hours after its last checkout or renewal.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { flagBool, flagString, type ParsedArgs } from "./args.js";
import type { Ctx } from "./config.js";
import { CliError, MeError, UsageError } from "./errors.js";
import {
  api,
  askBody,
  labelForSlot,
  name,
  refusal,
  refuseOtherLiveHold,
  ensureStateDir,
  readSeatState,
  seatStateFor,
  sessionIdFlag,
  when,
  withStateLock,
  writeSeatState,
  live,
  type Issued,
  type Refused,
  type SeatState,
} from "./seat.js";
import type { ApiClient } from "./transport.js";

/** The Anthropic-protocol endpoints of the bearer providers, as the runner's provider catalog
 *  (packages/protocol/src/providers.ts in catalyst-cloud) declares them. */
export const ANTHROPIC_BASE_URLS: Record<string, string> = {
  glm: "https://api.z.ai/api/anthropic",
  qwen: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
  openrouter: "https://openrouter.ai/api",
};

/** Every variable that would make a harness use a login other than the one held. The child gets
 *  none of these from the caller's environment, only the ones the held credential sets. */
export const LOGIN_VARS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CODEX_HOME",
  "OPENAI_API_KEY",
] as const;

/** How often exec renews a hold while its command runs; a brokered Codex access token sooner. */
export const RENEW_EVERY_MS = 60 * 60_000;
const RENEW_MARGIN_MS = 5 * 60_000;
const RENEW_FLOOR_MS = 60_000;
/** How long exec waits after a renewal that failed for a reason that can pass, plus a random part of
 *  the spread, so seats started together do not ask together. */
export const RENEW_RETRY_MS = 5 * 60_000;
export const RENEW_RETRY_SPREAD_MS = 60_000;

type Credential =
  | { authKind: "claude_setup_token"; setupToken: string }
  | { authKind: "anthropic_bearer"; provider: string; authToken: string }
  | { authKind: "codex_auth_json"; authJson: string; accessExpiresAtMs?: number }
  | { authKind: string; [key: string]: unknown };

type Held = Issued & { credential?: Credential };

/** The child process seam: tests replace `run` to see the command and environment it would get. */
export const seatChild = {
  run: (command: string, argv: string[], env: NodeJS.ProcessEnv): Promise<number> =>
    new Promise((done, fail) => {
      const child = spawn(command, argv, { stdio: "inherit", env });
      const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
      const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((sig) => [sig, forward(sig)] as const);
      for (const [sig, h] of handlers) process.on(sig, h);
      const off = () => {
        for (const [sig, h] of handlers) process.off(sig, h);
      };
      child.on("error", (err) => {
        off();
        fail(new CliError(`seat exec could not start ${command}: ${err.message}`, "seat-exec-start"));
      });
      child.on("exit", (code, signal) => {
        off();
        done(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1));
      });
    }),
};

/** Write `content` at `path`, mode 600 from its first byte, replacing the old file in one rename. */
export function writePrivateFile(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}

/** The environment a harness needs for this credential, and the Codex auth file when it is one. */
export function credentialEnv(
  credential: Credential,
  codexHome: string | undefined,
): { env: Record<string, string>; authJson?: string } {
  switch (credential.authKind) {
    case "claude_setup_token": {
      const c = credential as { setupToken: string };
      return { env: { CLAUDE_CODE_OAUTH_TOKEN: c.setupToken } };
    }
    case "anthropic_bearer": {
      const c = credential as { provider: string; authToken: string };
      if (c.provider === "anthropic") return { env: { ANTHROPIC_API_KEY: c.authToken } };
      const base = ANTHROPIC_BASE_URLS[c.provider];
      if (base === undefined)
        throw new CliError(`seat cannot deliver a ${c.provider} key: no endpoint is known for that provider`, "seat-unknown-endpoint");
      return { env: { ANTHROPIC_AUTH_TOKEN: c.authToken, ANTHROPIC_BASE_URL: base } };
    }
    case "codex_auth_json": {
      const c = credential as { authJson: string };
      if (codexHome === undefined)
        throw new UsageError("a Codex account needs --codex-home DIR: its auth.json is written there at mode 600");
      return { env: { CODEX_HOME: codexHome }, authJson: c.authJson };
    }
    default:
      throw new CliError(`seat cannot deliver a ${credential.authKind} credential`, "seat-unsupported-credential");
  }
}

function writeCodexHome(dir: string, authJson: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writePrivateFile(join(dir, "auth.json"), authJson);
}

/** The delay before the next renewal: hourly, or 5 minutes before a brokered access token ends. */
export function nextRenewDelay(credential: Credential | undefined, nowMs: number): number {
  const access = (credential as { accessExpiresAtMs?: unknown } | undefined)?.accessExpiresAtMs;
  if (typeof access !== "number") return RENEW_EVERY_MS;
  return Math.max(RENEW_FLOOR_MS, Math.min(RENEW_EVERY_MS, access - nowMs - RENEW_MARGIN_MS));
}

/** Whether a failed renewal can pass by itself: the cloud or the login service was not reached, did
 *  not finish its answer, or answered 429 or 5xx. Everything else, a refusal above all, is final. */
export function canPass(err: unknown): boolean {
  if (err instanceof MeError) return err.kind !== "http";
  if (!(err instanceof CliError)) return false;
  if (err.status !== undefined) return err.status === 429 || err.status >= 500;
  return err.code === "network" || err.code === "shape";
}

/** The delay before a failed renewal is tried again: what the server asked for when that is longer,
 *  never more than the hour after which exec would ask anyway. */
export function retryDelay(err: unknown, random = Math.random()): number {
  const asked = err instanceof CliError ? (err.retryAfterMs ?? 0) : 0;
  return Math.min(RENEW_EVERY_MS, Math.max(RENEW_RETRY_MS, asked) + random * RENEW_RETRY_SPREAD_MS);
}

interface Obtained {
  /** True when this call took a new hold rather than renewing one the state already held. */
  fresh: boolean;
  client: ApiClient;
  path: string;
  sessionId: string;
  provider: string;
  held: Held;
  label: string | null;
}

/**
 * Check out (or renew) the hold and return its credential, writing the state file. A session the
 * state holds, live or lapsed, is asked for again on the same account, so a refusal there means the
 * hold ended and could not be taken back.
 */
async function obtain(
  verb: string,
  args: ParsedArgs,
  ctx: Ctx,
  /** `renewHeld`: renew only this session on this account, the ones the running command has. */
  opts: { renewHeld?: { sessionId: string; provider: string; accountSlot: string } } = {},
): Promise<Obtained | number> {
  const { path, held: state } = seatStateFor(args, ctx);
  const flagged = sessionIdFlag(args);
  const client = api(args, ctx);
  let same = state !== null && (flagged === undefined || flagged === state.sessionId);
  // The in-process renewal renews what the command started on: the checkout flags that drew it are
  // never compared again. The state can hold something else by now, another account under the same
  // session included, and that belongs to whoever checked it out: nothing is asked for it here.
  const own = opts.renewHeld;
  if (own !== undefined) {
    if (!same || state?.sessionId !== own.sessionId) throw new CliError("the held session left this state", "seat-state-moved");
    if (state.provider !== own.provider || state.accountSlot !== own.accountSlot)
      throw new CliError("this state now holds another account", "seat-state-moved");
  }
  // A checkout flag that disagrees with the held session is never dropped silently: a live hold is
  // refused by name, and a lapsed one is replaced by a fresh checkout that honours the flags.
  if (own === undefined && same && state !== null && heldSessionDisagrees(args, state)) {
    if (live(state, ctx))
      throw new UsageError(
        `this state holds ${name(state.label, state.accountSlot)} (${state.provider}) for session ${state.sessionId}; ` +
          "drop --provider, --account, --size, --stage and --harness to use it, release it, or pass --state NAME or --session-id ID for another session",
      );
    same = false;
  }
  // A hold is never asked for unless this state can record it.
  ensureStateDir(path);
  let sessionId: string;
  let body: Record<string, unknown>;
  if (same && state !== null) {
    sessionId = state.sessionId;
    body = { provider: state.provider, accountSlot: state.accountSlot };
  } else {
    refuseOtherLiveHold(state, flagged, ctx);
    sessionId = flagged ?? randomUUID();
    body = await askBody(args, ctx, client);
  }
  const res = await client.postJson<Held | Refused>(
    "/api/v1/agent/credential-checkout",
    { sessionId, ...body },
    { accept: [409] },
  );
  if (res.status !== 200 || (res.body.outcome !== "issued" && res.body.outcome !== "renewed")) {
    if (same && state !== null && state.expiresAtMs <= ctx.now().getTime())
      ctx.stderr(
        `seat ${verb}: the hold on ${name(state.label, state.accountSlot)} ended ${when(state.expiresAtMs, ctx)} and could not be taken again`,
      );
    return refusal(verb, res.body as Refused, ctx);
  }
  const issued = res.body as Held;
  if (issued.credential === undefined)
    throw new CliError(`seat ${verb}: the cloud returned a hold with no credential`, "seat-no-credential");
  // The running command keeps the login it started with, so a renewal that answers with another
  // account is given back and changes nothing here.
  if (own !== undefined && issued.accountSlot !== own.accountSlot) {
    const back = await releaseQuietly({ fresh: true, client, path, sessionId, provider: issued.provider, held: issued, label: null }, quiet(ctx));
    throw new CliError(
      "the cloud offered another account" +
        (back ? "" : `, and its hold ${issued.holdId} could not be given back; it lapses ${when(issued.expiresAtMs, ctx)}`),
      "seat-account-changed",
    );
  }
  const label = await labelForSlot(client, issued.accountSlot);
  const got: Obtained = { fresh: !same, client, path, sessionId, provider: issued.provider, held: issued, label };
  try {
    writeSeatState(path, {
      sessionId,
      provider: issued.provider,
      ...(issued.credentialProvider ? { credentialProvider: issued.credentialProvider } : {}),
      accountSlot: issued.accountSlot,
      label,
      holdId: issued.holdId,
      expiresAtMs: issued.expiresAtMs,
    });
  } catch (err) {
    // A fresh hold this state cannot record is given back now rather than left to lapse unseen; a
    // renewed one stays recorded under its earlier end.
    if (got.fresh) await releaseQuietly(got, ctx);
    throw new CliError(
      `seat ${verb}: ${path} could not record hold ${issued.holdId} of session ${sessionId} (${err instanceof Error ? err.message : String(err)})`,
      "seat-state-unsaved",
    );
  }
  return got;
}

/** Whether a checkout flag names something other than the session this state holds. */
function heldSessionDisagrees(args: ParsedArgs, state: SeatState): boolean {
  const provider = flagString(args, "provider");
  const account = flagString(args, "account");
  if (provider !== undefined && provider !== state.provider) return true;
  if (account !== undefined && account !== state.label) return true;
  return ["size", "stage", "harness"].some((f) => flagString(args, f) !== undefined);
}

/** Whether this exec will be handed a Codex account: asked for, or the session the state holds. */
function expectsCodex(args: ParsedArgs, ctx: Ctx): boolean {
  const provider = flagString(args, "provider");
  if (provider !== undefined) return provider === "codex";
  const { held } = seatStateFor(args, ctx);
  const flagged = sessionIdFlag(args);
  return held !== null && (flagged === undefined || flagged === held.sessionId) && (held.credentialProvider ?? held.provider) === "codex";
}

function holdLine(o: Obtained, ctx: Ctx): string {
  return `${o.held.outcome} ${o.provider} account ${name(o.label, o.held.accountSlot)}: session ${o.sessionId}, hold ${o.held.holdId}, ends ${when(o.held.expiresAtMs, ctx)}`;
}

/** `seat exec [checkout flags] [--codex-home DIR] [--release] -- COMMAND...` */
export async function execWithCredential(args: ParsedArgs, ctx: Ctx, command: string[]): Promise<number> {
  const [cmd, ...argv] = command;
  if (cmd === undefined) throw new UsageError("seat exec needs a command after --, for example: catalyst seat exec --provider claude -- claude");
  const codexFlag = flagString(args, "codex-home");
  const codexHome = codexFlag === undefined ? undefined : resolve(codexFlag);
  // Refused before any request, so a missing flag never costs a hold the session already has.
  if (codexHome === undefined && expectsCodex(args, ctx))
    throw new UsageError("a Codex account needs --codex-home DIR: its auth.json is written there at mode 600");
  const got = await obtain("exec", args, ctx);
  if (typeof got === "number") return got;
  let delivered: { env: Record<string, string>; authJson?: string };
  try {
    delivered = credentialEnv(got.held.credential!, codexHome);
  } catch (err) {
    // Only a hold this exec took is given back; a renewed one stays the session's.
    if (got.fresh) await releaseQuietly(got, ctx);
    throw err;
  }
  if (delivered.authJson !== undefined) writeCodexHome(codexHome!, delivered.authJson);
  ctx.stderr(`seat exec: ${holdLine(got, ctx)}`);

  const env: NodeJS.ProcessEnv = { ...ctx.env };
  for (const v of LOGIN_VARS) delete env[v];
  Object.assign(env, delivered.env, { CATALYST_SEAT_SESSION: got.sessionId });

  // Renew while the command runs, so a long session keeps its hold and a Codex home keeps a live
  // access token. A failure that can pass is tried again until it does; a final one ends the
  // renewals. The command keeps the credential it has either way. The terminal may be showing the
  // command's own screen, so only the start and the end of a failing stretch are reported.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retrying = false;
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  const schedule = (delayMs: number) => {
    timer = setTimeout(() => void (inFlight = renewNow()), delayMs);
    timer.unref?.();
  };
  const renewNow = async () => {
    const said: string[] = [];
    try {
      const again = await obtain("exec", args, quiet(ctx, said), {
        renewHeld: { sessionId: got.sessionId, provider: got.provider, accountSlot: got.held.accountSlot },
      });
      // Recorded even after the command exited, so --release gives back the hold that is live now.
      if (typeof again !== "number") got.held = again.held;
      // The command exited while this renewal was in flight: change nothing else after it.
      if (stopped) return;
      if (typeof again === "number") throw new CliError(said.at(-1) ?? "refused", "seat-renew-refused");
      const next = credentialEnv(again.held.credential!, codexHome);
      if (next.authJson !== undefined) writeCodexHome(codexHome!, next.authJson);
      if (retrying) ctx.stderr(`seat exec: the hold is renewed again; it ends ${when(got.held.expiresAtMs, ctx)}`);
      retrying = false;
      schedule(nextRenewDelay(again.held.credential, ctx.now().getTime()));
    } catch (err) {
      if (stopped) return;
      const why = err instanceof Error ? err.message : String(err);
      const ends = when(got.held.expiresAtMs, ctx);
      if (canPass(err)) {
        const delay = retryDelay(err);
        if (!retrying)
          ctx.stderr(`seat exec: the hold could not be renewed yet (${why}); the next try is in ${Math.round(delay / 60_000)} minutes; it ends ${ends}`);
        retrying = true;
        schedule(delay);
        return;
      }
      ctx.stderr(
        `seat exec: the hold could not be renewed and is not tried again (${why}); the command keeps running, and the hold ends ${ends} unless catalyst seat renew succeeds`,
      );
    }
  };
  schedule(nextRenewDelay(got.held.credential, ctx.now().getTime()));
  try {
    return await seatChild.run(cmd, argv, env);
  } finally {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    // --release gives the hold back however the command ended, a command that could not start
    // included. The brokered access token goes with the hold: nothing stays readable at rest.
    if (flagBool(args, "release")) {
      const authPath = delivered.authJson === undefined ? undefined : join(codexHome!, "auth.json");
      try {
        if (authPath !== undefined) rmSync(authPath, { force: true });
      } catch (err) {
        // The hold is still given back; the file is the person's to remove.
        ctx.stderr(`seat exec: could not remove ${authPath} (${(err as NodeJS.ErrnoException).code ?? "error"}); it holds a login, so remove it yourself`);
      }
      // A renewal in flight may still be granted a hold; its requests end by their own timeouts.
      await inFlight;
      await releaseQuietly(got, ctx);
    }
  }
}

/** `seat credential-file --out PATH [checkout flags]`: the credential in a mode-600 file. A Codex
 *  account's file is its auth.json; any other is `NAME=value` lines a launcher can read. */
export async function credentialFile(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const outFlag = flagString(args, "out");
  if (outFlag === undefined) throw new UsageError("seat credential-file needs --out PATH");
  const out = resolve(outFlag);
  let dirOk = false;
  try {
    dirOk = statSync(dirname(out)).isDirectory();
  } catch {
    dirOk = false;
  }
  if (!dirOk) throw new UsageError(`the directory for --out does not exist: ${dirname(out)}`);
  try {
    if (statSync(out).isDirectory()) throw new UsageError(`--out names a directory: ${out}`);
  } catch (err) {
    if (err instanceof UsageError) throw err;
  }
  const got = await obtain("credential-file", args, ctx);
  if (typeof got === "number") return got;
  const credential = got.held.credential!;
  let content: string;
  if (credential.authKind === "codex_auth_json") content = (credential as { authJson: string }).authJson;
  else {
    let delivered: { env: Record<string, string> };
    try {
      delivered = credentialEnv(credential, undefined);
    } catch (err) {
      if (got.fresh) await releaseQuietly(got, ctx);
      throw err;
    }
    content = Object.entries(delivered.env)
      .map(([k, v]) => `${k}=${v}\n`)
      .join("");
  }
  writePrivateFile(out, content);
  if (args.json)
    ctx.stdout(
      JSON.stringify({
        outcome: got.held.outcome,
        sessionId: got.sessionId,
        provider: got.provider,
        accountSlot: got.held.accountSlot,
        label: got.label,
        holdId: got.held.holdId,
        expiresAtMs: got.held.expiresAtMs,
        file: out,
        format: credential.authKind === "codex_auth_json" ? "codex-auth-json" : "env",
      }),
    );
  else ctx.stdout(`${holdLine(got, ctx)}; credential written to ${out} (mode 600)`);
  return 0;
}

/** The same context with nothing printed; what it would have said on stderr is kept in `said`. */
function quiet(ctx: Ctx, said: string[] = []): Ctx {
  return { ...ctx, stdout: () => {}, stderr: (line) => void said.push(line) };
}

/** Forget the session only if the state still records the hold just released: a newer hold saved to
 *  the same state meanwhile keeps its record. */
function forgetIfStillHeld(got: Obtained): void {
  try {
    withStateLock(got.path, () => {
      const current = readSeatState(got.path);
      if (current !== null && current.sessionId === got.sessionId && current.holdId === got.held.holdId)
        rmSync(got.path, { force: true });
    });
  } catch {
    // An unreadable or locked state is left as it is: it may record a live hold.
  }
}

/** Give a hold back, reporting a failure instead of throwing. True when the cloud says it is released. */
async function releaseQuietly(got: Obtained, ctx: Ctx): Promise<boolean> {
  try {
    const res = await got.client.postJson<{ outcome: string }>(
      "/api/v1/agent/credential-release",
      { accountSlot: got.held.accountSlot, holdId: got.held.holdId },
      { accept: [403, 404] },
    );
    if (res.body.outcome === "released" || res.body.outcome === "already-released") {
      forgetIfStillHeld(got);
      ctx.stderr(`seat: released ${name(got.label, got.held.accountSlot)}: hold ${got.held.holdId}`);
      return true;
    }
  } catch {
    // reported below
  }
  ctx.stderr(`seat: could not release hold ${got.held.holdId}; it lapses ${when(got.held.expiresAtMs, ctx)}`);
  return false;
}
