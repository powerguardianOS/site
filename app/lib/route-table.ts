// Several API routes are served by one edge function each on purpose: on Cloudflare Pages every edge route
// becomes its own ~400 KB function and the bundle must stay under 25 MiB. The URLs, methods and handlers are
// unchanged; this only picks the handler for a path.
type Handler<R extends Request> = (req: R) => Promise<Response>;
export type RouteTable<R extends Request = Request> = Record<string, { GET?: Handler<R>; POST?: Handler<R> }>;

export function dispatch<R extends Request>(table: RouteTable<R>, method: 'GET' | 'POST', segments: string[], req: R): Promise<Response> {
  // Match on whole segments: a decoded %2F inside one segment must not reach another route.
  if (!segments.length || segments.some(s => !s || s.includes('/'))) return Promise.resolve(notFound());
  const key = segments.join('/');
  const route = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
  if (!route) return Promise.resolve(notFound());
  const handler = route[method];
  if (!handler) {
    const allow = (['GET', 'POST'] as const).filter(m => route[m]).join(', ');
    return Promise.resolve(new Response(null, { status: 405, headers: { Allow: allow } }));
  }
  return handler(req);
}

const notFound = () => new Response('Not found', { status: 404 });
