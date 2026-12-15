export const runtime = 'edge';

// UPD-SCHED S3: the update window and the planned update of a site, from PG Cloud. JSON + same origin + signed in
// (ownerGuard), then siteAccess for every site (a stranger's anywhere → 404, nothing changed), then owner only (an admin
// or viewer of a shared site 403), then a passed step-up (not used up, as for the channel). The controller applies it
// with its next heartbeat (signed command, app/lib/updates.ts) and checks every rule again itself. Install now is the
// install route.
//   POST { action: 'window', site_ids: [..], days, start, end }         → { results: [{ site_id, ok, reason?, message?, pending? }] }
//   POST { action: 'reschedule', site_id, version, at } | { action: 'skip', site_id, version } → { ok, pending }
import { ownerGuard } from '@/app/lib/owner';
import { readCapped } from '@/app/lib/body';
import { rateLimited } from '@/app/lib/ratelimit';
import { activityCtx } from '@/app/lib/client-info';
import { hasStepUp, STEP_UP_REQUIRED } from '@/app/lib/step-up';
import { applyWindow, ownerOnly, parseSchedule, requestSchedule, resolveTargets, type SchedResult } from '@/app/lib/updates-api';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const raw = await readCapped(request, 8192);
  if (raw === null) return json({ error: 'payload too large' }, 413);
  let body: unknown = null;
  try { body = JSON.parse(raw); } catch { /* answered below */ }
  const p = parseSchedule(body);
  if (!p.ok) return json({ error: p.error, message: p.message }, p.status);
  if (await rateLimited(`upd:schedule:${who.email}`, 60, 3600)) return json({ error: 'too_many', message: 'Too many changes. Try again later.' }, 429);
  const t = await resolveTargets(who.email, p.site_ids);
  if (!t.ok) return json({ error: t.error, message: t.message }, t.status);
  const notOwner = ownerOnly(t.targets);
  if (notOwner) return json({ error: notOwner.error, message: notOwner.message }, notOwner.status);
  if (!(await hasStepUp(who.sessionId))) return json(STEP_UP_REQUIRED, 403);
  const ctx = activityCtx(request);
  if (p.action === 'window') {
    // per site: one that cannot take it never turns the whole list into an error
    const results: SchedResult[] = await Promise.all(t.targets.map(async (x) => {
      try { return await applyWindow(who.email, x, p, ctx); } catch { return { site_id: x.l.id, ok: false, reason: 'error', message: 'Could not send it. Try again.' }; }
    }));
    return json({ results });
  }
  const r = await requestSchedule(who.email, t.targets[0], p, ctx);
  return r.ok ? json({ ok: true, pending: r.pending }) : json({ error: r.reason, message: r.message }, r.status ?? 409);
}
