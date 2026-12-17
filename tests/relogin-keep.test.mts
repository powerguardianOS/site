// RELOGIN-KEEP: the site switcher opens another site through PG Cloud with the page as a fragment
// (/console/open?t=…#/s/<site>/<page>). When PG Cloud asks to sign in on the way (no or an expired session), the browser
// still lands on that same page of that site afterwards — by mail link, mail code, password or passkey — not on the
// Overview or the account. The page is kept over the sign-in under a strict allow-list; anything else is no page.
// Run: npx tsx tests/relogin-keep.test.mts
import { kv, seed, put, lic, check, done } from './harness.mts';
import { createAccount } from '../app/lib/accounts.ts'; // a sign-in only ever ends in a session for an existing account
import { createSession } from '../app/lib/session.ts';
import { createMagicToken } from '../app/lib/magic-link.ts';
import { NextRequest } from 'next/server';

process.env.RELAY_MINT_SECRET = 'mint-secret';
const mints: string[] = [];
const kvFetch = (globalThis as any).fetch;
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  if (String(url).startsWith('https://relay.powerguardian.cloud/mint/')) { mints.push(String(url).split('/').pop()!); return Response.json({ token: 'sub.tok', jti: 'j', expires_at: 1 }); }
  return kvFetch(url, init);
};
const { GET: openGET } = await import('../app/console/open/route.ts');
const { POST: verify } = await import('../app/api/auth/verify/route.ts');
const { siteLabel } = await import('../app/lib/relay-mint.ts');
const { createSwitchTicket, safeSwitchPage, openTarget } = await import('../app/lib/console-switch.ts');
const { signInTarget, clearSignInNext } = await import('../app/lib/signin-step.ts');
const { NextResponse } = await import('next/server');

const SITE = 'https://powerguardian.cloud';
seed(
  lic('lic-hp', 'acme@test', { plan: 'pro', site_name: 'HP' }),
  lic('lic-mal', 'mallory@test', { plan: 'pro', site_name: 'Mal' }),
);
put('sitestatus:lic-hp', { site_name: 'HP', devices: [], received_at: Date.now() - 30_000, lan: ['192.168.10.235'] });
const acme = await createSession('acme@test', { mfa: true });
const mallory = await createSession('mallory@test', { mfa: true });
const hpConsole = `https://${await siteLabel('lic-hp')}-console.powerguardian.cloud/console/sub.tok`;
const open = (url: string, session?: string) => openGET(new Request(url, { headers: session ? { cookie: 'pg_session=' + session } : {} }));
const cookies = (r: Response) => r.headers.getSetCookie?.() ?? [(r.headers.get('set-cookie') ?? '')];
const cookieVal = (r: Response, name: string) => { const c = cookies(r).find((x) => x.startsWith(name + '=')); return c === undefined ? null : c.slice(name.length + 1).split(';')[0]; };
const target = (cookie: string) => signInTarget(new NextRequest(SITE + '/api/auth/verify', { headers: { cookie } }));

// Runs the hop page's own script against a fake browser location and returns where it goes.
// The hash is given as is (not through a URL parser, which would already drop tabs and newlines).
async function runHop(html: string, href: string): Promise<string> {
  const src = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
  const i = href.indexOf('#'), u = new URL(i < 0 ? href : href.slice(0, i));
  let went = '';
  new Function('location', 'URLSearchParams', src)({ hash: i < 0 ? '' : href.slice(i), search: u.search, replace: (to: string) => { went = to; } }, URLSearchParams);
  return went;
}

console.log('gelukspad: switch to HP\'s Settings → Network, the PG Cloud session expired on the way');
let t = await createSwitchTicket('lic-hp', 'acme@test');
const PAGE = '/s/hp/settings/network';
let r = await open(`${SITE}/console/open?t=${t}`);
const html = await r.clone().text();
check('no session: a small page (200) that reads the fragment, nothing minted, the ticket remembered', r.status === 200 && mints.length === 0 && cookieVal(r, 'pg_open_next') === t, String(r.status));
const csp = r.headers.get('content-security-policy') ?? '';
const src = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
const h = 'sha256-' + Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src))).toString('base64');
check('…its script is allowed only by its own hash (no inline script otherwise, no connect, no frames)', csp.includes(`script-src '${h}'`) && !csp.includes('unsafe-inline\'; script') && csp.includes("default-src 'none'") && csp.includes("frame-ancestors 'none'"), csp);
check('…and works without script too (a Sign in link, the ticket already remembered)', html.includes('href="/login?next=console"'));
check('…and drops a page left from an earlier, abandoned switch (no-script sign-in never lands on another site\'s page)', cookieVal(r, 'pg_open_page') === '');
let went = await runHop(html, `${SITE}/console/open?t=${t}#${PAGE}`);
check('the script hands the page over as ?p= (same path, no other host)', went === `/console/open?t=${t}&p=${encodeURIComponent(PAGE)}`, went);
r = await open(SITE + went);
check('→ sign in first (303 /login?next=console), ticket and page kept in short HttpOnly cookies', r.status === 303 && r.headers.get('location') === '/login?next=console'
  && cookieVal(r, 'pg_open_next') === t && decodeURIComponent(cookieVal(r, 'pg_open_page') ?? '') === PAGE
  && cookies(r).every((c) => /HttpOnly; Secure; SameSite=Lax/.test(c)) && /Max-Age=600/.test(cookies(r).find((c) => c.startsWith('pg_open_page='))!), JSON.stringify(cookies(r)));
const jar = `pg_open_next=${t}; pg_open_page=${cookieVal(r, 'pg_open_page')}`;
await createAccount('acme@test');
const vr = await verify(new NextRequest(SITE + '/api/auth/verify', {
  method: 'POST', body: new URLSearchParams({ token: await createMagicToken('acme@test') }).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE, cookie: jar },
}));
const step = (vr.headers.get('set-cookie') ?? '').match(/pg_signin=([0-9a-f]+)/)?.[1] ?? '';
const next = step && kv.has('signin:step:' + step) ? JSON.parse(kv.get('signin:step:' + step)!).next as string : (vr.headers.get('location') ?? '').replace(SITE, '');
check('after the mail link (and two-step) the sign-in continues to the ticket WITH the page', next === `/console/open?t=${t}&p=${encodeURIComponent(PAGE)}`, next);
check('…both remembered cookies are cleared', /pg_open_next=;/.test(vr.headers.get('set-cookie') ?? '') && /pg_open_page=;/.test(vr.headers.get('set-cookie') ?? ''));
check('passkey, password and code use the same target (signInTarget)', target(jar) === next);
r = await open(SITE + next, acme);
check('signed in: lands on HP\'s console ON that page (fragment), not its Overview', r.status === 303 && r.headers.get('location') === `${hpConsole}#${PAGE}` && mints.at(-1) === 'lic-hp', r.headers.get('location') ?? '');
check('…the page cookie is cleared there too', cookieVal(r, 'pg_open_page') === '');

console.log('\nthe other page shapes the switcher makes');
for (const p of ['/s/hp/dashboard', '/s/hp/devices', '/s/hp/managed-devices', '/s/hp/settings', '/s/hp/logbook', '/s/hp/logbook?tab=power', '/s/beurs-van-berlage/connectors', '/s/default/alerts']) {
  t = await createSwitchTicket('lic-hp', 'acme@test');
  went = await runHop(html, `${SITE}/console/open?t=${t}#${p}`);
  r = await open(SITE + went, acme);
  check(`${p} → kept`, safeSwitchPage(p) === p && r.headers.get('location') === `${hpConsole}#${p}`, r.headers.get('location') ?? '');
}
t = await createSwitchTicket('lic-hp', 'acme@test', Date.now(), '192.168.10.235');
r = await open(`${SITE}/console/open?t=${t}&p=${encodeURIComponent('/s/hp/devices')}`, acme);
check('on the LAN: the page rides along to the LAN address too', r.headers.get('location') === 'https://192.168.10.235/?sso=auto#/s/hp/devices', r.headers.get('location') ?? '');
t = await createSwitchTicket('lic-hp', 'acme@test');
went = await runHop(html, `${SITE}/console/open?t=${t}`);
check('no fragment at all → ?p= empty → sign in, no page cookie, then the console as before', went === `/console/open?t=${t}&p=`
  && cookieVal(await open(SITE + went), 'pg_open_page') === '' && target(`pg_open_next=${t}`) === `/console/open?t=${t}`, went);

console.log('\nthe site must be on the signed-in account');
t = await createSwitchTicket('lic-hp', 'acme@test');
r = await open(`${SITE}/console/open?t=${t}&p=${encodeURIComponent(PAGE)}`, mallory);
check('another account\'s session with a page → refused, no redirect anywhere', r.status === 403 && !r.headers.get('location'));
put('license:lic-hp', { ...lic('lic-hp', 'someone-else@test', { plan: 'pro' }) });
r = await open(`${SITE}/console/open?t=${t}&p=${encodeURIComponent(PAGE)}`, acme);
check('the site moved off the account → refused, no redirect', r.status === 403 && !r.headers.get('location'));
put('license:lic-hp', lic('lic-hp', 'acme@test', { plan: 'pro', site_name: 'HP' }));
check('a page without a ticket → the account', target(`pg_open_page=${encodeURIComponent(PAGE)}`) === '/account');

console.log('\nkwaadaardige waarden: never a redirect elsewhere; no page (Overview) or the account');
const BAD = [
  '', '/', '//evil.com', '//evil.com/s/hp/dashboard', '/\\evil.com', '\\\\evil.com', '\\/evil.com', 'https://evil.com', 'http:/s/hp/dashboard',
  'javascript:alert(1)', 'data:text/html,x', '/s/hp/../../evil', '/s/../dashboard', '/s/hp/%2F%2Fevil.com', '%2Fs%2Fhp%2Fdashboard', '%2F%2Fevil.com',
  '/s/hp/%2e%2e/x', '/s/hp/dashboard#x', '/s/hp/dashboard?x=1', '/s/hp/logbook?tab=power&next=//evil.com', '/s/hp/logbook?tab=', '/s/hp/logbook?tab=power#',
  '/s/HP/dashboard', '/S/hp/dashboard', '/s//dashboard', '/s/hp/', '/s/hp', '/s/hp/dashboard/', '/s/hp/settings/', '/s/hp/settings/network/x',
  '/s/hp/dash board', '/s/hp/dashboard\n', '/s/hp/dash\r\nSet-Cookie: x=1', '/s/hp/dashboard\x00', ' /s/hp/dashboard', '/s/hp/аdmin',
  '/s/hp/@evil.com', '/s/hp/evil.com', '/s/hp:443/dashboard', '/s/' + 'a'.repeat(41) + '/dashboard', '/s/hp/' + 'a'.repeat(41), '/account', '/console/open?t=' + 'a'.repeat(48),
  '/s/hp/devices\t', '/s/hp/devices%00', '/s/hp/dashboard\\', '/s/hp/settings\\network', '/s/hp/devices"><script>alert(1)</script>',
];
for (const bad of BAD) {
  const t3 = await createSwitchTicket('lic-hp', 'acme@test');
  const label = JSON.stringify(bad);
  const okFilter = safeSwitchPage(bad) === '';
  const hop = await runHop(html, `${SITE}/console/open?t=${t3}#${bad}`);
  const okHop = hop === `/console/open?t=${t3}&p=`;
  const r1 = await open(`${SITE}/console/open?t=${t3}&p=${encodeURIComponent(bad)}`);
  const okStore = r1.headers.get('location') === '/login?next=console' && cookieVal(r1, 'pg_open_page') === '';
  const okTarget = target(`pg_open_next=${t3}; pg_open_page=${encodeURIComponent(bad)}`) === `/console/open?t=${t3}`
    // as a raw cookie too (a cookie cannot hold ; CR LF NUL; a %-value is simply the encoded form, decoded and checked)
    && (/[;%\r\n\x00]|[^\x20-\x7e]/.test(bad) || target(`pg_open_next=${t3}; pg_open_page=${bad}`) === `/console/open?t=${t3}`)
    && openTarget(t3, bad) === `/console/open?t=${t3}`;
  const r2 = await open(`${SITE}/console/open?t=${t3}&p=${encodeURIComponent(bad)}`, acme);
  const okLand = r2.headers.get('location') === hpConsole;
  check(`page ${label} → no page (filter ${okFilter}, hop ${okHop}, stored ${okStore}, target ${okTarget}, lands on Overview ${okLand})`, okFilter && okHop && okStore && okTarget && okLand, r2.headers.get('location') ?? '');
}
for (const badNext of ['', 'x', '//evil.com', 'https://evil.com', 'a'.repeat(47), 'g'.repeat(48), 'a'.repeat(49), 'A'.repeat(48), encodeURIComponent('/\\evil.com'), 'a'.repeat(48) + '&p=/s/hp/x']) {
  const to = target(`pg_open_next=${encodeURIComponent(badNext)}; pg_open_page=${encodeURIComponent(PAGE)}`);
  check(`ticket ${JSON.stringify(badNext)} → the account (dashboard)`, to === '/account' && openTarget(badNext, PAGE) === '', to);
}
for (const badReopen of ['site=xyz&path=/', 'https://evil.com', '//evil.com', 'site=' + 'g'.repeat(16) + '&path=/']) {
  const to = target(`pg_reopen_next=${encodeURIComponent(badReopen)}`);
  check(`reopen ${JSON.stringify(badReopen)} → the account (dashboard)`, to === '/account', to);
}
const res = NextResponse.redirect(SITE + '/account', 303);
clearSignInNext(new NextRequest(SITE + '/x', { headers: { cookie: `pg_open_next=${'a'.repeat(48)}; pg_open_page=x` } }), res);
check('clearSignInNext clears the page cookie with the ticket', /pg_open_page=;/.test(res.headers.get('set-cookie') ?? '') && /pg_open_next=;/.test(res.headers.get('set-cookie') ?? ''));

done();
