export const runtime = 'edge';

import { NextRequest, NextResponse } from 'next/server';
import { deleteSession, getSession } from '@/app/lib/session';
import { logAudit } from '@/app/lib/audit';
import { activityCtx } from '@/app/lib/client-info';
import { sameOrigin } from '@/app/lib/page-html';

async function signOut(request: NextRequest) {
  const sessionId = request.cookies.get('pg_session')?.value;
  if (sessionId) {
    const email = await getSession(sessionId).catch(() => null);
    await deleteSession(sessionId); // SESSIONS-1: a tombstone, so the cookie is dead at once (also within the fresh grace)
    if (email) await logAudit({ actor: email.toLowerCase(), role: 'owner', action: 'auth.signout', email: email.toLowerCase(), ...activityCtx(request) });
  }

  const response = NextResponse.redirect(new URL('/', request.url), 303);
  response.cookies.set('pg_session', '', {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    maxAge: 0,
    path: '/',
  });
  return response;
}

// The account page's Sign out button: a form POST from this site only (never a prefetch, never a link elsewhere).
// SEC-15: POST only. A GET sign-out let any other site (an <img>, a link) sign the user out.
export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  return signOut(request);
}
