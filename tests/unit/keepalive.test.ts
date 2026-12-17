import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  KEEPALIVE_KEY,
  KEEPALIVE_TTL_SEC,
  authorized,
  createKeepaliveHandler,
  type KeepaliveStore,
} from "../../src/lib/server/keepalive";
import { prerender } from "../../src/pages/api/keepalive";

const SECRET = "test-cron-secret-0123456789abcdef";
const ENV = {
  CRON_SECRET: SECRET,
  KV_REST_API_URL: "https://example.upstash.io",
  KV_REST_API_TOKEN: "test-token",
};

function setup(
  env: Record<string, string | undefined> = ENV,
  set: KeepaliveStore["set"] = vi.fn(async () => "OK"),
) {
  const store = vi.fn(() => ({ set }));
  const handler = createKeepaliveHandler({
    env: () => env,
    store,
    now: () => 1_700_000_000_000,
  });
  const call = (
    init: RequestInit = {},
    auth: string | null = `Bearer ${SECRET}`,
  ) => {
    const headers = new Headers(init.headers);
    if (auth !== null) headers.set("authorization", auth);
    return handler({
      request: new Request("https://avanegas.com/api/keepalive", {
        ...init,
        headers,
      }),
    });
  };
  return { call, store, set };
}

describe("keepalive", () => {
  it("writes one expiring key to Redis and returns ok", async () => {
    const { call, store, set } = setup();
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(store).toHaveBeenCalledWith({
      url: ENV.KV_REST_API_URL,
      token: ENV.KV_REST_API_TOKEN,
    });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(KEEPALIVE_KEY, "1700000000000", {
      ex: KEEPALIVE_TTL_SEC,
    });
  });

  it("keeps its key under the shared pv3: root", () => {
    expect(KEEPALIVE_KEY.startsWith("pv3:")).toBe(true);
  });

  it.each([
    ["no header", null],
    ["wrong secret", "Bearer nope"],
    ["missing Bearer", SECRET],
    ["empty", ""],
  ])("rejects %s with 401 and never touches Redis", async (_, auth) => {
    const { call, store } = setup();
    const res = await call({}, auth);
    expect(res.status).toBe(401);
    expect(store).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "   "])(
    "fails closed when CRON_SECRET is %j",
    async (secret) => {
      const { call, store } = setup({ ...ENV, CRON_SECRET: secret });
      const res = await call({}, "Bearer ");
      expect(res.status).toBe(503);
      expect(store).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing URL", { ...ENV, KV_REST_API_URL: undefined }],
    ["http URL", { ...ENV, KV_REST_API_URL: "http://example.upstash.io" }],
    ["missing token", { ...ENV, KV_REST_API_TOKEN: undefined }],
  ])("returns 503 with %s", async (_, env) => {
    const { call, store } = setup(env);
    const res = await call();
    expect(res.status).toBe(503);
    expect(store).not.toHaveBeenCalled();
  });

  it("returns 503 without details when Redis throws", async () => {
    const { call } = setup(
      ENV,
      vi.fn(async () => {
        throw new Error("boom https://example.upstash.io test-token");
      }),
    );
    const res = await call();
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toContain("boom");
    expect(text).not.toContain("test-token");
  });

  it("returns 503 when Redis hangs", async () => {
    vi.useFakeTimers();
    try {
      const { call } = setup(ENV, () => new Promise(() => {}));
      const pending = call();
      await vi.advanceTimersByTimeAsync(3000);
      expect((await pending).status).toBe(503);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers other methods with 405", async () => {
    const { call, store } = setup();
    const res = await call({ method: "POST" });
    expect(res.status).toBe(405);
    expect(store).not.toHaveBeenCalled();
  });

  it("authorized() needs the exact Bearer value", () => {
    expect(authorized(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(authorized(`Bearer ${SECRET} `, SECRET)).toBe(false);
    expect(authorized(`bearer ${SECRET}`, SECRET)).toBe(false);
    expect(authorized(null, SECRET)).toBe(false);
  });

  it("is an on-demand route", () => {
    expect(prerender).toBe(false);
  });

  it("vercel.json schedules it daily", () => {
    const config = JSON.parse(readFileSync("vercel.json", "utf8")) as {
      crons?: { path: string; schedule: string }[];
    };
    const cron = config.crons?.find((c) => c.path === "/api/keepalive");
    expect(cron).toBeDefined();
    // minute hour * * *: once a day, well inside the 14-day window.
    expect(cron?.schedule).toMatch(/^\d{1,2} \d{1,2} \* \* \*$/);
  });
});
