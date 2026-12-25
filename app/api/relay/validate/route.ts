export const runtime = 'edge';

import { NextRequest, NextResponse } from 'next/server';
import { getLicenseByToken, getLicensesByEmail } from '@/app/lib/license-db';
import { rootRunning } from '@/app/lib/founder';
import { sessionAlive } from '@/app/lib/session';
import { consolePlan } from '@/app/lib/relay-mint';

// Called by the relay worker (server-to-server) on every controller /connect
// and periodically while a tunnel is open. Authenticated with the shared
// RELAY_MINT_SECRET. Only the licence's CURRENT token is accepted: a rotated
// token must stop opening tunnels.

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// CONSOLE-TTL: a console that is in use asks to go on. Yes only while the cloud session it was opened from is signed in
// and the site is still on that account with the remote console: the same rule as /console/reopen. "console": true marks
// the answer, so the relay never takes the answer to another question for a no.
async function consoleStands(body: { session?: unknown; actor?: unknown; license_id?: unknown }) {
  const { session, actor, license_id } = body;
  if (typeof session !== 'string' || typeof actor !== 'string' || !actor || typeof license_id !== 'string') {
    return NextResponse.json({ console: true, valid: false });
  }
  try {
    const valid = await sessionAlive(session, actor)
      && (await getLicensesByEmail(actor)).some((l) => l.id === license_id && l.plan !== 'addon_connector' && consolePlan(l.plan));
    return NextResponse.json({ console: true, valid });
  } catch {
    return NextResponse.json({ error: 'unavailable' }, { status: 503 });
  }
}

export async function POST(req: NextRequest) {
  const secret = process.env.RELAY_MINT_SECRET;
  if (!secret) return NextResponse.json({ error: 'relay not configured' }, { status: 503 });
  if (!safeEqual(req.headers.get('X-Mint-Secret') ?? '', secret)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  if (body?.session !== undefined) return consoleStands(body);
  const token = body?.token;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
    return NextResponse.json({ valid: false });
  }

  let license;
  try { license = await getLicenseByToken(token); } catch {
    return NextResponse.json({ error: 'unavailable' }, { status: 503 });
  }
  if (!license || license.status !== 'active') return NextResponse.json({ valid: false });
  if ((license.token ?? '').toLowerCase() !== token.toLowerCase()) return NextResponse.json({ valid: false });
  if (license.expires_at && new Date(license.expires_at) < new Date()) return NextResponse.json({ valid: false });
  try { if (!(await rootRunning(license))) return NextResponse.json({ valid: false }); } catch {
    return NextResponse.json({ error: 'unavailable' }, { status: 503 });
  }

  return NextResponse.json({ valid: true, license_id: license.id });
}
