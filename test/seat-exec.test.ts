import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parseArgs } from "../src/args";
import { cmdSeat, seatStatePath, type SeatState } from "../src/seat";
import { writeConfig, type CustomerConfig } from "../src/config";
import { CliError, MeError } from "../src/errors";
import { resetDiscoveryCache } from "../src/oauth";
import { canPass, nextRenewDelay, RENEW_EVERY_MS, RENEW_RETRY_MS, RENEW_RETRY_SPREAD_MS, retryDelay, seatChild } from "../src/seat-exec";
import { retryAfterMs } from "../src/transport";
import { makeCtx, tempHome, type TestCtx } from "./helpers";

const SECRET = "sk-ant-oat01-exec-fixture-secret";
const NOW = Date.parse("2026-12-11T22:00:00Z");
const ENDS = NOW + 4 * 3_600_000;

type Call = { method: string; path: string; body: unknown };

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
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    return route ? route(call) : new Response("not found", { status: 404 });
  };
  return { ctx, calls };
}

const accounts = () =>
  Response.json({
    accounts: [
      { accountSlot: "slot-b", provider: "claude", label: "Work Max" },
      { accountSlot: "slot-g", provider: "glm", label: "GLM" },
      { accountSlot: "slot-c", provider: "codex", label: "ChatGPT" },
    ],
  });
const claudeCredential = { provider: "claude", authKind: "claude_setup_token", setupToken: SECRET, generation: 1 };
const issued = (over: Record<string, unknown> = {}) => () =>
  Response.json({
    outcome: "issued",
    provider: "claude",
    credentialProvider: "claude",
    accountSlot: "slot-b",
    holdId: "hold-1",
    expiresAtMs: ENDS,
    principal: { kind: "user", id: "u1" },
    credential: claudeCredential,
    ...over,
  });
const released = () => Response.json({ outcome: "released", accountSlot: "slot-b", holdId: "hold-1" });

/** Run `seat <verb> <flags> --key-env SEAT_KEY [-- command...]`. */
function run(ctx: TestCtx, verb: string, flags: string[], command: string[] = []): Promise<number> {
  return cmdSeat(
    parseArgs(["seat", verb, ...flags, "--key-env", "SEAT_KEY", ...(command.length ? ["--", ...command] : [])]),
    ctx,
  );
}

function printed(ctx: TestCtx): string {
  return [...ctx.out, ...ctx.err].join("\n");
}

const realRun = seatChild.run;
let child: { command: string; argv: string[]; env: NodeJS.ProcessEnv } | null = null;
function fakeChild(code = 0): void {
  child = null;
  seatChild.run = async (command, argv, env) => {
    child = { command, argv, env };
    return code;
  };
}
afterEach(() => {
  seatChild.run = realRun;
});

function seedState(ctx: TestCtx, state: Partial<SeatState> = {}): string {
  const path = seatStatePath(parseArgs(["seat", "status"]), ctx);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ sessionId: "sess-1", provider: "claude", accountSlot: "slot-b", label: "Work Max", holdId: "hold-1", expiresAtMs: ENDS, ...state }),
  );
  return path;
}

describe("seat exec", () => {
  test("runs the command with the setup token in its environment only, never on the terminal or in the state file", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    ctx.env.ANTHROPIC_API_KEY = "callers-own-key";
    ctx.env.ANTHROPIC_BASE_URL = "https://elsewhere.example.test";
    fakeChild(7);
    expect(await run(ctx, "exec", ["--provider", "claude", "--session-id", "s1"], ["claude", "-p", "hi"])).toBe(7);
    expect(child!.command).toBe("claude");
    expect(child!.argv).toEqual(["-p", "hi"]);
    expect(child!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SECRET);
    expect(child!.env.CATALYST_SEAT_SESSION).toBe("s1");
    // The caller's own login variables never reach the child beside the held one.
    expect(child!.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(child!.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(printed(ctx)).not.toContain(SECRET);
    expect(printed(ctx)).toMatch(/issued claude account Work Max \(slot-b\): session s1, hold hold-1/);
    const statePath = join(dirname(seatStatePath(parseArgs(["seat", "status"]), ctx)), "session-s1.json");
    expect(readFileSync(statePath, "utf8")).not.toContain(SECRET);
    // The hold is kept when the command exits: no release call.
    expect(calls.some((c) => c.path === "/api/v1/agent/credential-release")).toBe(false);
  });

  test("--release gives the hold back when the command exits and forgets the session", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued(),
      "POST /api/v1/agent/credential-release": released,
      "GET /api/v1/coding-accounts": accounts,
    });
    fakeChild(0);
    expect(await run(ctx, "exec", ["--provider", "claude", "--release"], ["true"])).toBe(0);
    const release = calls.find((c) => c.path === "/api/v1/agent/credential-release")!;
    expect(release.body).toEqual({ accountSlot: "slot-b", holdId: "hold-1" });
    expect(existsSync(seatStatePath(parseArgs(["seat", "status"]), ctx))).toBe(false);
  });

  test("a GLM key goes in as the bearer with the provider's own endpoint", async () => {
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({
        provider: "glm",
        credentialProvider: "glm",
        accountSlot: "slot-g",
        credential: { provider: "glm", authKind: "anthropic_bearer", authToken: SECRET, generation: 1 },
      }),
      "GET /api/v1/coding-accounts": accounts,
    });
    fakeChild(0);
    expect(await run(ctx, "exec", ["--provider", "glm"], ["claude"])).toBe(0);
    expect(child!.env.ANTHROPIC_AUTH_TOKEN).toBe(SECRET);
    expect(child!.env.ANTHROPIC_BASE_URL).toBe("https://api.z.ai/api/anthropic");
    expect(child!.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(printed(ctx)).not.toContain(SECRET);
  });

  test("a Codex account writes auth.json at mode 600 into --codex-home and points CODEX_HOME at it", async () => {
    const authJson = JSON.stringify({ tokens: { access_token: SECRET, refresh_token: "sentinel" } });
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({
        provider: "codex",
        credentialProvider: "codex",
        accountSlot: "slot-c",
        credential: { provider: "codex", authKind: "codex_auth_json", authJson, generation: 1, brokered: true },
      }),
      "GET /api/v1/coding-accounts": accounts,
    });
    const home = join(ctx.home, "codex-scratch");
    fakeChild(0);
    expect(await run(ctx, "exec", ["--provider", "codex", "--codex-home", home], ["codex", "exec", "hi"])).toBe(0);
    expect(child!.env.CODEX_HOME).toBe(home);
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe(authJson);
    expect(statSync(join(home, "auth.json")).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(child!.env.OPENAI_API_KEY).toBeUndefined();
    expect(printed(ctx)).not.toContain(SECRET);
  });

  test("--release on a Codex account removes its auth.json with the hold", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({
        provider: "codex",
        accountSlot: "slot-c",
        credential: { provider: "codex", authKind: "codex_auth_json", authJson: JSON.stringify({ tokens: { access_token: SECRET } }), generation: 1 },
      }),
      "POST /api/v1/agent/credential-release": released,
      "GET /api/v1/coding-accounts": accounts,
    });
    const home = join(ctx.home, "codex-release");
    let seenDuringRun = false;
    seatChild.run = async () => {
      seenDuringRun = existsSync(join(home, "auth.json"));
      return 0;
    };
    expect(await run(ctx, "exec", ["--provider", "codex", "--codex-home", home, "--release"], ["codex"])).toBe(0);
    expect(seenDuringRun).toBe(true);
    expect(existsSync(join(home, "auth.json"))).toBe(false);
    expect(calls.some((c) => c.path === "/api/v1/agent/credential-release")).toBe(true);
  });

  test("--release gives the hold and the Codex auth.json back when the command cannot start", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({
        provider: "codex",
        accountSlot: "slot-c",
        credential: { provider: "codex", authKind: "codex_auth_json", authJson: JSON.stringify({ tokens: { access_token: SECRET } }), generation: 1 },
      }),
      "POST /api/v1/agent/credential-release": released,
      "GET /api/v1/coding-accounts": accounts,
    });
    const home = join(ctx.home, "codex-nostart");
    // The real seam: spawning a command that does not exist rejects with seat-exec-start.
    await expect(
      run(ctx, "exec", ["--provider", "codex", "--codex-home", home, "--release"], [join(ctx.home, "no-such-command")]),
    ).rejects.toThrow(/could not start/);
    expect(existsSync(join(home, "auth.json"))).toBe(false);
    expect(calls.filter((c) => c.path === "/api/v1/agent/credential-release")).toHaveLength(1);
  });

  test("a Codex ask without --codex-home is refused before any request, and nothing runs", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued() });
    fakeChild(0);
    await expect(run(ctx, "exec", ["--provider", "codex"], ["codex"])).rejects.toThrow(/--codex-home/);
    expect(child).toBeNull();
    expect(calls).toHaveLength(0);
  });

  test("a held Codex session without --codex-home is refused before any request and keeps its hold", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued() });
    const path = seedState(ctx, { provider: "codex", credentialProvider: "codex", accountSlot: "slot-c", label: "ChatGPT" });
    fakeChild(0);
    await expect(run(ctx, "exec", [], ["codex"])).rejects.toThrow(/--codex-home/);
    expect(calls).toHaveLength(0);
    expect(existsSync(path)).toBe(true);
  });

  test("a credential seat cannot deliver gives back a hold this exec took, but never one the session already had", async () => {
    const gateway = { provider: "claude", authKind: "model_gateway_pass", pass: SECRET, gatewayBaseUrl: "https://g", expiresAtMs: ENDS, generation: 1 };
    const fresh = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({ credential: gateway }),
      "POST /api/v1/agent/credential-release": released,
      "GET /api/v1/coding-accounts": accounts,
    });
    fakeChild(0);
    await expect(run(fresh.ctx, "exec", ["--provider", "claude"], ["claude"])).rejects.toThrow(/model_gateway_pass/);
    expect(fresh.calls.some((c) => c.path === "/api/v1/agent/credential-release")).toBe(true);

    const renewed = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({ outcome: "renewed", credential: gateway }),
      "POST /api/v1/agent/credential-release": released,
      "GET /api/v1/coding-accounts": accounts,
    });
    const path = seedState(renewed.ctx);
    await expect(run(renewed.ctx, "exec", [], ["claude"])).rejects.toThrow(/model_gateway_pass/);
    expect(renewed.calls.some((c) => c.path === "/api/v1/agent/credential-release")).toBe(false);
    expect(existsSync(path)).toBe(true);
    expect(child).toBeNull();
  });

  test("a checkout flag that disagrees with a live held session is refused, never dropped", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued() });
    seedState(ctx);
    fakeChild(0);
    for (const flags of [
      ["--provider", "codex", "--codex-home", join(ctx.home, "cx")],
      ["--provider", "claude", "--account", "Other"],
      ["--size", "big", "--harness", "claude"],
    ]) {
      await expect(run(ctx, "exec", flags, ["claude"])).rejects.toThrow(/this state holds Work Max \(slot-b\)/);
    }
    expect(calls).toHaveLength(0);
    expect(child).toBeNull();
    // Agreeing flags renew the held session.
    expect(await run(ctx, "exec", ["--provider", "claude", "--account", "Work Max"], ["claude"])).toBe(0);
    expect(calls.find((c) => c.path === "/api/v1/agent/credential-checkout")!.body).toMatchObject({ sessionId: "sess-1", accountSlot: "slot-b" });
  });

  test("a lapsed held session gives way to a fresh checkout that honours the flags", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({
        provider: "glm",
        accountSlot: "slot-g",
        credential: { provider: "glm", authKind: "anthropic_bearer", authToken: SECRET, generation: 1 },
      }),
      "GET /api/v1/coding-accounts": accounts,
    });
    seedState(ctx, { expiresAtMs: NOW - 1000 });
    fakeChild(0);
    expect(await run(ctx, "exec", ["--provider", "glm"], ["claude"])).toBe(0);
    const body = calls.find((c) => c.path === "/api/v1/agent/credential-checkout")!.body as Record<string, unknown>;
    expect(body.provider).toBe("glm");
    expect(body.sessionId).not.toBe("sess-1");
    expect(child!.env.ANTHROPIC_AUTH_TOKEN).toBe(SECRET);
  });

  test("a session this state holds is renewed on the same account", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued({ outcome: "renewed" }), "GET /api/v1/coding-accounts": accounts });
    seedState(ctx);
    fakeChild(0);
    expect(await run(ctx, "exec", [], ["claude"])).toBe(0);
    const post = calls.find((c) => c.path === "/api/v1/agent/credential-checkout")!;
    expect(post.body).toEqual({ sessionId: "sess-1", provider: "claude", accountSlot: "slot-b" });
    expect(printed(ctx)).toMatch(/renewed claude account/);
  });

  test("a lapsed hold that cannot be taken again says it ended and runs nothing", async () => {
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-checkout": () =>
        Response.json({ outcome: "refused", reason: "account_slot_unavailable", provider: "claude" }, { status: 409 }),
      "GET /api/v1/coding-accounts": accounts,
    });
    seedState(ctx, { expiresAtMs: NOW - 1000 });
    fakeChild(0);
    expect(await run(ctx, "exec", [], ["claude"])).toBe(2);
    expect(child).toBeNull();
    expect(printed(ctx)).toMatch(/the hold on Work Max \(slot-b\) ended .* and could not be taken again/);
    expect(printed(ctx)).toMatch(/seat exec refused: account_slot_unavailable/);
  });

  test("a live hold that is refused says only why, not that it ended", async () => {
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-checkout": () =>
        Response.json({ outcome: "refused", reason: "slot_no_longer_eligible", detail: "walled", provider: "claude" }, { status: 409 }),
      "GET /api/v1/coding-accounts": accounts,
    });
    seedState(ctx);
    fakeChild(0);
    expect(await run(ctx, "exec", [], ["claude"])).toBe(2);
    expect(child).toBeNull();
    expect(printed(ctx)).toMatch(/seat exec refused: slot_no_longer_eligible: walled/);
    expect(printed(ctx)).not.toMatch(/ended/);
  });

  test("renews the held session while the command runs, for a sized draw and a named account alike", async () => {
    for (const flags of [
      ["--size", "big", "--harness", "claude"],
      ["--provider", "claude", "--account", "Work Max"],
    ]) {
      const { ctx, calls } = seatCtx({
        "POST /api/v1/agent/credential-checkout": issued({ outcome: "issued" }),
        "GET /api/v1/coding-accounts": accounts,
      });
      vi.useFakeTimers();
      try {
        seatChild.run = async () => {
          await vi.advanceTimersByTimeAsync(RENEW_EVERY_MS + 1000);
          return 0;
        };
        expect(await run(ctx, "exec", flags, ["claude"])).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      const posts = calls.filter((c) => c.path === "/api/v1/agent/credential-checkout");
      expect(posts, flags.join(" ")).toHaveLength(2);
      const first = posts[0]!.body as Record<string, unknown>;
      expect(posts[1]!.body, flags.join(" ")).toEqual({
        sessionId: first.sessionId,
        provider: "claude",
        accountSlot: "slot-b",
      });
      expect(printed(ctx)).not.toMatch(/could not be renewed/);
    }
  });

  // The renewals of one long command. `answers` are the checkout's answers in order, the first being
  // the one exec starts with; the last repeats. `steps` are the waits while the command runs, and the
  // result is how many checkouts had been asked for after each.
  const CHECKOUT = "/api/v1/agent/credential-checkout";
  async function longRun(flags: string[], answers: (() => Response)[], steps: number[], over: { env?: Record<string, string> } = {}) {
    let n = 0;
    const { ctx, calls } = seatCtx({
      [`POST ${CHECKOUT}`]: () => answers[Math.min(n++, answers.length - 1)]!(),
      "POST /api/v1/agent/credential-release": released,
      "GET /api/v1/coding-accounts": accounts,
    });
    Object.assign(ctx.env, over.env);
    const asked: number[] = [];
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.useFakeTimers();
    try {
      seatChild.run = async () => {
        for (const ms of steps) {
          await vi.advanceTimersByTimeAsync(ms);
          asked.push(n);
        }
        return 7;
      };
      expect(await run(ctx, "exec", flags, ["claude"])).toBe(7);
      const atExit = n;
      await vi.advanceTimersByTimeAsync(3 * RENEW_EVERY_MS);
      expect(n, "nothing is asked after the command exits").toBe(atExit);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
    const posts = calls.filter((c) => c.path === CHECKOUT).map((c) => c.body as Record<string, unknown>);
    // Everything after the line that names the hold exec started with.
    return { ctx, calls, posts, asked, said: ctx.err.slice(1) };
  }
  const RETRY = RENEW_RETRY_MS + 0.5 * RENEW_RETRY_SPREAD_MS;
  const down = (): Response => {
    throw new TypeError("fetch failed");
  };
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => () => Response.json(body, { status, headers });

  test("a renewal that fails for a passing reason is tried again until it works, then goes back to the hour", async () => {
    for (const flags of [
      ["--size", "big", "--harness", "claude"],
      ["--provider", "claude", "--account", "Work Max"],
    ]) {
      const { posts, asked, said, ctx } = await longRun(
        flags,
        [issued(), down, answer(503, { error: "unavailable" }), issued({ outcome: "renewed", expiresAtMs: ENDS + 3_600_000 })],
        [RENEW_EVERY_MS, RETRY - 1, 1, RETRY, RENEW_EVERY_MS - 1, 1],
      );
      expect(asked, flags.join(" ")).toEqual([2, 2, 3, 4, 4, 5]);
      // Every try asks for the held session and account, never for a new draw.
      for (const post of posts.slice(1)) expect(post).toEqual({ sessionId: posts[0]!.sessionId, provider: "claude", accountSlot: "slot-b" });
      // One line when the failing stretch starts and one when it ends, not one per try.
      expect(said).toHaveLength(2);
      expect(said[0]).toMatch(/could not be renewed yet \(could not reach .*fetch failed\); the next try is in 6 minutes; it ends 2026-12-12T02:00/);
      expect(said[1]).toMatch(/the hold is renewed again; it ends 2026-12-12T03:00/);
      expect(JSON.parse(readFileSync(seatStatePath(parseArgs(["seat", "status"]), ctx), "utf8")).expiresAtMs).toBe(ENDS + 3_600_000);
    }
  });

  test("a second failing stretch is reported again", async () => {
    const { said } = await longRun(
      ["--provider", "claude"],
      [issued(), down, issued({ outcome: "renewed" }), down, issued({ outcome: "renewed" })],
      [RENEW_EVERY_MS, RETRY, RENEW_EVERY_MS, RETRY],
    );
    expect(said.map((l) => /renewed yet/.test(l))).toEqual([true, false, true, false]);
  });

  test("a clear refusal ends the renewals and is said once", async () => {
    for (const [final, why] of [
      [answer(409, { outcome: "refused", reason: "slot_no_longer_eligible", detail: "walled", provider: "claude" }), /slot_no_longer_eligible: walled/],
      [answer(401, { error: "unauthorized" }), /\(401\)/],
      [answer(403, { error: "forbidden" }), /\(403\)/],
    ] as const) {
      const { asked, said, calls } = await longRun(["--provider", "claude"], [issued(), final], [RENEW_EVERY_MS, 3 * RENEW_EVERY_MS]);
      expect(asked).toEqual([2, 2]);
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/could not be renewed and is not tried again/);
      expect(said[0]).toMatch(why);
      expect(said[0]).toMatch(/the command keeps running/);
      expect(calls.some((c) => c.path.endsWith("credential-release"))).toBe(false);
    }
  });

  test("a refusal after some passing failures ends the retries with one more line", async () => {
    const refused = answer(409, { outcome: "refused", reason: "account_slot_unavailable", provider: "claude" });
    const { asked, said } = await longRun(["--provider", "claude"], [issued(), down, down, refused], [RENEW_EVERY_MS, RETRY, RETRY, RENEW_EVERY_MS]);
    expect(asked).toEqual([2, 3, 4, 4]);
    expect(said).toHaveLength(2);
    expect(said[1]).toMatch(/is not tried again \(seat exec refused: account_slot_unavailable\)/);
  });

  test("a retry waits as long as the server asks, up to the normal hour", async () => {
    const limited = await longRun(
      ["--provider", "claude"],
      [issued(), answer(429, { error: "slow down" }, { "retry-after": "1200" }), issued({ outcome: "renewed" })],
      [RENEW_EVERY_MS, 20 * 60_000, 30_000],
    );
    expect(limited.asked).toEqual([2, 2, 3]);
    expect(limited.said[0]).toMatch(/the next try is in 21 minutes/);
    const busy = await longRun(
      ["--provider", "claude"],
      [issued(), answer(503, {}, { "retry-after": "9999999" }), issued({ outcome: "renewed" })],
      [RENEW_EVERY_MS, RENEW_EVERY_MS - 1, 1],
    );
    expect(busy.asked).toEqual([2, 2, 3]);
  });

  test("a lapsed hold is taken again only on the same account: another one is given back and the command keeps its login", async () => {
    const lapsed = issued({ expiresAtMs: NOW - 1 });
    const other = issued({ accountSlot: "slot-z", holdId: "hold-z", credential: { ...claudeCredential, setupToken: "other-login" } });
    const { asked, said, calls, ctx } = await longRun(["--provider", "claude"], [lapsed, down, other], [RENEW_EVERY_MS, RETRY, RENEW_EVERY_MS]);
    expect(asked).toEqual([2, 3, 3]);
    expect(said).toHaveLength(2);
    expect(said[1]).toMatch(/is not tried again \(the cloud offered another account\); the command keeps running/);
    // Only the hold nobody asked for is given back, and the state still names the account in use.
    expect(calls.filter((c) => c.path.endsWith("credential-release")).map((c) => c.body)).toEqual([{ accountSlot: "slot-z", holdId: "hold-z" }]);
    expect(JSON.parse(readFileSync(seatStatePath(parseArgs(["seat", "status"]), ctx), "utf8"))).toMatchObject({ accountSlot: "slot-b", holdId: "hold-1" });
    expect(printed(ctx)).not.toContain("other-login");
    // The same account, held anew after the lapse, goes on as before.
    const same = await longRun(["--provider", "claude"], [lapsed, down, issued({ holdId: "hold-2" })], [RENEW_EVERY_MS, RETRY, RENEW_EVERY_MS]);
    expect(same.asked).toEqual([2, 3, 4]);
    expect(same.said[1]).toMatch(/renewed again/);
  });

  test("a renewal still in flight when the command exits changes nothing after it, whichever way it ends", async () => {
    for (const end of [down, issued({ outcome: "renewed" })]) {
      const { ctx, calls } = seatCtx({ "GET /api/v1/coding-accounts": accounts });
      const route = ctx.fetch;
      let asked = 0;
      let finish = () => {};
      ctx.fetch = async (input, init) => {
        if (!String(input).endsWith(CHECKOUT)) return route(input, init);
        if (++asked === 1) return issued()();
        await new Promise<void>((go) => (finish = go));
        return end();
      };
      vi.useFakeTimers();
      try {
        seatChild.run = async () => {
          await vi.advanceTimersByTimeAsync(RENEW_EVERY_MS);
          return 0;
        };
        expect(await run(ctx, "exec", ["--provider", "claude"], ["claude"])).toBe(0);
        expect(asked).toBe(2);
        const before = ctx.err.length;
        finish();
        await vi.advanceTimersByTimeAsync(3 * RENEW_EVERY_MS);
        expect(asked).toBe(2);
        expect(ctx.err.length).toBe(before);
        expect(calls.some((c) => c.path.endsWith("credential-release"))).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  test("a renewal never follows the state to another account under the same session: it asks for nothing and releases only its own hold", async () => {
    // The command checks out another account with the session id exec gave it, into the same state.
    for (const moved of [
      { accountSlot: "slot-d", holdId: "hold-d" },
      { provider: "openai", accountSlot: "slot-c", holdId: "hold-d" },
    ]) {
      const { ctx, calls } = seatCtx({
        [`POST ${CHECKOUT}`]: (call) => {
          const slot = (call.body as { accountSlot?: string }).accountSlot ?? "slot-c";
          return issued({
            provider: "codex", credentialProvider: "codex", accountSlot: slot, holdId: slot === "slot-c" ? "hold-c" : "hold-d",
            credential: { provider: "codex", authKind: "codex_auth_json", authJson: JSON.stringify({ login: slot }) },
          })();
        },
        "POST /api/v1/agent/credential-release": () => Response.json({ outcome: "released", accountSlot: "slot-c", holdId: "hold-c" }),
        "GET /api/v1/coding-accounts": accounts,
      });
      const home = join(ctx.home, "codex-home");
      const state = seatStatePath(parseArgs(["seat", "status"]), ctx);
      let login = "";
      vi.useFakeTimers();
      try {
        seatChild.run = async (_command, _argv, env) => {
          seedState(ctx, { sessionId: env.CATALYST_SEAT_SESSION!, provider: "codex", label: "Second", ...moved });
          await vi.advanceTimersByTimeAsync(3 * RENEW_EVERY_MS);
          login = readFileSync(join(home, "auth.json"), "utf8");
          return 0;
        };
        expect(await run(ctx, "exec", ["--provider", "codex", "--codex-home", home, "--release"], ["codex"])).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      expect(login).toBe('{"login":"slot-c"}');
      expect(calls.filter((c) => c.path === CHECKOUT)).toHaveLength(1);
      expect(calls.filter((c) => c.path.endsWith("credential-release")).map((c) => c.body)).toEqual([{ accountSlot: "slot-c", holdId: "hold-c" }]);
      // The other checkout's record is left as it is.
      expect(JSON.parse(readFileSync(state, "utf8"))).toMatchObject(moved);
      expect(ctx.err.filter((l) => /is not tried again \(this state now holds another account\)/.test(l))).toHaveLength(1);
    }
  });

  test("--release waits for a renewal in flight and gives back the hold it returned", async () => {
    for (const [end, hold] of [[issued({ holdId: "hold-2" }), "hold-2"], [down, "hold-1"]] as const) {
      const { ctx, calls } = seatCtx({
        "GET /api/v1/coding-accounts": accounts,
        "POST /api/v1/agent/credential-release": (call) => Response.json({ outcome: "released", ...(call.body as object) }),
      });
      const route = ctx.fetch;
      let asked = 0;
      let finish = () => {};
      ctx.fetch = async (input, init) => {
        if (!String(input).endsWith(CHECKOUT)) return route(input, init);
        if (++asked === 1) return issued()();
        await new Promise<void>((go) => (finish = go));
        return end();
      };
      vi.useFakeTimers();
      try {
        seatChild.run = async () => {
          await vi.advanceTimersByTimeAsync(RENEW_EVERY_MS);
          return 5;
        };
        const done = run(ctx, "exec", ["--provider", "claude", "--release"], ["claude"]);
        await vi.advanceTimersByTimeAsync(RENEW_EVERY_MS + 1000);
        const releases = () => calls.filter((c) => c.path.endsWith("credential-release")).map((c) => c.body);
        expect(asked).toBe(2);
        expect(releases()).toEqual([]);
        finish();
        expect(await done).toBe(5);
        expect(releases()).toEqual([{ accountSlot: "slot-b", holdId: hold }]);
        expect(existsSync(seatStatePath(parseArgs(["seat", "status"]), ctx))).toBe(false);
        expect(printed(ctx)).not.toMatch(/could not be renewed/);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  test("two seats on one saved login: the one whose refresh loses the race goes on renewing", async () => {
    const { ctx, calls } = seatCtx({ [`POST ${CHECKOUT}`]: issued(), "GET /api/v1/coding-accounts": accounts });
    let now = NOW;
    ctx.now = () => new Date(now);
    const login = (n: number) => ({
      baseUrl: "https://cloud.example.test", account: "acct", slug: "acct", name: "Acct", permissions: null, principal: "user",
      joinedAt: new Date(NOW).toISOString(), lastSkillBundleVersion: null,
      auth: { kind: "oauth", accessToken: `at-${n}`, refreshToken: `rt-${n}`, sessionId: "login-1", expiresAt: new Date(now + 5 * 60_000).toISOString() },
    }) as unknown as CustomerConfig;
    writeConfig(ctx.home, login(1));
    const route = ctx.fetch;
    let refused = 0;
    let seat = 1;
    ctx.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/v1/auth/cli"))
        return Response.json({ clientId: "c", issuer: "i", deviceAuthorizationUrl: "https://login.test/d", tokenUrl: "https://login.test/t", jwksUrl: "https://login.test/j" });
      if (url === "https://login.test/t") {
        // Each refresh token works once, and the other seat always used this one a moment before.
        refused++;
        setTimeout(() => writeConfig(ctx.home, login(++seat)), 300);
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return route(input, init);
    };
    vi.useFakeTimers();
    try {
      seatChild.run = async () => {
        for (let hour = 0; hour < 3; hour++) {
          now += RENEW_EVERY_MS;
          await vi.advanceTimersByTimeAsync(RENEW_EVERY_MS);
          await vi.advanceTimersByTimeAsync(5_000);
        }
        return 0;
      };
      expect(await cmdSeat(parseArgs(["seat", "exec", "--provider", "claude", "--", "claude"]), ctx)).toBe(0);
    } finally {
      vi.useRealTimers();
      resetDiscoveryCache();
    }
    expect(refused).toBe(3);
    expect(calls.filter((c) => c.path === CHECKOUT)).toHaveLength(4);
    expect(ctx.err.slice(1)).toEqual([]);
  });

  test("a hold on another account that cannot be given back is named", async () => {
    const { ctx } = seatCtx({ "GET /api/v1/coding-accounts": accounts, "POST /api/v1/agent/credential-release": answer(503, {}) });
    const route = ctx.fetch;
    let asked = 0;
    ctx.fetch = async (input, init) =>
      !String(input).endsWith(CHECKOUT) ? route(input, init) : ++asked === 1 ? issued()() : issued({ accountSlot: "slot-z", holdId: "hold-z" })();
    vi.useFakeTimers();
    try {
      seatChild.run = async () => {
        await vi.advanceTimersByTimeAsync(RENEW_EVERY_MS);
        return 0;
      };
      expect(await run(ctx, "exec", ["--provider", "claude"], ["claude"])).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(printed(ctx)).toMatch(/the cloud offered another account, and its hold hold-z could not be given back; it lapses 2026-12-12T02:00/);
  });

  test("only an unreached cloud, a cut-off answer, a 429 and a 5xx can pass by themselves", () => {
    const http = (status: number) => new CliError("x", "http", 2, status);
    expect([new MeError("x", "network"), new MeError("x", "shape"), new CliError("x", "network"), new CliError("x", "shape"), http(429), http(500), http(503)].map(canPass)).toEqual(Array(7).fill(true));
    expect(
      [http(400), http(401), http(403), http(404), http(499), new CliError("x", "session-expired"), new CliError("x", "seat-state-moved"), new MeError("x", "http", 500), new Error("x"), "x"].map(canPass),
    ).toEqual(Array(10).fill(false));
    expect(retryDelay(http(500), 0)).toBe(RENEW_RETRY_MS);
    expect(retryDelay(http(500), 1)).toBe(RENEW_RETRY_MS + RENEW_RETRY_SPREAD_MS);
    const after = (value: string) => retryAfterMs(new Headers({ "retry-after": value }), NOW);
    expect([after("30"), after(new Date(NOW + 90_000).toUTCString()), after(new Date(NOW - 90_000).toUTCString()), after("soon")]).toEqual([30_000, 90_000, 0, undefined]);
    expect(retryAfterMs(new Headers())).toBeUndefined();
  });

  test("--release gives the hold back even when the Codex login file cannot be removed, and says so", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({
        provider: "codex", credentialProvider: "codex", accountSlot: "slot-c",
        credential: { provider: "codex", authKind: "codex_auth_json", authJson: '{"tokens":"codex-secret"}' },
      }),
      "POST /api/v1/agent/credential-release": () => Response.json({ outcome: "released", accountSlot: "slot-c", holdId: "hold-1" }),
      "GET /api/v1/coding-accounts": accounts,
    });
    const home = join(ctx.home, "codex-home");
    const auth = join(home, "auth.json");
    seatChild.run = async () => {
      // A directory in the file's place makes the removal throw.
      rmSync(auth);
      mkdirSync(join(auth, "kept"), { recursive: true });
      return 3;
    };
    expect(await run(ctx, "exec", ["--provider", "codex", "--codex-home", home, "--release"], ["codex"])).toBe(3);
    expect(calls.filter((c) => c.path.endsWith("credential-release")).map((c) => c.body)).toEqual([{ accountSlot: "slot-c", holdId: "hold-1" }]);
    expect(printed(ctx)).toMatch(/could not remove .*auth\.json \(\w+\); it holds a login/);
    expect(printed(ctx)).not.toContain("codex-secret");
  });

  test("a command ended by a signal exits with the shell's code for it", async () => {
    for (const [signal, code] of [["SEGV", 139], ["KILL", 137], ["TERM", 143], ["ABRT", 134]] as const)
      expect(await seatChild.run("/bin/sh", ["-c", `kill -${signal} $$`], {}), signal).toBe(code);
  });

  test("a renewal after the session left the state takes no fresh hold", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued(),
      "GET /api/v1/coding-accounts": accounts,
    });
    const statePath = seatStatePath(parseArgs(["seat", "status"]), ctx);
    vi.useFakeTimers();
    try {
      seatChild.run = async () => {
        // Another shell released the session meanwhile (catalyst seat release clears the state).
        rmSync(statePath, { force: true });
        await vi.advanceTimersByTimeAsync(RENEW_EVERY_MS + 1000);
        return 0;
      };
      expect(await run(ctx, "exec", ["--size", "big", "--harness", "claude"], ["claude"])).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(calls.filter((c) => c.path === "/api/v1/agent/credential-checkout")).toHaveLength(1);
    expect(printed(ctx)).toMatch(/could not be renewed/);
    expect(existsSync(statePath)).toBe(false);
  });

  test("a renewal after another session replaced the state renews neither session", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued(),
      "GET /api/v1/coding-accounts": accounts,
    });
    vi.useFakeTimers();
    try {
      seatChild.run = async () => {
        // Another exec took a new session in the same state file meanwhile.
        seedState(ctx, { sessionId: "someone-else", holdId: "hold-other" });
        await vi.advanceTimersByTimeAsync(RENEW_EVERY_MS + 1000);
        return 0;
      };
      expect(await run(ctx, "exec", ["--provider", "claude"], ["claude"])).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(calls.filter((c) => c.path === "/api/v1/agent/credential-checkout")).toHaveLength(1);
    expect(printed(ctx)).toMatch(/could not be renewed/);
  });

  test("asks for no hold when the state directory cannot record one", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued() });
    writeFileSync(join(ctx.home, "blocker"), "");
    ctx.env.XDG_STATE_HOME = join(ctx.home, "blocker", "state");
    await expect(run(ctx, "exec", ["--provider", "claude"], ["claude"])).rejects.toThrow(/not usable/);
    expect(calls.filter((c) => c.path === "/api/v1/agent/credential-checkout")).toHaveLength(0);
  });

  test("gives a fresh hold back when the state cannot record it, and runs nothing", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued(),
      "POST /api/v1/agent/credential-release": released,
    });
    const statePath = seatStatePath(parseArgs(["seat", "status"]), ctx);
    // The temp file the state write needs is a directory, so the write fails after the grant.
    mkdirSync(`${statePath}.${process.pid}.tmp`, { recursive: true });
    let ran = false;
    seatChild.run = async () => {
      ran = true;
      return 0;
    };
    await expect(run(ctx, "exec", ["--provider", "claude"], ["claude"])).rejects.toThrow(/could not record hold hold-1/);
    expect(ran).toBe(false);
    expect(calls.filter((c) => c.path === "/api/v1/agent/credential-release").map((c) => c.body)).toEqual([
      { accountSlot: "slot-b", holdId: "hold-1" },
    ]);
  });

  test("a renewal the state cannot record keeps the live hold and the command running", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued(),
      "POST /api/v1/agent/credential-release": released,
      "GET /api/v1/coding-accounts": accounts,
    });
    const statePath = seatStatePath(parseArgs(["seat", "status"]), ctx);
    vi.useFakeTimers();
    try {
      seatChild.run = async () => {
        // From here on the state write fails: its temp file path is a directory.
        mkdirSync(`${statePath}.${process.pid}.tmp`, { recursive: true });
        await vi.advanceTimersByTimeAsync(RENEW_EVERY_MS + 1000);
        return 7;
      };
      expect(await run(ctx, "exec", ["--provider", "claude"], ["claude"])).toBe(7);
    } finally {
      vi.useRealTimers();
    }
    expect(calls.filter((c) => c.path === "/api/v1/agent/credential-checkout")).toHaveLength(2);
    expect(calls.filter((c) => c.path === "/api/v1/agent/credential-release")).toHaveLength(0);
    expect(printed(ctx)).toMatch(/could not be renewed/);
  });

  test("--release keeps the record of the same session's newer hold", async () => {
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued(),
      "POST /api/v1/agent/credential-release": released,
      "GET /api/v1/coding-accounts": accounts,
    });
    const statePath = seatStatePath(parseArgs(["seat", "status"]), ctx);
    seatChild.run = async () => {
      const own = JSON.parse(readFileSync(statePath, "utf8")) as SeatState;
      // Another shell checked the same session out again and saved its new hold here.
      seedState(ctx, { sessionId: own.sessionId, holdId: "hold-2" });
      return 0;
    };
    expect(await run(ctx, "exec", ["--provider", "claude", "--release"], ["claude"])).toBe(0);
    expect((JSON.parse(readFileSync(statePath, "utf8")) as SeatState).holdId).toBe("hold-2");
  });

  test("--release keeps the record of a newer hold saved to the same state meanwhile", async () => {
    const { ctx, calls } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued(),
      "POST /api/v1/agent/credential-release": released,
      "GET /api/v1/coding-accounts": accounts,
    });
    const statePath = seatStatePath(parseArgs(["seat", "status"]), ctx);
    seatChild.run = async () => {
      // A later exec, its own hold released by hand, saved another session to this state.
      seedState(ctx, { sessionId: "newer", holdId: "hold-newer" });
      return 0;
    };
    expect(await run(ctx, "exec", ["--provider", "claude", "--release"], ["claude"])).toBe(0);
    expect(calls.filter((c) => c.path === "/api/v1/agent/credential-release")).toHaveLength(1);
    expect((JSON.parse(readFileSync(statePath, "utf8")) as SeatState).sessionId).toBe("newer");
  });

  test("needs a command after --", async () => {
    const { ctx } = seatCtx({});
    await expect(run(ctx, "exec", ["--provider", "claude"])).rejects.toThrow(/needs a command/);
  });
});

describe("seat credential-file", () => {
  test("writes NAME=value lines at mode 600 and prints only the hold", async () => {
    const { ctx } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued(), "GET /api/v1/coding-accounts": accounts });
    const out = join(ctx.home, "seat.env");
    expect(await run(ctx, "credential-file", ["--provider", "claude", "--out", out])).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${SECRET}\n`);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(printed(ctx)).not.toContain(SECRET);
    expect(ctx.out.join("\n")).toMatch(/credential written to .*seat\.env \(mode 600\)/);
  });

  test("a Codex account's file is its auth.json", async () => {
    const authJson = JSON.stringify({ tokens: { access_token: SECRET } });
    const { ctx } = seatCtx({
      "POST /api/v1/agent/credential-checkout": issued({
        provider: "codex",
        accountSlot: "slot-c",
        credential: { provider: "codex", authKind: "codex_auth_json", authJson, generation: 1 },
      }),
      "GET /api/v1/coding-accounts": accounts,
    });
    const out = join(ctx.home, "auth.json");
    expect(await run(ctx, "credential-file", ["--provider", "codex", "--out", out, "--json"])).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(authJson);
    expect(JSON.parse(ctx.out[0]!)).toMatchObject({ format: "codex-auth-json", holdId: "hold-1" });
    expect(printed(ctx)).not.toContain(SECRET);
  });

  test("a missing directory is refused before any hold is taken", async () => {
    const { ctx, calls } = seatCtx({ "POST /api/v1/agent/credential-checkout": issued() });
    await expect(run(ctx, "credential-file", ["--provider", "claude", "--out", join(ctx.home, "nope", "x.env")])).rejects.toThrow(
      /does not exist/,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("renewal cadence", () => {
  test("hourly, or five minutes before a brokered access token ends, never under a minute", () => {
    expect(nextRenewDelay({ authKind: "claude_setup_token", setupToken: "x" }, NOW)).toBe(RENEW_EVERY_MS);
    expect(nextRenewDelay({ authKind: "codex_auth_json", authJson: "{}", accessExpiresAtMs: NOW + 30 * 60_000 }, NOW)).toBe(25 * 60_000);
    expect(nextRenewDelay({ authKind: "codex_auth_json", authJson: "{}", accessExpiresAtMs: NOW + 2 * 60_000 }, NOW)).toBe(60_000);
  });
});
