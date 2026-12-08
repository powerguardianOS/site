export const runtime = 'edge';

// STAGE-1 N4: publish-release.sh tells the cloud about a new release at once.
//   POST {"channel","version","published"}   X-PG-Release-Signature: base64 RSA-SHA256 over the exact body, release key
// Only the offline release key can make this valid (checked with PG_RELEASE_PUBKEY); anything else is a plain 401. The
// note is only a hint for the admin view: what controllers install is decided by the signed latest.json they read
// themselves, and the cloud re-reads that every 5 minutes anyway, so a lost or replayed note costs nothing.
import { readCapped } from '@/app/lib/body';
import { clientIp, rateLimited } from '@/app/lib/ratelimit';
import { noteRelease, parseReleasePost, verifyRelease } from '@/app/lib/rollout';

const MAX_AGE_S = 2 * 86_400; // an old signed note replayed later is not news
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function POST(request: Request) {
  if (await rateLimited(`release:${clientIp(request)}`, 30, 3600)) return json({ error: 'too_many' }, 429);
  const raw = await readCapped(request, 2048);
  const sigHeader = request.headers.get('x-pg-release-signature') ?? '';
  if (raw === null || !/^[A-Za-z0-9+/]+={0,2}$/.test(sigHeader) || sigHeader.length > 1024) return json({ error: 'unauthorized' }, 401);
  let ok = false;
  try { ok = await verifyRelease(new TextEncoder().encode(raw), b64(sigHeader)); } catch { /* not valid base64: refused below */ }
  if (!ok) return json({ error: 'unauthorized' }, 401);
  const p = parseReleasePost(raw);
  const nowS = Math.floor(Date.now() / 1000);
  if (!p || nowS - p.published > MAX_AGE_S || p.published - nowS > 3600) return json({ error: 'bad_request' }, 400);
  await noteRelease(p);
  return json({ ok: true });
}
