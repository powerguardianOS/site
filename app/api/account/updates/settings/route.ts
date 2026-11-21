export const runtime = 'edge';

// CLOUD-UPD V1: channel and auto-update of one site, from PG Cloud. JSON + same origin + signed in (ownerGuard), then
// siteAccess: owner/admin only (viewer 403, anyone else 404), then a passed step-up (it is not used up here; starting an
// update uses it up). The controller applies it with its next heartbeat (signed command, app/lib/updates.ts).
//   POST { site_id, channel?: 'stable'|'beta'|'test', auto_update?: boolean } → { ok, pending }
import { ownerGuard } from '@/app/lib/owner';
import { readCapped } from '@/app/lib/body';
import { rateLimited } from '@/app/lib/ratelimit';
import { activityCtx } from '@/app/lib/client-info';
import { hasStepUp, STEP_UP_REQUIRED } from '@/app/lib/step-up';
import { applySettings, parseSettings, resolveTargets } from '@/app/lib/updates-api';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const raw = await readCapped(request, 4096);
  if (raw === null) return json({ error: 'payload too large' }, 413);
  let body: unknown = null;
  try { body = JSON.parse(raw); } catch { /* answered below */ }
  const p = parseSettings(body);
  if (!p.ok) return json({ error: p.error, message: p.message }, p.status);
  if (await rateLimited(`upd:settings:${who.email}`, 60, 3600)) return json({ error: 'too_many', message: 'Too many changes. Try again later.' }, 429);
  const t = await resolveTargets(who.email, [p.site_id]);
  if (!t.ok) return json({ error: t.error, message: t.message }, t.status);
  if (!(await hasStepUp(who.sessionId))) return json(STEP_UP_REQUIRED, 403);
  const r = await applySettings(who.email, t.targets[0], p.change, activityCtx(request));
  return r.ok ? json({ ok: true, pending: r.pending }) : json({ error: r.error, message: r.message }, r.status);
}
