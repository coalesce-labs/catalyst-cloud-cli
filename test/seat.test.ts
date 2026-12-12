import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";

// One test makes removing a leftover temp file fail, to prove the original error survives cleanup.
const fsFault = vi.hoisted(() => ({ failTmpRemoval: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    rmSync: (path: Parameters<typeof real.rmSync>[0], opts?: Parameters<typeof real.rmSync>[1]) => {
      if (fsFault.failTmpRemoval && String(path).endsWith(".tmp") && real.existsSync(path)) throw new Error("cleanup refused");
      return real.rmSync(path, opts);
    },
  };
});
import { parseArgs } from "../src/args";
import { cmdSeat, seatStateFor, seatStatePath, type SeatState } from "../src/seat";
import { makeCtx, tempHome, type TestCtx } from "./helpers";

const SECRET = "sk-ant-oat01-fixture-secret-value";
const NOW = Date.parse("2026-12-11T21:00:00Z");
const ENDS = NOW + 4 * 3_600_000;

const ACCOUNTS = {
  accounts: [
    { accountSlot: "slot-a", provider: "claude", label: "claude-1", email: "one@example.test" },
    { accountSlot: "slot-b", provider: "claude", label: "claude-2", email: "two@example.test" },
    { accountSlot: "slot-c", provider: "codex", label: "claude-2" },
    { accountSlot: "slot-d", provider: "claude", label: "claude-4" },
    { accountSlot: "slot-e", provider: "claude", label: "Work" },
    { accountSlot: "slot-f", provider: "claude", label: "work" },
  ],
};

type Call = { method: string; path: string; query: URLSearchParams; body: unknown };

/** A ctx whose fetch answers by route; every call is recorded. */
function seatCtx(routes: Record<string, (call: Call) => Response>): { ctx: TestCtx; calls: Call[] } {
  const ctx = makeCtx(tempHome(), { now: () => new Date(NOW) });
  ctx.env.SEAT_KEY = "workstation-key";
  ctx.env.CATALYST_CLOUD_BASE_URL = "https://cloud.example.test";
  const calls: Call[] = [];
  ctx.fetch = async (input, init) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    if (!route) return new Response("not found", { status: 404 });
    return route(call);
  };
  return { ctx, calls };
}

const accounts = () => Response.json(ACCOUNTS);
const issued = (over: Record<string, unknown> = {}) => () =>
  Response.json({
    outcome: "issued",
    provider: "claude",
    credentialProvider: "claude",
    accountSlot: "slot-b",
    holdId: "hold-1",
    expiresAtMs: ENDS,
    principal: { kind: "user", id: "u1" },
    credential: { provider: "claude", authKind: "claude_setup_token", setupToken: SECRET, generation: 1 },
    ...over,
  });

function run(ctx: TestCtx, argv: string[]): Promise<number> {
  return cmdSeat(parseArgs(["seat", ...argv, "--key-env", "SEAT_KEY"]), ctx);
}

function printed(ctx: TestCtx): string {
  return [...ctx.out, ...ctx.err].join("\n");
}

function seedState(ctx: TestCtx, state: Partial<SeatState> = {}, name = "default"): string {
  const path = seatStatePath(parseArgs(["seat", "status", ...(name === "default" ? [] : ["--state", name])]), ctx);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ sessionId: "sess-1", provider: "claude", credentialProvider: "claude", accountSlot: "slot-b", label: "claude-2", holdId: "hold-1", expiresAtMs: ENDS, ...state }),
  );
  return path;
}

describe("seat checkout", () => {
  test("a sized draw keeps the credential off the terminal and keeps the session in a mode-600 state file", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    expect(await run(ctx, ["checkout", "--size", "big", "--harness", "claude,codex", "--session-id", "seat-1"])).toBe(0);
    const post = calls.find((c) => c.path === "/api/v1/agent/credential-checkout")!;
    expect(post.body).toEqual({ sessionId: "seat-1", size: "big", harnesses: ["claude", "codex"] });
    expect(printed(ctx)).not.toContain(SECRET);
    expect(ctx.out.join("\n")).toMatch(/claude-2 \(slot-b\).*session seat-1, hold hold-1, ends 2026-12-12T01:00:00\.000Z \(in 4h 0m\)/);
    const path = seatStateFor(parseArgs(["seat", "status", "--session-id", "seat-1"]), ctx).path;
    expect(path.endsWith("/catalyst/seat/session-seat-1.json")).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(readFileSync(path, "utf8")).not.toContain(SECRET);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ sessionId: "seat-1", accountSlot: "slot-b", label: "claude-2", holdId: "hold-1", expiresAtMs: ENDS });
  });

  test("sends the bearer from --key-env and prints the whole envelope only with --print-credential", async () => {
    const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    let auth: string | null = null;
    const inner = ctx.fetch;
    ctx.fetch = async (input, init) => {
      auth = new Headers(init?.headers).get("authorization");
      return inner(input, init);
    };
    expect(await run(ctx, ["checkout", "--size", "big", "--harness", "claude", "--session-id", "seat-1", "--print-credential"])).toBe(0);
    expect(auth).toBe("Bearer workstation-key");
    expect(JSON.parse(ctx.out[0]!)).toMatchObject({ sessionId: "seat-1", label: "claude-2", credential: { setupToken: SECRET } });
  });

  test("--json prints the hold without the credential", async () => {
    const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    expect(await cmdSeat(parseArgs(["seat", "checkout", "--provider", "claude", "--session-id", "s", "--key-env", "SEAT_KEY", "--json"]), ctx)).toBe(0);
    const out = JSON.parse(ctx.out[0]!);
    expect(out).toEqual({ outcome: "issued", sessionId: "s", provider: "claude", credentialProvider: "claude", accountSlot: "slot-b", label: "claude-2", holdId: "hold-1", expiresAtMs: ENDS });
    expect(printed(ctx)).not.toContain(SECRET);
  });

  test("takes a provider and an account by its exact label, within that provider", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    expect(await run(ctx, ["checkout", "--provider", "claude", "--account", "claude-2", "--session-id", "s2"])).toBe(0);
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ sessionId: "s2", provider: "claude", accountSlot: "slot-b" });
    expect(ctx.out.join("\n")).toContain("claude-2 (slot-b)");
    expect(printed(ctx)).not.toContain(SECRET);
  });

  test("matches the label exactly, case included", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued({ accountSlot: "slot-f" }), "GET /api/v1/coding-accounts": accounts });
    expect(await run(ctx, ["checkout", "--provider", "claude", "--account", "work", "--session-id", "s5"])).toBe(0);
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({ accountSlot: "slot-f" });
  });

  test("never names an account by its email, and sends nothing when the label is unknown", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    await expect(run(ctx, ["checkout", "--provider", "claude", "--account", "two@example.test"])).rejects.toThrow(/no claude account is labelled/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  test("--account needs --provider", async () => {
    const { ctx, calls } = seatCtx({});
    await expect(run(ctx, ["checkout", "--account", "claude-2", "--size", "big", "--harness", "claude"])).rejects.toThrow(/--account needs --provider/);
    expect(calls).toHaveLength(0);
  });

  test("a refusal names its reason and detail, exits non-zero and keeps no state", async () => {
    const { ctx } = seatCtx({
      "GET /api/v1/coding-accounts": accounts,
      "POST /api/v1/agent/credential-checkout": () =>
        Response.json({ outcome: "refused", reason: "account_slot_unavailable", provider: "claude", credentialProvider: "claude", detail: "walled" }, { status: 409 }),
    });
    expect(await run(ctx, ["checkout", "--provider", "claude", "--account", "claude-4"])).toBe(2);
    expect(ctx.err.join("\n")).toBe("seat checkout refused: account_slot_unavailable: walled");
    expect(existsSync(seatStatePath(parseArgs(["seat", "status"]), ctx))).toBe(false);
  });

  test("refuses to start a second session over a live hold in the same state, before any request", async () => {
    const { ctx, calls } = seatCtx({});
    seedState(ctx);
    await expect(run(ctx, ["checkout", "--provider", "claude"])).rejects.toThrow(/already holds claude-2 \(slot-b\) for session sess-1.*seat renew or catalyst seat release/);
    expect(calls).toHaveLength(0);
  });

  test("a leftover temp file with a loose mode never receives the session", async () => {
    const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    const path = seatStatePath(parseArgs(["seat", "status"]), ctx);
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    writeFileSync(`${path}.${process.pid}.tmp`, "stale", { mode: 0o644 });
    expect(await run(ctx, ["checkout", "--provider", "claude"])).toBe(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(existsSync(`${path}.${process.pid}.tmp`)).toBe(false);
  });

  test("a second named session never overwrites the first: each named session keeps its own file", async () => {
    const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued({ holdId: "hold-2" }), "GET /api/v1/coding-accounts": accounts });
    const first = seedState(ctx);
    expect(await run(ctx, ["checkout", "--provider", "claude", "--session-id", "sess-2"])).toBe(0);
    expect(JSON.parse(readFileSync(first, "utf8"))).toMatchObject({ sessionId: "sess-1", holdId: "hold-1" });
    const own = seatStateFor(parseArgs(["seat", "status", "--session-id", "sess-2"]), ctx).path;
    expect(own).not.toBe(first);
    expect(JSON.parse(readFileSync(own, "utf8"))).toMatchObject({ sessionId: "sess-2", holdId: "hold-2" });
    expect(await run(ctx, ["renew", "--session-id", "sess-2", "--provider", "claude"])).toBe(0);
    expect(JSON.parse(readFileSync(first, "utf8"))).toMatchObject({ sessionId: "sess-1", holdId: "hold-1" });
  });

  test("checkout and renew refuse to replace another session's live hold in a named state, before any request", async () => {
    for (const verb of ["checkout", "renew"]) {
      const { ctx, calls } = seatCtx({});
      const path = seedState(ctx);
      await expect(run(ctx, [verb, "--provider", "claude", "--session-id", "sess-2", "--state", "default"])).rejects.toThrow(
        /already holds claude-2 \(slot-b\) for session sess-1.*pass --state NAME/,
      );
      expect(calls).toHaveLength(0);
      expect(JSON.parse(readFileSync(path, "utf8")).sessionId).toBe("sess-1");
    }
  });

  test("a --session-id the default state already holds works on that state", async () => {
    const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued({ outcome: "renewed", expiresAtMs: ENDS + 1 }), "GET /api/v1/coding-accounts": accounts });
    const path = seedState(ctx);
    expect(await run(ctx, ["renew", "--session-id", "sess-1"])).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).expiresAtMs).toBe(ENDS + 1);
  });

  test("an unreadable state file is an error, never an empty state, and is left as it was", async () => {
    for (const text of ["{not json", JSON.stringify({ sessionId: "x" })]) {
      const { ctx, calls } = seatCtx({});
      const path = seedState(ctx);
      writeFileSync(path, text);
      await expect(run(ctx, ["checkout", "--provider", "claude"])).rejects.toThrow(/cannot be used: it is not (JSON|a seat record)/);
      expect(calls).toHaveLength(0);
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  });

  test("an unreadable state never blocks the recovery its error names: status --all and release --session-id", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-status": () =>
        Response.json({ observedAtMs: NOW, holds: [{ sessionId: "sess-1", holdId: "hold-1", accountSlot: "slot-b", label: "claude-2", provider: "claude", expiresAtMs: ENDS, expiresInMs: 1, lapsingSoon: false }] }),
      "POST /api/v1/agent/credential-release": () => Response.json({ outcome: "released", accountSlot: "slot-b", holdId: "hold-1" }),
    });
    const path = seedState(ctx);
    writeFileSync(path, "{not json");
    expect(await run(ctx, ["status", "--all"])).toBe(0);
    expect(calls[0]!.body).toEqual({});
    expect(await run(ctx, ["status", "--session-id", "sess-1"])).toBe(0);
    expect(calls[1]!.body).toEqual({ sessionId: "sess-1" });
    expect(await run(ctx, ["release", "--session-id", "sess-1"])).toBe(0);
    expect(calls.map((c) => c.path).slice(2)).toEqual(["/api/v1/agent/credential-status", "/api/v1/agent/credential-release"]);
    expect(readFileSync(path, "utf8")).toBe("{not json");
    await expect(run(ctx, ["status"])).rejects.toThrow(/cannot be used/);
  });

  test("a state directory that cannot be used stops the checkout before any hold is asked for", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    const file = join(ctx.home, "not-a-dir");
    writeFileSync(file, "x");
    ctx.env.XDG_STATE_HOME = file;
    await expect(run(ctx, ["checkout", "--provider", "claude"])).rejects.toThrow(/seat state directory .* is not usable.*Nothing was asked for/);
    expect(calls).toHaveLength(0);
  });

  test("a granted hold whose save fails still prints its ids and how to release it, and leaves no temp file", async () => {
    let path = "";
    const grant = issued();
    const { ctx } = seatCtx({
      // The state path turns into a directory after the hold is granted: the rename then fails.
      "POST /api/v1/agent/credential-checkout": () => {
        mkdirSync(path, { recursive: true });
        return grant();
      },
      "GET /api/v1/coding-accounts": accounts,
    });
    path = seatStatePath(parseArgs(["seat", "status"]), ctx);
    expect(await run(ctx, ["checkout", "--provider", "claude"])).toBe(3);
    expect(ctx.out.join("\n")).toMatch(/issued claude account claude-2 \(slot-b\): session [0-9a-f-]+, hold hold-1/);
    expect(ctx.err.join("\n")).toMatch(/the hold was granted but .* could not record it .*catalyst seat release --session-id [0-9a-f-]+, or it lapses at 2026-12-12T01:00:00\.000Z/);
    expect(printed(ctx)).not.toContain(SECRET);
    expect(readdirSync(dirname(path)).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock"))).toEqual([]);
  });

  test("a lock held by a live writer, however old, makes a writer wait and then report the grant it could not save", async () => {
    const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    const path = seatStatePath(parseArgs(["seat", "status"]), ctx);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.lock`, String(process.pid));
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lock`, old, old);
    const started = Date.now();
    expect(await run(ctx, ["checkout", "--provider", "claude"])).toBe(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
    expect(ctx.err.join("\n")).toMatch(/locked by another catalyst seat command/);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(`${path}.lock`, "utf8")).toBe(String(process.pid));
  }, 15_000);

  for (const [what, content] of [
    ["a gone pid", "2147483646"],
    ["empty", ""],
    ["garbage", "not-a-pid"],
  ] as const)
    test(`an old lock naming ${what} is cleared and the write goes through`, async () => {
      const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
      const path = seatStatePath(parseArgs(["seat", "status"]), ctx);
      mkdirSync(dirname(path), { recursive: true });
      const lock = `${path}.lock`;
      const old = new Date(Date.now() - 60_000);
      writeFileSync(lock, content);
      utimesSync(lock, old, old);
      expect(await run(ctx, ["checkout", "--provider", "claude", "--session-id", "s6", "--state", "default"])).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf8")).sessionId).toBe("s6");
      expect(existsSync(lock)).toBe(false);
      expect(readdirSync(dirname(path)).filter((f) => f.includes(".stale."))).toEqual([]);
    }, 10_000);

  test("a failed temp-file cleanup never hides the write or rename error", async () => {
    let path = "";
    const grant = issued();
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-checkout": () => {
        mkdirSync(path, { recursive: true });
        return grant();
      },
      "GET /api/v1/coding-accounts": accounts,
    });
    path = seatStatePath(parseArgs(["seat", "status"]), ctx);
    fsFault.failTmpRemoval = true;
    try {
      expect(await run(ctx, ["checkout", "--provider", "claude"])).toBe(3);
    } finally {
      fsFault.failTmpRemoval = false;
    }
    expect(ctx.err.join("\n")).toMatch(/could not record it \((EISDIR|EEXIST|ENOTEMPTY|EPERM)[^)]*\)/);
    expect(ctx.err.join("\n")).not.toContain("cleanup refused");
  });

  test("a lapsed hold in the state does not block a new checkout", async () => {
    const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    seedState(ctx, { expiresAtMs: NOW - 1 });
    expect(await run(ctx, ["checkout", "--provider", "claude"])).toBe(0);
  });

  test("seats sharing a home keep separate state files", async () => {
    const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    seedState(ctx);
    expect(await run(ctx, ["checkout", "--provider", "claude", "--state", "seat-two", "--session-id", "s3"])).toBe(0);
    const other = seatStatePath(parseArgs(["seat", "status", "--state", "seat-two"]), ctx);
    expect(JSON.parse(readFileSync(other, "utf8")).sessionId).toBe("s3");
    ctx.env.CATALYST_SEAT_STATE = "seat-two";
    expect(seatStatePath(parseArgs(["seat", "status"]), ctx)).toBe(other);
    expect(() => seatStatePath(parseArgs(["seat", "status", "--state", "../x"]), ctx)).toThrow(/--state/);
  });

  test("rejects a missing harness on a sized draw before any request", async () => {
    const { ctx, calls } = seatCtx({});
    await expect(run(ctx, ["checkout", "--size", "big"])).rejects.toThrow(/harness/);
    expect(calls).toHaveLength(0);
  });
});

describe("seat preview", () => {
  const explain = (over: Record<string, unknown> = {}) => () =>
    Response.json({
      provider: "claude",
      credentialProvider: "claude",
      wouldIssue: true,
      outcome: "issue",
      candidate: { accountSlot: "slot-a", probability: 0.4, window5h: { usedPercent: 12 }, window7d: { usedPercent: 30.4 } },
      considered: [
        { accountSlot: "slot-a", eligible: true, reasons: [] },
        { accountSlot: "slot-b", eligible: true, reasons: [] },
        { accountSlot: "slot-d", eligible: false, reasons: ["walled"] },
      ],
      ...over,
    });

  test("reads the explain route with the checkout's ask and names the account it would hold", async () => {
    const { ctx, calls } = seatCtx({ "GET /api/v1/coding-accounts/explain": explain(), "GET /api/v1/coding-accounts": accounts });
    expect(await run(ctx, ["preview", "--provider", "claude"])).toBe(0);
    const q = calls.find((c) => c.path === "/api/v1/coding-accounts/explain")!.query;
    expect(Object.fromEntries(q)).toEqual({ provider: "claude" });
    expect(ctx.out).toEqual(["would issue claude account claude-1 (slot-a): chance 40%, used 5h 12%, 7d 30%"]);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  // The shape of the cloud's own answer to `?size=big&harnesses=claude&sessionId=...`, read from a
  // live Catalyst Cloud on 2026-12-12. The ids, labels and numbers are made up.
  const sized = (over: Record<string, unknown> = {}, draw: Record<string, unknown> = {}) => () =>
    Response.json({
      provider: null,
      wouldIssue: true,
      outcome: "issue",
      principal: { kind: "user", id: "u1", role: "member" },
      writeBudget: { state: "available", spent: 1, limit: 100, day: "2026-12-12" },
      draw: {
        stage: "implement",
        size: "big",
        explorationShare: 0.1,
        measuredInputsMode: "enforce",
        summary: ["a sentence about the draw"],
        providers: [
          { provider: "claude", model: "model-a", effort: "high", modelSource: "size-catalog", accounts: 2, probability: 0.7 },
          { provider: "glm", model: "model-b", effort: "high", modelSource: "size-catalog", accounts: 1, probability: 0.3 },
        ],
        candidates: [
          candidate("claude", "slot-a", 0.2, 61.4, 1),
          candidate("glm", "slot-g", 0.3, null, 0),
          candidate("claude", "slot-b", 0.5, 12.2, 2),
        ],
        excluded: [{ provider: "anthropic", reason: "no_model_of_size" }],
        excludedWhy: ["a sentence about an exclusion"],
        ...draw,
      },
      observedAtMs: NOW,
      ...over,
    });
  const candidate = (provider: string, accountSlot: string, probability: number, projectedSevenDayPercent: number | null, liveHolds: number) => ({
    provider, accountSlot, probability, explorationPart: 0.05, weightedPart: probability - 0.05, weight: 1, weightShare: probability,
    daysLeft: 3, projectedSevenDayPercent, liveHolds, why: "a sentence about the weight",
  });
  const none = sized({ wouldIssue: false, outcome: "refuse", refusedReason: "no_eligible_account_slot" }, { providers: [], candidates: [] });

  test("a sized ask sends a session id and lists the draw's accounts, likeliest first, naming no single pick", async () => {
    const { ctx, calls } = seatCtx({ "GET /api/v1/coding-accounts/explain": sized(), "GET /api/v1/coding-accounts": accounts });
    expect(await run(ctx, ["preview", "--size", "big", "--harness", "claude,codex"])).toBe(0);
    const { sessionId, ...q } = Object.fromEntries(calls.find((c) => c.path.endsWith("/explain"))!.query);
    expect(q).toEqual({ size: "big", harnesses: "claude,codex" });
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(ctx.out).toEqual([
      "would issue one of 3 accounts, drawn by chance:",
      "  claude account claude-2 (slot-b): chance 50%, projected 7d 12%, 2 live holds",
      "  glm account slot-g: chance 30%, 0 live holds",
      "  claude account claude-1 (slot-a): chance 20%, projected 7d 61%, 1 live hold",
    ]);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    const named = seatCtx({ "GET /api/v1/coding-accounts/explain": sized(), "GET /api/v1/coding-accounts": accounts });
    expect(await run(named.ctx, ["preview", "--stage", "implement", "--harness", "claude", "--session-id", "mine"])).toBe(0);
    expect(named.calls[0]!.query.get("sessionId")).toBe("mine");
  });

  test("a sized ask in JSON carries the labelled candidates and no single account", async () => {
    const { ctx } = seatCtx({ "GET /api/v1/coding-accounts/explain": sized(), "GET /api/v1/coding-accounts": accounts });
    expect(await cmdSeat(parseArgs(["seat", "preview", "--size", "big", "--harness", "claude", "--key-env", "SEAT_KEY", "--json"]), ctx)).toBe(0);
    expect(JSON.parse(ctx.out[0]!)).toMatchObject({
      outcome: "issue",
      wouldIssue: true,
      provider: null,
      candidate: null,
      accountSlot: null,
      label: null,
      candidates: [
        { provider: "claude", accountSlot: "slot-b", label: "claude-2", probability: 0.5, projectedSevenDayPercent: 12.2, liveHolds: 2 },
        { provider: "glm", accountSlot: "slot-g", label: null, probability: 0.3, projectedSevenDayPercent: null, liveHolds: 0 },
        { provider: "claude", accountSlot: "slot-a", label: "claude-1", probability: 0.2, projectedSevenDayPercent: 61.4, liveHolds: 1 },
      ],
    });
  });

  test("a sized ask no account can take is refused with the cloud's reason", async () => {
    const { ctx } = seatCtx({ "GET /api/v1/coding-accounts/explain": none, "GET /api/v1/coding-accounts": accounts });
    expect(await run(ctx, ["preview", "--size", "med", "--harness", "opencode"])).toBe(2);
    expect(ctx.out).toEqual(["would refuse: no_eligible_account_slot"]);
    // A refusal for another reason still has candidates in its draw; none of them is offered.
    const spent = seatCtx({
      "GET /api/v1/coding-accounts/explain": sized({ wouldIssue: false, outcome: "refuse", refusedReason: "write_budget_exhausted" }),
      "GET /api/v1/coding-accounts": accounts,
    });
    expect(await run(spent.ctx, ["preview", "--size", "big", "--harness", "claude"])).toBe(2);
    expect(spent.ctx.out).toEqual(["would refuse: write_budget_exhausted"]);
  });

  test("a sized answer with no draw asks for a newer cloud instead of failing on a missing field", async () => {
    const { ctx } = seatCtx({ "GET /api/v1/coding-accounts/explain": explain(), "GET /api/v1/coding-accounts": accounts });
    await expect(run(ctx, ["preview", "--size", "big", "--harness", "claude"])).rejects.toThrow(/needs a newer Catalyst Cloud/);
  });

  test("follows checkout's session rule: only an explicit session is sent, and another live hold is refused", async () => {
    const { ctx, calls } = seatCtx({ "GET /api/v1/coding-accounts/explain": explain({ outcome: "renew" }), "GET /api/v1/coding-accounts": accounts });
    seedState(ctx);
    await expect(run(ctx, ["preview", "--provider", "claude"])).rejects.toThrow(/already holds claude-2 \(slot-b\) for session sess-1/);
    expect(calls).toHaveLength(0);
    expect(await run(ctx, ["preview", "--provider", "claude", "--session-id", "sess-1"])).toBe(0);
    expect(calls[0]!.query.get("sessionId")).toBe("sess-1");
    expect(ctx.out).toEqual(["would renew claude account claude-1 (slot-a): chance 40%, used 5h 12%, 7d 30%"]);
  });

  test("a named account the cloud refuses exits non-zero with its reason", async () => {
    const { ctx, calls } = seatCtx({
      "GET /api/v1/coding-accounts": accounts,
      "GET /api/v1/coding-accounts/explain": explain({ wouldIssue: false, outcome: "refuse", refusedReason: "account_slot_unavailable", refusedDetail: "walled", candidate: null }),
    });
    expect(await run(ctx, ["preview", "--provider", "claude", "--account", "claude-4"])).toBe(2);
    expect(calls.find((c) => c.path.endsWith("/explain"))!.query.get("accountSlot")).toBe("slot-d");
    expect(ctx.out).toEqual(["would refuse claude: account_slot_unavailable: walled"]);
  });

  test("on a cloud that ignores accountSlot, the named account's own entry decides", async () => {
    const { ctx } = seatCtx({ "GET /api/v1/coding-accounts/explain": explain(), "GET /api/v1/coding-accounts": accounts });
    expect(await run(ctx, ["preview", "--provider", "claude", "--account", "claude-4"])).toBe(2);
    expect(ctx.out).toEqual(["would refuse claude account claude-4 (slot-d): account_slot_unavailable: walled"]);
    const json = seatCtx({ "GET /api/v1/coding-accounts/explain": explain(), "GET /api/v1/coding-accounts": accounts });
    expect(await cmdSeat(parseArgs(["seat", "preview", "--provider", "claude", "--account", "claude-4", "--key-env", "SEAT_KEY", "--json"]), json.ctx)).toBe(2);
    expect(JSON.parse(json.ctx.out[0]!)).toMatchObject({
      outcome: "refuse",
      wouldIssue: false,
      refusedReason: "account_slot_unavailable",
      refusedDetail: "walled",
      candidate: null,
      accountSlot: "slot-d",
      label: "claude-4",
      namedAccountSlot: "slot-d",
    });
    const ok = seatCtx({ "GET /api/v1/coding-accounts/explain": explain(), "GET /api/v1/coding-accounts": accounts });
    expect(await run(ok.ctx, ["preview", "--provider", "claude", "--account", "claude-2"])).toBe(0);
    expect(ok.ctx.out).toEqual(["would issue claude account claude-2 (slot-b)"]);
  });
});

describe("seat status", () => {
  const holds = (list: unknown[]) => () => Response.json({ observedAtMs: NOW, holds: list });
  const hold = {
    sessionId: "sess-1",
    holdId: "hold-1",
    accountSlot: "slot-b",
    label: "claude-2",
    provider: "claude",
    expiresAtMs: NOW + 20 * 60_000,
    expiresInMs: 20 * 60_000,
    lapsingSoon: true,
    usage: { fiveHourPercent: 12.2, sevenDayPercent: null, fiveHourResetsAtMs: null, sevenDayResetsAtMs: null, observedAtMs: NOW },
  };

  test("asks for this state's session and marks a hold about to lapse", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-status": holds([hold]) });
    seedState(ctx);
    expect(await run(ctx, ["status"])).toBe(0);
    expect(calls[0]!.body).toEqual({ sessionId: "sess-1" });
    expect(ctx.out).toEqual([
      "LAPSING SOON: claude account claude-2 (slot-b): session sess-1, hold hold-1, ends 2026-12-11T21:20:00.000Z (in 20m); used 5h 12%, 7d unknown",
    ]);
  });

  test("--all asks for every live hold of yours, which is how a forgotten hold is found", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-status": holds([]) });
    seedState(ctx);
    expect(await run(ctx, ["status", "--all"])).toBe(0);
    expect(calls[0]!.body).toEqual({});
    expect(ctx.out).toEqual(["no live hold for any of your sessions"]);
  });

  test("a state with no session asks for --session-id or --all instead of listing every hold", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-status": holds([]) });
    await expect(run(ctx, ["status", "--state", "unused"])).rejects.toThrow(/holds no session; pass --session-id ID .* or --all/);
    expect(calls).toHaveLength(0);
  });

  test("a cloud without the status route says it needs a newer cloud", async () => {
    const { ctx } = seatCtx({});
    await expect(run(ctx, ["status", "--session-id", "x"])).rejects.toThrow(/needs a newer Catalyst Cloud/);
  });
});

describe("seat renew and release", () => {
  test("renew is the checkout again for the same session, provider and account, and moves the end time", async () => {
    const later = ENDS + 3_600_000;
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({ outcome: "renewed", expiresAtMs: later }),
      "GET /api/v1/coding-accounts": accounts,
    });
    const path = seedState(ctx);
    expect(await run(ctx, ["renew"])).toBe(0);
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ sessionId: "sess-1", provider: "claude", accountSlot: "slot-b" });
    expect(ctx.out[0]).toMatch(/^renewed claude account claude-2 \(slot-b\): session sess-1, hold hold-1, ends 2026-12-12T02:00:00\.000Z/);
    expect(JSON.parse(readFileSync(path, "utf8")).expiresAtMs).toBe(later);
    expect(printed(ctx)).not.toContain(SECRET);
  });

  test("renew with nothing held says what it needs", async () => {
    const { ctx } = seatCtx({});
    await expect(run(ctx, ["renew"])).rejects.toThrow(/nothing to renew/);
  });

  test("release gives back the state's hold and forgets the session", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-release": () => Response.json({ outcome: "released", accountSlot: "slot-b", holdId: "hold-1" }),
    });
    const path = seedState(ctx);
    expect(await run(ctx, ["release"])).toBe(0);
    expect(calls[0]!.body).toEqual({ accountSlot: "slot-b", holdId: "hold-1" });
    expect(ctx.out).toEqual(["released claude-2 (slot-b): hold hold-1, session sess-1"]);
    expect(existsSync(path)).toBe(false);
  });

  test("release of another session reads its holds from status and releases each", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-status": () =>
        Response.json({ observedAtMs: NOW, holds: [{ sessionId: "other", holdId: "h9", accountSlot: "slot-a", label: "claude-1", provider: "claude", expiresAtMs: ENDS, expiresInMs: 1, lapsingSoon: false }] }),
      "POST /api/v1/agent/credential-release": () => Response.json({ outcome: "already-released", accountSlot: "slot-a", holdId: "h9" }),
    });
    const path = seedState(ctx);
    expect(await run(ctx, ["release", "--session-id", "other"])).toBe(0);
    expect(calls.map((c) => c.path)).toEqual(["/api/v1/agent/credential-status", "/api/v1/agent/credential-release"]);
    expect(ctx.out).toEqual(["already-released claude-1 (slot-a): hold h9, session other"]);
    expect(existsSync(path)).toBe(true);
  });

  test("release --json prints one JSON result, an empty list included", async () => {
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-release": () => Response.json({ outcome: "released", accountSlot: "slot-b", holdId: "hold-1" }),
    });
    seedState(ctx);
    expect(await cmdSeat(parseArgs(["seat", "release", "--key-env", "SEAT_KEY", "--json"]), ctx)).toBe(0);
    expect(ctx.out.map((l) => JSON.parse(l))).toEqual([
      { sessionId: "sess-1", results: [{ accountSlot: "slot-b", holdId: "hold-1", label: "claude-2", outcome: "released" }] },
    ]);
    const none = seatCtx({ "POST /api/v1/agent/credential-status": () => Response.json({ observedAtMs: NOW, holds: [] }) });
    expect(await cmdSeat(parseArgs(["seat", "release", "--session-id", "gone", "--key-env", "SEAT_KEY", "--json"]), none.ctx)).toBe(0);
    expect(none.ctx.out.map((l) => JSON.parse(l))).toEqual([{ sessionId: "gone", results: [] }]);
  });

  test("release keeps a state file that a newer hold replaced while the release was pending", async () => {
    let path = "";
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-release": () => {
        writeFileSync(path, JSON.stringify({ sessionId: "sess-1", provider: "claude", accountSlot: "slot-b", label: "claude-2", holdId: "hold-2", expiresAtMs: ENDS }));
        return Response.json({ outcome: "released", accountSlot: "slot-b", holdId: "hold-1" });
      },
    });
    path = seedState(ctx);
    expect(await run(ctx, ["release"])).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).holdId).toBe("hold-2");
  });

  test("a release the cloud rejects names why, exits non-zero and keeps the state", async () => {
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-release": () => Response.json({ outcome: "rejected", reason: "not_your_hold" }, { status: 403 }),
    });
    const path = seedState(ctx);
    expect(await run(ctx, ["release"])).toBe(2);
    expect(ctx.err).toEqual(["seat release refused: not_your_hold"]);
    expect(existsSync(path)).toBe(true);
  });
});

test("an unknown seat action prints the usage", async () => {
  const { ctx } = seatCtx({});
  await expect(cmdSeat(parseArgs(["seat", "launch"]), ctx)).rejects.toThrow(/seat <checkout/);
});
