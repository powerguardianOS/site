export const runtime = 'edge';

import { ownerGuard, verifyMailedCode } from '@/app/lib/owner';
import { clientIp } from '@/app/lib/ratelimit';

export async function POST(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const body = await request.json().catch(() => null) as { code?: unknown } | null;
  // The same check as the step-up's mailed code (app/lib/owner.ts): per IP, the account's code limit, 5 tries per code.
  const r = await verifyMailedCode(who.email, who.sessionId, body?.code, clientIp(request));
  return r.ok ? Response.json({ confirmed: true }) : Response.json({ error: r.error, message: r.message }, { status: r.status });
}
