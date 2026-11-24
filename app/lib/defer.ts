// CLOUD-AUTH: work that must not change how long a response takes (the bookkeeping of a refused password, which only
// exists for some addresses). On Cloudflare it runs after the response through the request's waitUntil; where there is
// no such context (next dev, tests) it is simply awaited. Never throws.
type Ctx = { ctx?: { waitUntil?: (p: Promise<unknown>) => void } };

export async function later(task: () => Promise<unknown>): Promise<void> {
  const p = Promise.resolve().then(task).catch(() => {});
  const cf = (globalThis as Record<symbol, Ctx | undefined>)[Symbol.for('__cloudflare-request-context__')];
  if (typeof cf?.ctx?.waitUntil === 'function') { cf.ctx.waitUntil(p); return; }
  await p;
}
