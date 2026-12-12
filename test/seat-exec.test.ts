import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parseArgs } from "../src/args";
import { cmdSeat, seatStatePath, type SeatState } from "../src/seat";
import { nextRenewDelay, RENEW_EVERY_MS, seatChild } from "../src/seat-exec";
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
