// seat.ts — `catalyst seat checkout|preview|status|renew|release`: ask the cloud for an AI account's
// credential, see what it would hand out, and hold, renew or give back that hold (CTC-12197).
//
// ⛔ THE CREDENTIAL NEVER REACHES STDOUT OR STDERR UNLESS `--print-credential` ASKS FOR IT. Every
// line these verbs print is built from the hold's names, ids and times. The state file keeps the
// session, never the credential.
//
// The session id and its hold are kept in a mode-600 state file, so renew, status and release need
// no flags. A `--session-id` with no `--state` keeps that session in its own file, so callers that
// share a home and name their sessions never collide. `--state NAME` (or CATALYST_SEAT_STATE) picks a
// file by name; checkout and renew refuse to replace a live hold of another session in it.
import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { flagBool, flagString, positionals, type ParsedArgs } from "./args.js";
import { DEFAULT_BASE_URL, requireConfig, type Ctx } from "./config.js";
import { CliError, UsageError } from "./errors.js";
import { needsNewerCloud, type CodingAccount } from "./execution.js";
import { ApiClient, apiClient } from "./transport.js";
import { credentialFile, execWithCredential } from "./seat-exec.js";

const HARNESSES = new Set(["claude", "codex", "opencode"]);
const TOKEN = /^[A-Za-z0-9._-]{1,128}$/;
const STATE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const LAPSING_SOON_MS = 30 * 60_000;

export const SEAT_USAGE =
  "seat <checkout [--provider P [--account LABEL]] [--size big|med] [--stage STAGE] [--harness claude,codex,opencode] [--session-id ID] [--print-credential]" +
  " | preview [--provider P [--account LABEL]] [--size big|med] [--stage STAGE] [--harness claude,codex,opencode] [--session-id ID]" +
  " | status [--session-id ID | --all] | renew [--session-id ID --provider P] [--print-credential] | release [--session-id ID]" +
  " | exec [as checkout] [--codex-home DIR] [--release] -- COMMAND... | credential-file --out PATH [as checkout]>" +
  " [--state NAME] [--key-env NAME] [--json]";

/** What the state file keeps: the session and its hold, never the credential. */
export interface SeatState {
  sessionId: string;
  provider: string;
  credentialProvider?: string;
  accountSlot: string;
  label: string | null;
  holdId: string;
  expiresAtMs: number;
}

export interface Issued {
  outcome: "issued" | "renewed";
  provider: string;
  credentialProvider?: string;
  accountSlot: string;
  holdId: string;
  expiresAtMs: number;
  model?: string;
  effort?: string;
  harness?: string;
  [key: string]: unknown;
}

export interface Refused {
  outcome: string;
  reason?: string;
  detail?: string;
  holdId?: string;
  error?: string;
}

/** GET /api/v1/coding-accounts/explain: what a checkout would do, with no hold and no credential. */
interface Explain {
  provider: string;
  credentialProvider?: string;
  wouldIssue: boolean;
  outcome: "issue" | "renew" | "refuse";
  refusedReason?: string;
  refusedDetail?: string;
  candidate: {
    accountSlot: string;
    probability: number | null;
    window5h?: { usedPercent: number | null };
    window7d?: { usedPercent: number | null };
  } | null;
  considered?: { accountSlot: string; eligible: boolean; reasons: string[] }[];
  [key: string]: unknown;
}

/** The same route's answer to a sized ask (no provider): a weighted draw over every runnable
 *  provider's accounts. It names each candidate's chance and picks none. */
interface ExplainDraw {
  provider: null;
  outcome: "issue" | "refuse";
  refusedReason?: string;
  draw?: {
    size?: string | null;
    stage?: string;
    candidates: {
      provider: string;
      accountSlot: string;
      probability: number;
      projectedSevenDayPercent?: number | null;
      liveHolds?: number;
    }[];
  };
  [key: string]: unknown;
}

interface StatusHold {
  sessionId: string;
  holdId: string;
  accountSlot: string;
  label: string | null;
  provider: string;
  expiresAtMs: number;
  expiresInMs: number;
  lapsingSoon: boolean;
  usage?: {
    fiveHourPercent: number | null;
    sevenDayPercent: number | null;
    fiveHourResetsAtMs?: number | null;
    sevenDayResetsAtMs?: number | null;
    observedAtMs?: number | null;
  };
}

export async function cmdSeat(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const [action, ...extra] = positionals(args);
  // CTC-12198 — exec takes the command after `--`; credential-file takes none.
  if (action === "exec") return execWithCredential(args, ctx, extra);
  if (action === "credential-file" && extra.length === 0) return credentialFile(args, ctx);
  if (extra.length > 0) throw new UsageError(SEAT_USAGE);
  switch (action) {
    case "checkout":
      return checkout(args, ctx);
    case "preview":
      return preview(args, ctx);
    case "status":
      return status(args, ctx);
    case "renew":
      return renew(args, ctx);
    case "release":
      return release(args, ctx);
    default:
      throw new UsageError(SEAT_USAGE);
  }
}

// ── state file ───────────────────────────────────────────────────────────────────────────────────

export function seatStatePath(args: ParsedArgs, ctx: Ctx): string {
  const name = flagString(args, "state") ?? ctx.env.CATALYST_SEAT_STATE ?? "default";
  if (!STATE_NAME.test(name))
    throw new UsageError("--state must be one token of at most 64 letters, digits, dots, underscores or hyphens");
  const root = ctx.env.XDG_STATE_HOME ?? join(ctx.home, ".local", "state");
  return join(root, "catalyst", "seat", `${name}.json`);
}

/**
 * The state a verb works on. An explicit `--state` (or CATALYST_SEAT_STATE) names the file. Otherwise
 * a `--session-id` uses the default file when it already holds that session, else that session's own
 * file, so a second named session never overwrites the first.
 */
export function seatStateFor(
  args: ParsedArgs,
  ctx: Ctx,
  opts: { tolerant?: boolean } = {},
): { path: string; held: SeatState | null } {
  // A verb that names its session explicitly (status, release --session-id) reads the state only as
  // a convenience, so an unusable file never blocks the recovery the unusable-file error names.
  const read = (path: string): SeatState | null => {
    if (!opts.tolerant) return readSeatState(path);
    try {
      return readSeatState(path);
    } catch {
      return null;
    }
  };
  const base = seatStatePath(args, ctx);
  const sessionId = sessionIdFlag(args);
  if (flagString(args, "state") !== undefined || ctx.env.CATALYST_SEAT_STATE !== undefined || sessionId === undefined)
    return { path: base, held: read(base) };
  const named = read(base);
  if (named?.sessionId === sessionId) return { path: base, held: named };
  const own = join(dirname(base), `session-${sessionId}.json`);
  return { path: own, held: read(own) };
}

/** checkout and renew never replace a live hold of another session: it would be forgotten. */
export function refuseOtherLiveHold(held: SeatState | null, sessionId: string | undefined, ctx: Ctx): void {
  if (!live(held, ctx) || held.sessionId === sessionId) return;
  throw new UsageError(
    `this state already holds ${name(held.label, held.accountSlot)} for session ${held.sessionId} until ${new Date(held.expiresAtMs).toISOString()}; ` +
      "run catalyst seat renew or catalyst seat release for it, or pass --state NAME to keep another session in its own file",
  );
}

/** A missing file is no state. An unreadable or malformed one is an error: it may record a live
 *  hold, so it is never treated as empty and overwritten. */
export function readSeatState(path: string): SeatState | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    // No file, or no directory to hold one: no state yet. ensureStateDir reports an unusable path.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw invalidState(path, err instanceof Error ? err.message : String(err));
  }
  let v: Partial<SeatState>;
  try {
    v = JSON.parse(text) as Partial<SeatState>;
  } catch {
    throw invalidState(path, "it is not JSON");
  }
  if (
    v === null ||
    typeof v !== "object" ||
    typeof v.sessionId !== "string" ||
    typeof v.provider !== "string" ||
    typeof v.accountSlot !== "string" ||
    typeof v.holdId !== "string" ||
    typeof v.expiresAtMs !== "number"
  )
    throw invalidState(path, "it is not a seat record");
  {
    return {
      sessionId: v.sessionId,
      provider: v.provider,
      ...(typeof v.credentialProvider === "string" ? { credentialProvider: v.credentialProvider } : {}),
      accountSlot: v.accountSlot,
      label: typeof v.label === "string" ? v.label : null,
      holdId: v.holdId,
      expiresAtMs: v.expiresAtMs,
    };
  }
}

function invalidState(path: string, why: string): CliError {
  return new CliError(
    `the seat state file ${path} cannot be used: ${why}. It may record a live hold, so nothing replaces it; ` +
      "check it with catalyst seat status --all, then remove the file to start over",
    "seat-state-invalid",
  );
}

/** The state directory exists, is 700 and writable: checked before a hold is asked for, so a hold
 *  is never granted to a state that cannot record it. */
export function ensureStateDir(path: string): void {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    accessSync(dir, constants.W_OK);
  } catch (err) {
    throw new CliError(
      `the seat state directory ${dir} is not usable: ${err instanceof Error ? err.message : String(err)}. Nothing was asked for`,
      "seat-state-dir",
    );
  }
}

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/** One writer per state file: every write and every delete of it runs under `<state>.lock`. */
export function withStateLock<T>(path: string, fn: () => T): T {
  ensureStateDir(path);
  const lock = `${path}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    // Every pass, including one after a stale lock was moved aside, is bounded by the same deadline.
    if (Date.now() > deadline)
      throw new CliError(
        `the seat state ${path} is locked by another catalyst seat command (${lock}); try again, or remove the lock if none is running`,
        "seat-state-locked",
      );
    try {
      writeFileSync(lock, String(process.pid), { mode: 0o600, flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (takeStaleLock(lock)) continue;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    // A failed unlock never replaces the error fn threw; a stale lock is cleared by the next writer.
    try {
      rmSync(lock, { force: true });
    } catch {
      // keep fn's own outcome
    }
  }
}

/** A lock is stale only when it is old AND its writer is gone. It is moved aside under a unique
 *  name first, and removed only if what was moved is still the stale lock that was read, so two
 *  waiters never both clear it and a fresh lock is never removed. */
function takeStaleLock(lock: string): boolean {
  let raw: string;
  try {
    if (Date.now() - statSync(lock).mtimeMs <= LOCK_STALE_MS) return false;
    raw = readFileSync(lock, "utf8");
  } catch {
    return true;
  }
  // An old lock whose content names no live pid (empty, garbage, or a gone process) is stale.
  const pid = Number(raw.trim());
  if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return false;
  const aside = `${lock}.stale.${process.pid}.${randomUUID()}`;
  try {
    renameSync(lock, aside);
  } catch {
    return true;
  }
  let moved = "";
  try {
    moved = readFileSync(aside, "utf8");
  } catch {
    return true;
  }
  if (moved === raw) rmSync(aside, { force: true });
  else {
    // Another waiter cleared the stale lock and took a fresh one: put that one back, untouched.
    try {
      renameSync(aside, lock);
    } catch {
      // A newer lock already sits there; the moved one belongs to a writer that will remove its own.
    }
  }
  return true;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function writeSeatState(path: string, state: SeatState): void {
  withStateLock(path, () => {
    const tmp = `${path}.${process.pid}.tmp`;
    // A leftover temp file could carry a looser mode; remove it so `wx` creates a fresh file at 600
    // before any byte is written. A failed write or rename never leaves the temp file behind.
    rmSync(tmp, { force: true });
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // keep the write or rename error: it is the one that says what went wrong
      }
      throw err;
    }
  });
}

// ── shared pieces ────────────────────────────────────────────────────────────────────────────────

export function api(args: ParsedArgs, ctx: Ctx): ApiClient {
  const keyEnv = flagString(args, "key-env");
  if (keyEnv === undefined) return apiClient(requireConfig(ctx), ctx);
  if (!/^[A-Z][A-Z0-9_]*$/.test(keyEnv)) throw new UsageError("--key-env must name an uppercase environment variable");
  const key = ctx.env[keyEnv];
  if (!key) throw new UsageError(`--key-env ${keyEnv} is empty`);
  return new ApiClient(ctx.env.CATALYST_CLOUD_BASE_URL ?? DEFAULT_BASE_URL, async () => key, ctx.fetch);
}

function baseUrl(args: ParsedArgs, ctx: Ctx): string {
  return flagString(args, "key-env") === undefined
    ? requireConfig(ctx).baseUrl
    : (ctx.env.CATALYST_CLOUD_BASE_URL ?? DEFAULT_BASE_URL);
}

export function sessionIdFlag(args: ParsedArgs): string | undefined {
  const id = flagString(args, "session-id");
  if (id !== undefined && !TOKEN.test(id))
    throw new UsageError("--session-id must be one token of at most 128 letters, digits, dots, underscores or hyphens");
  return id;
}

export function live(state: SeatState | null, ctx: Ctx): state is SeatState {
  return state !== null && state.expiresAtMs > ctx.now().getTime();
}

/** The ask a checkout and a preview share: provider or a sized draw, a named account, harnesses. */
export async function askBody(args: ParsedArgs, ctx: Ctx, client: ApiClient): Promise<Record<string, unknown>> {
  const provider = flagString(args, "provider");
  const account = flagString(args, "account");
  const size = flagString(args, "size");
  const stage = flagString(args, "stage");
  const harnessFlag = flagString(args, "harness");
  if (provider !== undefined && !TOKEN.test(provider)) throw new UsageError("--provider must name one provider, such as claude or codex");
  if (account !== undefined && provider === undefined)
    throw new UsageError("--account needs --provider: an account is named within its provider");
  if (size !== undefined && size !== "big" && size !== "med") throw new UsageError("--size must be big or med");
  if (provider === undefined && size === undefined && stage === undefined)
    throw new UsageError("--provider, --size or --stage is required");
  const harnesses = harnessFlag?.split(",");
  if (harnesses !== undefined && (harnesses.length === 0 || harnesses.some((h) => !HARNESSES.has(h))))
    throw new UsageError("--harness must list claude, codex or opencode, separated by commas");
  if (provider === undefined && harnesses === undefined)
    throw new UsageError("--harness must list claude, codex or opencode, separated by commas");
  const accountSlot = account === undefined ? undefined : await slotForLabel(client, ctx, provider!, account);
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(accountSlot === undefined ? {} : { accountSlot }),
    ...(size === undefined ? {} : { size }),
    ...(stage === undefined ? {} : { stage }),
    ...(harnesses === undefined ? {} : { harnesses }),
  };
}

async function codingAccounts(client: ApiClient): Promise<CodingAccount[] | null> {
  const res = await client.getJson<{ accounts?: CodingAccount[] } | CodingAccount[]>("/api/v1/coding-accounts", {
    accept: [404],
  });
  if (res.status === 404) return null;
  return Array.isArray(res.body) ? res.body : (res.body?.accounts ?? []);
}

/** An account is named by the label `catalyst accounts` shows, matched exactly, never by its email. */
async function slotForLabel(client: ApiClient, ctx: Ctx, provider: string, label: string): Promise<string> {
  const accounts = (await codingAccounts(client)) ?? [];
  const matches = accounts.filter(
    (a) => typeof a.accountSlot === "string" && a.provider === provider && typeof a.label === "string" && a.label.trim() === label,
  );
  if (matches.length === 0)
    throw new UsageError(
      `no ${provider} account is labelled "${label}"; catalyst accounts lists each account's label (an email is never accepted here)`,
    );
  if (matches.length > 1) throw new UsageError(`${matches.length} ${provider} accounts are labelled "${label}"; give one a distinct label first`);
  return matches[0]!.accountSlot!;
}

/** The label for a slot, for the line a person reads. Best effort: a failed read prints the slot. */
export async function labelForSlot(client: ApiClient, slot: string): Promise<string | null> {
  return (await labelsBySlot(client)).get(slot) ?? null;
}

/** Every labelled account's label by slot; empty when the list cannot be read. */
async function labelsBySlot(client: ApiClient): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  try {
    for (const a of (await codingAccounts(client)) ?? [])
      if (typeof a.accountSlot === "string" && typeof a.label === "string" && a.label.trim() !== "")
        labels.set(a.accountSlot, a.label.trim());
  } catch {
    return new Map();
  }
  return labels;
}

export function when(ms: number, ctx: Ctx): string {
  const left = ms - ctx.now().getTime();
  const mins = Math.round(left / 60_000);
  const rel = left <= 0 ? "ended" : mins >= 60 ? `in ${Math.floor(mins / 60)}h ${mins % 60}m` : `in ${mins}m`;
  return `${new Date(ms).toISOString()} (${rel})`;
}

export function name(label: string | null | undefined, slot: string): string {
  return label ? `${label} (${slot})` : slot;
}

export function refusal(verb: string, body: Refused, ctx: Ctx): number {
  const parts = [body.reason ?? body.error ?? "unexpected response"];
  if (body.detail) parts.push(body.detail);
  ctx.stderr(`seat ${verb} refused: ${parts.join(": ")}${body.holdId ? ` (the session's hold is ${body.holdId})` : ""}`);
  return 2;
}

/** The hold, without the credential: what stdout carries unless --print-credential asks for more. */
function holdSummary(body: Issued, sessionId: string, label: string | null): Record<string, unknown> {
  return {
    outcome: body.outcome,
    sessionId,
    provider: body.provider,
    ...(body.credentialProvider ? { credentialProvider: body.credentialProvider } : {}),
    accountSlot: body.accountSlot,
    label,
    holdId: body.holdId,
    expiresAtMs: body.expiresAtMs,
    ...(body.model ? { model: body.model } : {}),
    ...(body.effort ? { effort: body.effort } : {}),
    ...(body.harness ? { harness: body.harness } : {}),
  };
}

async function issue(
  verb: "checkout" | "renew",
  args: ParsedArgs,
  ctx: Ctx,
  client: ApiClient,
  path: string,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<number> {
  const res = await client.postJson<Issued | Refused>("/api/v1/agent/credential-checkout", { sessionId, ...body }, { accept: [409] });
  if (res.status !== 200 || (res.body.outcome !== "issued" && res.body.outcome !== "renewed"))
    return refusal(verb, res.body as Refused, ctx);
  const issued = res.body as Issued;
  const label = await labelForSlot(client, issued.accountSlot);
  let saveError: string | null = null;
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
    saveError = err instanceof Error ? err.message : String(err);
  }
  // The hold is granted either way, so its ids always print; a failed save says how to release it.
  if (flagBool(args, "print-credential")) ctx.stdout(JSON.stringify({ ...issued, sessionId, label }));
  else if (args.json) ctx.stdout(JSON.stringify(holdSummary(issued, sessionId, label)));
  else
    ctx.stdout(
      `${issued.outcome} ${issued.provider} account ${name(label, issued.accountSlot)}: session ${sessionId}, hold ${issued.holdId}, ends ${when(issued.expiresAtMs, ctx)}`,
    );
  if (saveError === null) return 0;
  ctx.stderr(
    `seat ${verb}: the hold was granted but ${path} could not record it (${saveError}); ` +
      `release it with catalyst seat release --session-id ${sessionId}, or it lapses at ${new Date(issued.expiresAtMs).toISOString()}`,
  );
  return 3;
}

/** POST /api/v1/agent/credential-status (CTC-12196): the caller's own live holds, for one session or all. */
async function readHolds(
  args: ParsedArgs,
  ctx: Ctx,
  client: ApiClient,
  what: string,
  sessionId: string | undefined,
): Promise<{ observedAtMs?: number; holds: StatusHold[] }> {
  try {
    return (await client.postJson<{ observedAtMs?: number; holds: StatusHold[] }>(
      "/api/v1/agent/credential-status",
      sessionId === undefined ? {} : { sessionId },
    )).body;
  } catch (err) {
    if (err instanceof CliError && err.status === 404) throw needsNewerCloud(what, { baseUrl: baseUrl(args, ctx) });
    throw err;
  }
}

// ── verbs ────────────────────────────────────────────────────────────────────────────────────────

async function checkout(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const { path, held } = seatStateFor(args, ctx);
  const flagged = sessionIdFlag(args);
  refuseOtherLiveHold(held, flagged, ctx);
  ensureStateDir(path);
  const client = api(args, ctx);
  const body = await askBody(args, ctx, client);
  return issue("checkout", args, ctx, client, path, flagged ?? randomUUID(), body);
}

/** A sized preview: the accounts a checkout would draw from, likeliest first. The draw is by chance,
 *  so no single account is named as the one a checkout would get. */
async function previewDraw(args: ParsedArgs, ctx: Ctx, client: ApiClient, e: ExplainDraw): Promise<number> {
  if (!Array.isArray(e.draw?.candidates)) throw needsNewerCloud("seat preview", { baseUrl: baseUrl(args, ctx) });
  const refused = e.outcome === "refuse";
  const labels = e.draw.candidates.length === 0 ? new Map<string, string>() : await labelsBySlot(client);
  const candidates = e.draw.candidates
    .map((c) => ({
      provider: c.provider,
      accountSlot: c.accountSlot,
      label: labels.get(c.accountSlot) ?? null,
      probability: c.probability,
      projectedSevenDayPercent: c.projectedSevenDayPercent ?? null,
      liveHolds: c.liveHolds ?? null,
    }))
    .sort((a, b) => b.probability - a.probability);
  if (args.json) ctx.stdout(JSON.stringify({ ...e, wouldIssue: !refused, candidate: null, accountSlot: null, label: null, candidates }));
  else if (refused) ctx.stdout(`would refuse: ${e.refusedReason ?? "refused"}`);
  else {
    ctx.stdout(`would issue one of ${candidates.length} account${candidates.length === 1 ? "" : "s"}, drawn by chance:`);
    for (const c of candidates) {
      const facts = [
        `chance ${Math.round(c.probability * 100)}%`,
        ...(c.projectedSevenDayPercent === null ? [] : [`projected 7d ${Math.round(c.projectedSevenDayPercent)}%`]),
        ...(c.liveHolds === null ? [] : [`${c.liveHolds} live hold${c.liveHolds === 1 ? "" : "s"}`]),
      ];
      ctx.stdout(`  ${c.provider} account ${name(c.label, c.accountSlot)}: ${facts.join(", ")}`);
    }
  }
  return refused ? 2 : 0;
}

async function preview(args: ParsedArgs, ctx: Ctx): Promise<number> {
  // The same session rule as checkout: only an explicit --session-id is sent, and a live hold of
  // another session in this state is refused here exactly as checkout would refuse it.
  const { held } = seatStateFor(args, ctx);
  const sessionId = sessionIdFlag(args);
  refuseOtherLiveHold(held, sessionId, ctx);
  const client = api(args, ctx);
  const body = await askBody(args, ctx, client);
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) query.set(k, Array.isArray(v) ? v.join(",") : String(v));
  if (sessionId !== undefined) query.set("sessionId", sessionId);
  // A sized ask needs a session id. With none named, checkout would use a new one, and so does this.
  else if (body.provider === undefined) query.set("sessionId", randomUUID());
  const res = await client.getJson<Explain | ExplainDraw>(`/api/v1/coding-accounts/explain?${query.toString()}`, { accept: [404] });
  if (res.status === 404) throw needsNewerCloud("seat preview", { baseUrl: baseUrl(args, ctx) });
  if (body.provider === undefined) return previewDraw(args, ctx, client, res.body as ExplainDraw);
  const e = res.body as Explain;
  const named = typeof body.accountSlot === "string" ? body.accountSlot : undefined;
  // A cloud older than CTC-12196 ignores accountSlot and explains its own pick; the named slot's
  // eligibility is then read from `considered`, and anything but an eligible entry is a refusal.
  let outcome = e.outcome;
  let reason = e.refusedReason;
  let detail = e.refusedDetail;
  let slot = e.candidate?.accountSlot;
  if (named !== undefined && outcome !== "refuse" && slot !== named) {
    const entry = e.considered?.find((c) => c.accountSlot === named);
    slot = named;
    if (entry?.eligible !== true) {
      outcome = "refuse";
      reason = "account_slot_unavailable";
      detail = entry?.reasons.join(", ") || "not considered";
    }
  }
  const label = slot === undefined ? null : await labelForSlot(client, slot);
  // The candidate's numbers belong to the account the decision is about, or to none.
  const candidate = e.candidate !== null && e.candidate.accountSlot === slot ? e.candidate : null;
  if (args.json)
    ctx.stdout(
      JSON.stringify({
        ...e,
        outcome,
        wouldIssue: outcome !== "refuse",
        refusedReason: outcome === "refuse" ? reason : undefined,
        refusedDetail: outcome === "refuse" ? detail : undefined,
        candidate,
        accountSlot: slot ?? null,
        label,
        ...(named === undefined ? {} : { namedAccountSlot: named }),
      }),
    );
  else if (outcome === "refuse") {
    const who = slot === undefined ? e.provider : `${e.provider} account ${name(label, slot)}`;
    ctx.stdout(`would refuse ${who}: ${[reason ?? "refused", detail].filter(Boolean).join(": ")}`);
  } else {
    const pct = (v: number | null | undefined) => (typeof v === "number" ? `${Math.round(v)}%` : "unknown");
    const c = candidate;
    const facts = c
      ? [
          ...(typeof c.probability === "number" && named === undefined ? [`chance ${Math.round(c.probability * 100)}%`] : []),
          `used 5h ${pct(c.window5h?.usedPercent)}, 7d ${pct(c.window7d?.usedPercent)}`,
        ]
      : [];
    ctx.stdout(`would ${outcome} ${e.provider} account ${name(label, slot ?? "?")}${facts.length ? `: ${facts.join(", ")}` : ""}`);
  }
  return outcome === "refuse" ? 2 : 0;
}

async function status(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const all = flagBool(args, "all");
  const flagged = sessionIdFlag(args);
  if (all && flagged !== undefined) throw new UsageError("pass --session-id or --all, not both");
  const held = all ? null : seatStateFor(args, ctx, { tolerant: flagged !== undefined }).held;
  const sessionId = all ? undefined : (flagged ?? held?.sessionId);
  if (!all && sessionId === undefined)
    throw new UsageError("this state holds no session; pass --session-id ID for one session, or --all for every hold of yours");
  const client = api(args, ctx);
  const body = await readHolds(args, ctx, client, "seat status", sessionId);
  if (args.json) {
    ctx.stdout(JSON.stringify(body));
    return 0;
  }
  const holds = body.holds ?? [];
  if (holds.length === 0) {
    ctx.stdout(sessionId === undefined ? "no live hold for any of your sessions" : `no live hold for session ${sessionId}`);
    return 0;
  }
  for (const h of holds) {
    const pct = (v: number | null | undefined) => (typeof v === "number" ? `${Math.round(v)}%` : "unknown");
    const use = h.usage ? `; used 5h ${pct(h.usage.fiveHourPercent)}, 7d ${pct(h.usage.sevenDayPercent)}` : "";
    const lapse = h.lapsingSoon ? "LAPSING SOON: " : "";
    ctx.stdout(
      `${lapse}${h.provider} account ${name(h.label, h.accountSlot)}: session ${h.sessionId}, hold ${h.holdId}, ends ${when(h.expiresAtMs, ctx)}${use}`,
    );
  }
  return 0;
}

async function renew(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const { path, held } = seatStateFor(args, ctx);
  const sessionId = sessionIdFlag(args) ?? held?.sessionId;
  if (sessionId === undefined) throw new UsageError("nothing to renew: no session in this state; pass --session-id and --provider");
  refuseOtherLiveHold(held, sessionId, ctx);
  const same = held !== null && held.sessionId === sessionId;
  const provider = flagString(args, "provider") ?? (same ? held.provider : undefined);
  if (provider === undefined) throw new UsageError("--provider is required to renew a session this state does not hold");
  return issue("renew", args, ctx, api(args, ctx), path, sessionId, {
    provider,
    ...(same && provider === held.provider ? { accountSlot: held.accountSlot } : {}),
  });
}

async function release(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const { path, held } = seatStateFor(args, ctx, { tolerant: sessionIdFlag(args) !== undefined });
  const sessionId = sessionIdFlag(args) ?? held?.sessionId;
  if (sessionId === undefined) throw new UsageError("nothing to release: no session in this state; pass --session-id");
  const client = api(args, ctx);
  let holds: { accountSlot: string; holdId: string; label: string | null }[];
  if (held !== null && held.sessionId === sessionId) holds = [held];
  else {
    holds = (await readHolds(args, ctx, client, "seat release by session id", sessionId)).holds ?? [];
  }
  const results: { accountSlot: string; holdId: string; label: string | null; outcome: string; reason?: string }[] = [];
  let failed = 0;
  for (const h of holds) {
    const res = await client.postJson<{ outcome: string; reason?: string }>(
      "/api/v1/agent/credential-release",
      { accountSlot: h.accountSlot, holdId: h.holdId },
      { accept: [403, 404] },
    );
    const ok = res.status === 200 && (res.body.outcome === "released" || res.body.outcome === "already-released");
    results.push({
      accountSlot: h.accountSlot,
      holdId: h.holdId,
      label: h.label,
      outcome: ok ? res.body.outcome : "refused",
      ...(ok ? {} : { reason: res.body.reason ?? "unexpected response" }),
    });
    if (!ok) {
      failed++;
      if (!args.json) refusal("release", res.body, ctx);
      continue;
    }
    if (!args.json) ctx.stdout(`${res.body.outcome} ${name(h.label, h.accountSlot)}: hold ${h.holdId}, session ${sessionId}`);
  }
  if (args.json) ctx.stdout(JSON.stringify({ sessionId, results }));
  else if (holds.length === 0) ctx.stdout(`no live hold for session ${sessionId}`);
  // Forget the session only if the file still records the hold just released: a checkout that
  // saved a newer hold to the same state meanwhile keeps its record.
  if (failed === 0 && held !== null && held.sessionId === sessionId)
    withStateLock(path, () => {
      let current: SeatState | null = null;
      try {
        current = readSeatState(path);
      } catch {
        return;
      }
      if (current !== null && current.sessionId === held.sessionId && current.holdId === held.holdId) rmSync(path, { force: true });
    });
  return failed === 0 ? 0 : 2;
}
