export const runtime = 'edge';

// STAGE-1 N4: Roy's pause / resume of the staged stable rollout (admin screen /admin/rollout).
//   POST {action: 'pause' | 'resume', version}   admin session + JSON + same origin (adminGuard), a passed step-up (taken
//   by this call, as for an update), the version on screen must still be the one being rolled out, and an audit line.
// Pause is never automatic to undo: only this route resumes (the automatic stop stays until someone presses Resume).
import { adminFromRequest, adminGuard } from '@/app/lib/admin';
import { logAudit } from '@/app/lib/audit';
import { ownerGuard } from '@/app/lib/owner';
import { rateLimited } from '@/app/lib/ratelimit';
import { STEP_UP_REQUIRED, takeStepUp } from '@/app/lib/step-up';
import { pause, resume, rolloutView } from '@/app/lib/rollout';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request) {
  const denied = await adminGuard(request);
  if (denied) return denied;
  const admin = (await adminFromRequest(request))!;
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const body = (await request.json().catch(() => null)) as { action?: unknown; version?: unknown } | null;
  const action = body?.action;
  if ((action !== 'pause' && action !== 'resume') || typeof body?.version !== 'string') return json({ error: 'invalid' }, 400);
  if (await rateLimited(`rollout:admin:${admin}`, 20, 3600)) return json({ error: 'too_many' }, 429);
  const view = await rolloutView();
  if (!view.version || view.version !== body.version) return json({ error: 'stale', message: 'The rollout changed. Reload the page.' }, 409);
  const held = view.hold?.version === view.version && view.hold.held; // a hold of an older release is not this one's
  if (action === 'pause' && held) return json({ error: 'already_paused', message: 'It is paused already.' }, 409);
  if (action === 'resume' && !held) return json({ error: 'not_paused', message: 'It is not paused.' }, 409);
  if (!(await takeStepUp(who.sessionId))) return json(STEP_UP_REQUIRED, 403);
  const hold = action === 'pause'
    ? await pause(view.version, 'admin', 'paused by PowerGuardian')
    : await resume(view.tally.failed + view.tally.notBack);
  await logAudit({ actor: admin, role: 'admin', action: `rollout.${action}`, detail: view.version });
  return json({ ok: true, held: !!hold?.held, file: !!hold?.file });
}
