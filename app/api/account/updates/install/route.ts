export const runtime = 'edge';

// CLOUD-UPD V1: start updates from PG Cloud — one site, or a whole "Update all". JSON + same origin + signed in
// (ownerGuard), then siteAccess for EVERY site in the list (a stranger's anywhere → 404, a viewer's → 403, nothing
// started), then a passed step-up, taken atomically by this call: one confirmation covers the whole list. Each site gets the
// latest version its controller reported, nothing else; it starts with the controller's next heartbeat.
//   POST { items: [{ site_id, component: 'controller'|'os' }] } → { results: [{ site_id, component, ok, request_id?, reason?, message? }] }
import { ownerGuard } from '@/app/lib/owner';
import { readCapped } from '@/app/lib/body';
import { rateLimited } from '@/app/lib/ratelimit';
import { activityCtx } from '@/app/lib/client-info';
import { takeStepUp, STEP_UP_REQUIRED } from '@/app/lib/step-up';
import { parseInstall, requestOne, resolveTargets, type InstallResult } from '@/app/lib/updates-api';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const raw = await readCapped(request, 16_384);
  if (raw === null) return json({ error: 'payload too large' }, 413);
  let body: unknown = null;
  try { body = JSON.parse(raw); } catch { /* answered below */ }
  const p = parseInstall(body);
  if (!p.ok) return json({ error: p.error, message: p.message }, p.status);
  if (await rateLimited(`upd:install:${who.email}`, 30, 3600)) return json({ error: 'too_many', message: 'Too many update requests. Try again later.' }, 429);
  const t = await resolveTargets(who.email, [...new Set(p.items.map((i) => i.site_id))]);
  if (!t.ok) return json({ error: t.error, message: t.message }, t.status);
  // checked and used up in one step: of two parallel presses on one confirmation only one gets through
  if (!(await takeStepUp(who.sessionId))) return json(STEP_UP_REQUIRED, 403);
  const ctx = activityCtx(request);
  // per site: one that fails never turns the whole list into an error after the confirmation was used
  const results: InstallResult[] = await Promise.all(p.items.map(async (it) => {
    try {
      return await requestOne(who.email, t.targets.find((x) => x.l.id === it.site_id)!, it.component, ctx);
    } catch {
      return { site_id: it.site_id, component: it.component, ok: false, reason: 'error', message: 'Could not start it. Try again.' };
    }
  }));
  return json({ results });
}
