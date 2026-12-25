export const runtime = 'edge';

// AUTO-SSO: a controller's site switcher sends the browser here with a switch ticket (app/lib/console-switch.ts).
// The browser's own PG Cloud session must be the account the ticket was made for; without a session it signs in first
// and comes back (pg_open_next, read by /api/auth/verify). Then the ticket is burned, the site's console link is minted
// like the portal's Open Console, the console intent is set and the browser lands on the site's console, where the
// controller signs in by itself.
// RELOGIN-KEEP: the page the switcher asked for (#/s/<site>/<page>) is kept over that sign-in (pg_open_page, read once
// from the fragment by a tiny page here) and given back to the console as its fragment, so the browser lands on the
// same page of that site, not on its Overview or the account.
import { getSessionInfo } from '@/app/lib/session';
import { getLicensesByEmail } from '@/app/lib/license-db';
import { mintConsoleURL } from '@/app/lib/relay-mint';
import { mintConsoleIntent } from '@/app/lib/console-intent';
import { peekSwitchTicket, burnSwitchTicket, TICKET_RE, SWITCH_TTL_S, OPEN_PAGE_COOKIE, SWITCH_PAGE_RE, safeSwitchPage } from '@/app/lib/console-switch';
import { ssoHtml, esc, privateIPv4 } from '@/app/lib/sso';
import { page, CSP } from '@/app/lib/page-html';
import { logConsoleAccess } from '@/app/lib/shares';
import { siteName } from '@/app/lib/account-view';
import { activityCtx } from '@/app/lib/client-info';

function cookie(request: Request, name: string): string {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}

const expired = () => ssoHtml(410, 'This link has expired',
  '<p>Open the site again from the site switcher of your controller, or from your account.</p>' +
  '<div class="card"><a class="btn" href="/account">Go to my account</a></div>');

// RELOGIN-KEEP: without a session the fragment is read once in the browser (only the allow-listed shape; the server checks
// it again) and comes back as ?p= (empty when there is none), which then goes on to the sign-in.
const KEEP_PAGE = `var h=location.hash,t=new URLSearchParams(location.search).get('t')||'';` +
  `location.replace('/console/open?t='+encodeURIComponent(t)+'&p='+(${SWITCH_PAGE_RE.toString()}.test(h.slice(1))?encodeURIComponent(h.slice(1)):''))`;
let keepHash = '';
async function keepPageHash(): Promise<string> {
  if (!keepHash) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(KEEP_PAGE));
    keepHash = 'sha256-' + btoa(String.fromCharCode(...new Uint8Array(d)));
  }
  return keepHash;
}
const openCookie = (t: string) => `pg_open_next=${t}; Path=/; Max-Age=${SWITCH_TTL_S}; HttpOnly; Secure; SameSite=Lax`;
const pageCookie = (p: string) => p
  ? `${OPEN_PAGE_COOKIE}=${encodeURIComponent(p)}; Path=/; Max-Age=${SWITCH_TTL_S}; HttpOnly; Secure; SameSite=Lax`
  : `${OPEN_PAGE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export async function GET(request: Request) {
  const q = new URL(request.url).searchParams;
  const t = q.get('t') ?? '';
  const ticket = TICKET_RE.test(t) ? await peekSwitchTicket(t) : null;
  if (!ticket) return expired();
  const want = safeSwitchPage(q.get('p'));

  const sid = cookie(request, 'pg_session');
  const who = sid ? await getSessionInfo(sid).catch(() => null) : null;
  if (!who) {
    if (!q.has('p')) {
      const r = page(200, 'Sign in to PowerGuardian',
        '<p>Sign in to PowerGuardian Cloud to open this site.</p><div class="card"><a class="btn" href="/login?next=console" id="open-signin">Sign in</a></div>' +
        `<script>${KEEP_PAGE}</script>`,
        { 'Content-Security-Policy': CSP.replace("default-src 'none';", `default-src 'none'; script-src '${await keepPageHash()}';`) });
      r.headers.append('Set-Cookie', openCookie(t));
      r.headers.append('Set-Cookie', pageCookie('')); // a page from an earlier, abandoned switch never rides on this ticket
      return r;
    }
    const h = new Headers({ Location: '/login?next=console', 'Cache-Control': 'no-store' });
    h.append('Set-Cookie', openCookie(t));
    h.append('Set-Cookie', pageCookie(want));
    return new Response(null, { status: 303, headers: h });
  }
  const frag = want ? '#' + want : '';
  const email = who.email.toLowerCase();
  if (email !== ticket.email) {
    return ssoHtml(403, 'This link is for another account',
      `<p>You are signed in to PowerGuardian Cloud as <b>${esc(email)}</b>. This site was opened for another account.</p>` +
      '<div class="card"><a class="btn" href="/account">Go to my account</a></div>');
  }
  // still this account's site (it may have moved since the ticket was made)
  const site = (await getLicensesByEmail(email)).find((l) => l.id === ticket.site_id && l.plan !== 'addon_connector');
  if (!site) {
    return ssoHtml(403, 'No access to this site', '<p>This site is no longer on your account.</p><div class="card"><a class="btn" href="/account">Go to my account</a></div>');
  }
  await burnSwitchTicket(t);
  if (ticket.lan) {
    if (!privateIPv4(ticket.lan)) return expired();
    // the site switcher on the LAN: to the address the site reported, which then signs in by itself (?sso=auto)
    const intent = await mintConsoleIntent(site.id, sid).catch(() => null);
    await logConsoleAccess(email, site.id, 'switcher', email, { site: siteName(site, null), ...activityCtx(request) }); // SESSIONS-1
    const h = new Headers({ Location: `https://${ticket.lan}/?sso=auto${frag}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    if (intent) h.append('Set-Cookie', intent);
    h.append('Set-Cookie', 'pg_open_next=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
    h.append('Set-Cookie', pageCookie(''));
    return new Response(null, { status: 303, headers: h });
  }
  const m = await mintConsoleURL(site.id, email, who.h);
  if ('error' in m) {
    return ssoHtml(502, 'The site could not be opened', '<p>PowerGuardian Cloud could not reach it right now. Try again from your controller.</p>');
  }
  const intent = await mintConsoleIntent(site.id, sid).catch(() => null);
  await logConsoleAccess(email, site.id, 'switcher', email, { site: siteName(site, null), ...activityCtx(request) }); // SESSIONS-1
  const headers = new Headers({ Location: m.url + frag, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (intent) headers.append('Set-Cookie', intent);
  headers.append('Set-Cookie', 'pg_open_next=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
  headers.append('Set-Cookie', pageCookie(''));
  return new Response(null, { status: 303, headers });
}
