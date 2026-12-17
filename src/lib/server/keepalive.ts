// GET /api/keepalive: a daily Vercel Cron sends one Redis write so the free Upstash
// database never reaches 14 days without traffic (it is archived after that).
// Only Vercel Cron may call it: the request must carry `Authorization: Bearer
// $CRON_SECRET`. Fails closed: with no CRON_SECRET set, every request is refused.
// Nothing is logged; the response carries no env values or error details.
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const KEEPALIVE_KEY = "pv3:blob:keepalive";
/** The key outlives two missed runs, so it never piles up. */
export const KEEPALIVE_TTL_SEC = 3 * 24 * 60 * 60;
const TIMEOUT_MS = 3000;

export type KeepaliveStore = {
  set(key: string, value: string, opts: { ex: number }): Promise<unknown>;
};

export type KeepaliveDeps = {
  env: () => Record<string, string | undefined>;
  store: (cfg: { url: string; token: string }) => KeepaliveStore;
  now: () => number;
};

const redisEnv = z.object({
  KV_REST_API_URL: z
    .string()
    .trim()
    .startsWith("https://")
    .refine((v) => URL.canParse(v)),
  KV_REST_API_TOKEN: z.string().trim().min(1),
});

const digest = (s: string): Buffer => createHash("sha256").update(s).digest();

/** Constant-time check of the Authorization header against `Bearer <secret>`. */
export function authorized(header: string | null, secret: string): boolean {
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${secret}`));
}

const json = (status: number, body: Record<string, string>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export function createKeepaliveHandler(
  deps: KeepaliveDeps,
): (ctx: { request: Request }) => Promise<Response> {
  return async ({ request }) => {
    if (request.method !== "GET")
      return json(405, { status: "method_not_allowed" });

    const env = deps.env();
    const secret = env.CRON_SECRET?.trim();
    if (!secret) return json(503, { status: "unavailable" });
    if (!authorized(request.headers.get("authorization"), secret))
      return json(401, { status: "unauthorized" });

    const parsed = redisEnv.safeParse(env);
    if (!parsed.success) return json(503, { status: "unavailable" });

    try {
      const store = deps.store({
        url: parsed.data.KV_REST_API_URL,
        token: parsed.data.KV_REST_API_TOKEN,
      });
      await withTimeout(
        store.set(KEEPALIVE_KEY, String(deps.now()), { ex: KEEPALIVE_TTL_SEC }),
        TIMEOUT_MS,
      );
    } catch {
      return json(503, { status: "unavailable" });
    }
    return json(200, { status: "ok" });
  };
}
