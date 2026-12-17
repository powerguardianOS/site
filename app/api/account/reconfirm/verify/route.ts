export const runtime = 'edge';

import { ownerGuard, verifyReconfirmCode } from '@/app/lib/owner';

export async function POST(request: Request) {
  const who = await ownerGuard(request);
  if (who instanceof Response) return who;
  const body = await request.json().catch(() => null) as { code?: unknown } | null;
  const r = await verifyReconfirmCode(who.email, who.sessionId, body?.code);
  if (r === 'too_many') return Response.json({ error: 'too_many', message: 'Too many tries with this code. Ask for a new one.' }, { status: 429 });
  return r === 'ok' ? Response.json({ confirmed: true }) : Response.json({ error: 'invalid_code', message: 'That code is wrong or has expired.' }, { status: 401 });
}
