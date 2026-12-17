import type { APIRoute } from "astro";
import { Redis } from "@upstash/redis";
import { createKeepaliveHandler } from "../../lib/server/keepalive.ts";

export const prerender = false;

export const GET: APIRoute = createKeepaliveHandler({
  env: () => process.env,
  store: ({ url, token }) => new Redis({ url, token }),
  now: () => Date.now(),
});

// Any other method is answered by the same handler, which returns 405.
export const ALL: APIRoute = GET;
