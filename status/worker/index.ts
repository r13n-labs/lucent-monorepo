// Worker entry module. Keep this file to the default handler only: the
// runtime rejects any other export (e.g. constants) at startup.
import { handleRequest, type EdgeCache, type Env } from "./handler.ts";

type Context = { waitUntil(promise: Promise<unknown>): void };

export default {
  fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const cache = (globalThis.caches as unknown as { default?: EdgeCache } | undefined)?.default ?? null;
    return handleRequest(request, env, {
      cache,
      waitUntil: (promise) => ctx.waitUntil(promise),
    });
  },
};
