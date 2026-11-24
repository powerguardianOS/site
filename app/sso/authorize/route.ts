export const runtime = 'edge';

// CLOUD-SSO step 2 (see app/lib/sso.ts): GET shows "Sign in to <site>?" for a signed-in owner of that controller's
// site (or sends the browser to the login first); POST (the Continue button, same origin only) signs the statement and
// sends the browser back to the controller. No statement ever goes to a controller of another account.
import { getSessionInfo, type SessionInfo } from '@/app/lib/session';
import { sameOrigin } from '@/app/lib/page-html';
import { parseSSORequest, ssoSiteFor, ssoReturnFitsSite, ssoSilentOrigin, buildAssertion, signSSO, ssoHtml, esc } from '@/app/lib/sso';
import { getSiteStatus } from '@/app/lib/site-status';
import { intentCookieName, consumeConsoleIntent, clearConsoleIntent } from '@/app/lib/console-intent';

const NEXT_COOKIE = 'pg_sso_next';
const ssoIsLan = (origin: string) => !/-console\.powerguardian\.cloud$/.test(new URL(origin).hostname);
// "Returns to": an arrow back into a box
const RETURN_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"/><path d="M10 16l4-4-4-4"/><path d="M14 12H4"/></svg>';

function cookie(request: Request, name: string): string {
  const raw = request.headers.get('cookie') ?? '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}

const bad = () => ssoHtml(400, 'This sign-in link is not valid', '<p>Start again from the sign-in page of your controller.</p>');

async function signedIn(request: Request): Promise<(SessionInfo & { sid: string }) | null> {
  const sid = cookie(request, 'pg_session');
  const s = sid ? await getSessionInfo(sid) : null;
  return s ? { email: s.email.toLowerCase(), mfa: s.mfa, sid } : null;
}

// The controller's own sign-in page, with ?sso=… so it does not start the cloud sign-in by itself again (AUTO-SSO).
const backLink = (origin: string, why: 'failed' | 'cancel', text: string, id = '') =>
  `<a href="${esc(origin)}/?sso=${why}" class="quiet"${id ? ` id="${id}"` : ''}>${esc(text)}</a>`;

function noAccess(email: string, origin?: string) {
  return ssoHtml(403, 'No access to this controller',
    `<p>The PowerGuardian Cloud account <b>${esc(email)}</b> does not own the site of this controller, so it cannot sign in there.</p>` +
    `<p>Sign in on the controller with its own username and password, or sign in here with the account that owns the site.</p>` +
    `<div class="card"><a class="btn" href="/account">Go to my account</a></div>` +
    (origin ? `<p class="small alt">${backLink(origin, 'failed', 'Back to the sign-in page of the controller')}</p>` : ''));
}

async function sendBack(req: { ret: string }, token: string, extra: Record<string, string> = {}) {
  return new Response(null, {
    status: 303,
    headers: { Location: `${req.ret}?assertion=${encodeURIComponent(token)}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...extra },
  });
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const req = parseSSORequest(url.searchParams);
  if (!req) return bad();
  const who = await signedIn(request);
  const email = who?.email;
  if (!who || !email) {
    // Not signed in: remember this request for 15 minutes and sign in first; /api/auth/verify brings the browser back.
    const q = new URLSearchParams({ controller: req.controller, nonce: req.nonce, return: req.ret }).toString();
    return new Response(null, {
      status: 303,
      headers: {
        Location: '/login?next=sso',
        'Set-Cookie': `${NEXT_COOKIE}=${encodeURIComponent(q)}; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Lax`,
        'Cache-Control': 'no-store',
      },
    });
  }
  const site = await ssoSiteFor(email, req.controller, req.origin);
  if (!site) return noAccess(email, req.origin);
  if (!(await ssoReturnFitsSite(req.origin, site.id))) return bad();

  // AUTO-SSO: started by Open Console moments ago (a console intent for this site and this session): no Continue tap,
  // when the browser goes back to this site's own console host (or to a LAN address this site itself reported: the site
  // switcher on the LAN). The intent is burned at this first try, whatever the outcome; without it, or when anything does
  // not hold: the Continue page.
  //
  // Why the Continue page exists at all: a controller (any page, really) can send a signed-in browser here. Without a
  // tap, a controller the owner did not just open could collect a signed statement for itself (phishing through a
  // controller that starts the flow), or another site could push a sign-in the owner never asked for (login CSRF). The
  // tap is the owner saying "yes, I just started this, here". The intent says the same, only earlier and stronger: it
  // is minted only by our own Open buttons (portal, site switcher, reopen) on powerguardian.cloud, HMAC-signed, bound to
  // this browser session and to this one site, two minutes, single use, sent only on a same-site navigation (not
  // cross-site), and the statement can only go to that site's own console host or a LAN address the site reported. A
  // controller cannot make one, and an intent for site A never completes a sign-in to site B.
  //
  // SSO-UI: the session no longer has to have passed two-step sign-in for this. The tap never added sign-in strength
  // (whoever holds the session can tap Continue too), and the statement still says mfa only when the session passed
  // two-step: without it the controller asks its own authenticator code as before. So skipping the tap for a session
  // without two-step (password + mailed code) weakens nothing; it only stops asking a question the owner just answered.
  const intentName = await intentCookieName(site.id);
  const intent = cookie(request, intentName);
  let clear: Record<string, string> = {};
  if (intent) {
    clear = { 'Set-Cookie': await clearConsoleIntent(site.id) };
    const fetchSite = (request.headers.get('sec-fetch-site') ?? '').toLowerCase();
    const lan = ssoIsLan(req.origin) ? ((await getSiteStatus(site.id).catch(() => null))?.lan ?? []) : [];
    if (await consumeConsoleIntent(intent, site.id, who.sid) && fetchSite !== 'cross-site' && await ssoSilentOrigin(req.origin, site.id, lan)) {
      const token = await signSSO(buildAssertion(email, site, req, undefined, who.mfa));
      if (token) return sendBack(req, token, clear);
    }
  }

  // SSO-UI: the site by its name (never a host name), the account as plain text, and where the browser goes back to:
  // calm, but always visible (the anti-phishing part of this page): the site's console host, or the LAN address.
  const name = site.site_name || 'your site';
  const whose = /s$/i.test(name) ? `${name}'` : `${name}'s`;
  const host = new URL(req.origin).host;
  const page = ssoHtml(200, `Sign in to ${name}`,
    `<p id="sso-account">${esc(email)}</p>` +
    `<div class="card">` +
    `<div class="dest">${RETURN_ICON}<div><div class="dest-t" id="sso-dest">Returns to ${esc(whose)} ${ssoIsLan(req.origin) ? 'controller' : 'console'}</div>` +
    `<div class="dest-h" id="sso-host">${esc(host)}</div></div></div>` +
    `<form method="post" action="/sso/authorize">` +
    `<input type="hidden" name="controller" value="${esc(req.controller)}"><input type="hidden" name="nonce" value="${esc(req.nonce)}"><input type="hidden" name="return" value="${esc(req.ret)}">` +
    `<button type="submit" id="sso-continue">Continue</button></form>` +
    `<a class="btn secondary" id="sso-cancel" href="/account">Cancel</a>` +
    `</div>` +
    `<p class="small alt">Only continue if you just chose to sign in with PowerGuardian Cloud on ${esc(name)}.</p>` +
    `<p class="small">${backLink(req.origin, 'cancel', 'Sign in on the controller instead', 'sso-local')}</p>`,
    req.origin);
  if (clear['Set-Cookie']) page.headers.append('Set-Cookie', clear['Set-Cookie']);
  return page;
}

export async function POST(request: Request) {
  // Same-origin form only: another site cannot make a signed-in browser hand out a statement.
  if (!sameOrigin(request)) {
    return ssoHtml(403, 'This sign-in was not started here', '<p>Start again from the sign-in page of your controller.</p>');
  }
  const form = await request.formData().catch(() => null);
  if (!form) return bad();
  const p = new URLSearchParams();
  for (const k of ['controller', 'nonce', 'return']) p.set(k, String(form.get(k) ?? ''));
  const req = parseSSORequest(p);
  if (!req) return bad();
  const who = await signedIn(request);
  const email = who?.email;
  if (!who || !email) return ssoHtml(401, 'Sign in first', '<p>Your PowerGuardian Cloud session ended. Start again from your controller.</p>');
  const site = await ssoSiteFor(email, req.controller, req.origin);
  if (!site) return noAccess(email, req.origin);
  if (!(await ssoReturnFitsSite(req.origin, site.id))) return bad();
  const token = await signSSO(buildAssertion(email, site, req, undefined, who.mfa));
  if (!token) return ssoHtml(503, 'Sign-in is not available right now', '<p>Sign in on the controller with its own username and password.</p>');
  return sendBack(req, token);
}
