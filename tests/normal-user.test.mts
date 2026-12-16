// "10 ways a normal user breaks your app", the ones checked here:
//   #5 the sign-in mail (magic link) is built right: sender, subject, a text AND an html part, the one link in both;
//   #9 Apple "Hide My Email" addresses (…@privaterelay.appleid.com) work for sign-up, the magic link, the password
//      form, a share invitation and the tester list;
//   #3 names with an apostrophe (O'Brien, 's-Hertogenbosch) come out once escaped: never &amp;#39;, never as markup.
// Brevo is faked by the harness (nothing is sent). Run: npx tsx tests/normal-user.test.mts
import { kv, mails, seed, lic, check, done, put } from './harness.mts';
import { NextRequest } from 'next/server';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { POST as register } from '../app/api/auth/register/route.ts';
import { POST as magic } from '../app/api/auth/magic/route.ts';
import * as verify from '../app/api/auth/verify/route.ts';
import { PATCH as renamePatch } from '../app/api/account/sites/[id]/route.ts';
import { getSession, createSession } from '../app/lib/session.ts';
import { EMAIL_RE } from '../app/lib/signin.ts';
import { inviteShare, acceptShare, siteAccess } from '../app/lib/shares.ts';
import { parseTester } from '../app/lib/testers.ts';
import { renderEmailHtml } from '../app/lib/email-template.ts';
import { esc } from '../app/lib/page-html.ts';
import { accountView } from '../app/lib/account-view.ts';
import * as SitesModule from '../app/account/components/SitesSection.tsx';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime.js';

const SITE = 'https://powerguardian.cloud';
const verifyGet = verify.GET as (r: NextRequest) => Promise<Response>;
const verifyPost = (verify as any).POST as (r: NextRequest) => Promise<Response>;
// The whole request to Brevo, not only what the harness keeps.
const brevo: any[] = [];
const base = globalThis.fetch;
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  if (String(url).includes('api.brevo.com')) brevo.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
  return base(url, init);
};
let ip = 0;
const ask = (route: typeof register, email: string, extra: Record<string, unknown> = {}) => route(new Request(SITE + '/api/auth/x', {
  method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': `10.1.0.${++ip}` }, body: JSON.stringify({ email, ...extra }),
}));
const linkIn = (text: string) => text.match(/https?:\/\/\S+\/api\/auth\/verify\?token=[0-9a-f]+/)?.[0] ?? '';
async function signInWith(link: string): Promise<string | null> {
  const token = new URL(link).searchParams.get('token')!;
  const r = await verifyPost(new NextRequest(SITE + '/api/auth/verify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE }, body: new URLSearchParams({ token }).toString() }));
  const c = (r.headers.get('set-cookie') ?? '').match(/pg_session=([^;]*)/)?.[1];
  return c ? getSession(decodeURIComponent(c)) : null;
}

// --------------------------------------------------------------------------------------------- #5 the sign-in mail
console.log('#5 the sign-in mail');
let r = await ask(magic, 'roy@gmail.com');
const sent = brevo.at(-1);
const b = sent.body;
check('magic link request → 200, one mail', r.status === 200 && brevo.length === 1);
check('From: "PowerGuardian" <noreply@powerguardian.cloud> (the domain with SPF/DKIM/DMARC)', b.sender?.name === 'PowerGuardian' && b.sender?.email === 'noreply@powerguardian.cloud');
check('To: only the address asked for; a clear subject', b.to.length === 1 && b.to[0].email === 'roy@gmail.com' && b.subject === 'Sign in to PowerGuardian');
check('the API key goes in the api-key header, JSON body', 'api-key' in sent.headers && sent.headers['Content-Type'] === 'application/json');
check('both parts: a plain text part and an HTML part', typeof b.textContent === 'string' && b.textContent.length > 20 && /^<!DOCTYPE html>/i.test(b.htmlContent));
const link = linkIn(b.textContent);
check('the text part has the link once, on the apex host over https', !!link && link.startsWith(SITE + '/api/auth/verify?token=') && b.textContent.split(link).length === 2);
check('the token is 32 hex (128 random bits; single use, 15 minutes)', /token=[0-9a-f]{32}$/.test(link));
check('the HTML part has the same link as its button (href) and nowhere a different one',
  b.htmlContent.includes(`href="${link}"`) && [...b.htmlContent.matchAll(/token=([0-9a-f]+)/g)].every((m: RegExpMatchArray) => link.endsWith(m[1])));
check('the HTML part has a lang, a charset and a viewport (mobile clients)', /<html[^>]*lang="en"/i.test(b.htmlContent) && /charset="?utf-8/i.test(b.htmlContent) && /name="viewport"/i.test(b.htmlContent));
check('says how long the link works and what to do if you did not ask', /Expires in \d+ minutes/.test(b.textContent) && /Didn't ask\? Ignore this email\./.test(b.textContent));
check('no tracking pixel and no third-party link in the HTML', !/<img[^>]+(?:width="1"|height="1")/i.test(b.htmlContent)
  && [...b.htmlContent.matchAll(/(?:href|src)="(https?:\/\/[^"/]+)/g)].every((m: RegExpMatchArray) => m[1] === SITE));
check('the link signs in to this account', (await signInWith(link)) === 'roy@gmail.com');
r = await ask(magic, 'roy@gmail.com', { app: true });
const withCode = brevo.at(-1).body;
const code = withCode.subject.match(/(\d{6})$/)?.[1] ?? '';
check('from the app: the code in the subject, the text and the HTML box, and still the link', !!code && withCode.textContent.includes(code)
  && withCode.htmlContent.includes(`${code.slice(0, 3)} ${code.slice(3)}`) && !!linkIn(withCode.textContent));

// ----------------------------------------------------------------------------------- #9 Apple Hide My Email
console.log('\n#9 Apple "Hide My Email" (privaterelay.appleid.com)');
const RELAY = 'x7k2m9pq4z@privaterelay.appleid.com';
check('the address passes the sign-in check (also as Apple shows it, in capitals)', EMAIL_RE.test(RELAY) && EMAIL_RE.test(RELAY.toUpperCase()));
r = await ask(register, ' X7K2M9PQ4Z@PrivateRelay.AppleID.com ');
check('sign up → 200, the welcome mail goes to the relay address in lower case', r.status === 200 && mails.at(-1)!.to === RELAY && mails.at(-1)!.subject === 'Welcome to PowerGuardian');
check('…an account under that address', kv.has('account:' + RELAY));
check('…its link signs in as the relay address', (await signInWith(linkIn(mails.at(-1)!.text))) === RELAY);
r = await ask(magic, RELAY);
check('magic link later → 200, to the relay address, signs in', r.status === 200 && mails.at(-1)!.to === RELAY && (await signInWith(linkIn(mails.at(-1)!.text))) === RELAY);
const pageHtml = await (await verifyGet(new NextRequest(linkIn((await ask(magic, RELAY), mails.at(-1)!.text))))).text();
check('the confirm page shows the masked relay address', pageHtml.includes('x***@privaterelay.appleid.com'));
seed(lic('ownersite', 'owner@x.test', { plan: 'pro' }));
const inv = await inviteShare('owner@x.test', 'ownersite', RELAY.toUpperCase(), 'viewer');
check('an invitation to a relay address is accepted (stored lower case)', inv.ok && inv.value.share.email === RELAY);
const acc = inv.ok ? await acceptShare(RELAY, 'ownersite', inv.value.token) : null;
check('…the relay address accepts it and then sees that one site as viewer', !!acc?.ok && (await siteAccess(RELAY, 'ownersite'))?.role === 'viewer');
const t = parseTester({ email: RELAY, name: 'Ann', country: 'NL', ups: 'APC', protects: ['nas'], ups_count: 1, heard: '', consent: true, website: '' });
check('the tester list takes a relay address', t.ok && t.value.email === RELAY);
check('an apostrophe in the local part (o\'brien@…) also signs up', (await ask(register, "o'brien@example.ie")).status === 200 && mails.at(-1)!.to === "o'brien@example.ie"
  && (await signInWith(linkIn(mails.at(-1)!.text))) === "o'brien@example.ie");

// ------------------------------------------------------------------------------------------- #3 apostrophes
console.log('\n#3 apostrophes in names');
const NAME = "O'Brien's NAS – 's-Hertogenbosch";
seed(lic('aposite', 'ann@x.test', { plan: 'pro', claimed_by: 'c'.repeat(32) }));
const session = await createSession('ann@x.test');
const rename = (name: string) => renamePatch(new Request(SITE + '/api/account/sites/aposite', {
  method: 'PATCH', body: JSON.stringify({ name }), headers: { 'content-type': 'application/json', origin: SITE, cookie: 'pg_session=' + session },
}), { params: Promise.resolve({ id: 'aposite' }) });
r = await rename(NAME);
const stored = JSON.parse(kv.get('license:aposite')!).site_name;
check('rename → stored and answered exactly as typed (no &#39;, no backslash)', r.status === 200 && (await r.json()).site_name === NAME && stored === NAME, stored);
put('sitestatus:aposite', { received_at: Date.now(), devices: [], site_name: 'ignored' });
const view = accountView([{ lic: JSON.parse(kv.get('license:aposite')!), status: JSON.parse(kv.get('sitestatus:aposite')!) }], []);
const SiteTile = ((SitesModule as any).Site ?? (SitesModule as any).default?.Site) as typeof SitesModule.Site;
// The tile's controls use the app router; a do-nothing one is enough to render it.
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
const Site = (p: Parameters<typeof SiteTile>[0]) => createElement(AppRouterContext.Provider, { value: router as any }, createElement(SiteTile, p));
const tile = renderToStaticMarkup(createElement(Site, { site: view.sites[0], now: Date.now() }));
check("the site tile shows O'Brien's once escaped (&#x27;), never double (&amp;#x27; / &amp;#39;)",
  tile.includes('O&#x27;Brien&#x27;s NAS – &#x27;s-Hertogenbosch') && !/&amp;#(x27|39);/.test(tile), tile.match(/O[^<]{0,60}Hertogenbosch/)?.[0]);
r = await rename("<img src=x onerror=alert(1)>'s NAS");
const xss = renderToStaticMarkup(createElement(Site, { site: accountView([{ lic: JSON.parse(kv.get('license:aposite')!), status: null }], []).sites[0], now: Date.now() }));
check('markup in a name stays text on the tile (no <img> element)', r.status === 200 && !/<img/i.test(xss) && xss.includes('&lt;img src=x onerror=alert(1)&gt;&#x27;s NAS'));
const mailHtml = renderEmailHtml("O'Brien's NAS: controller replaced", `A controller now runs ${NAME}.\n\nHi Seán O'Brien <b>`, { heading: "O'Brien's NAS" });
check("in a mail: O'Brien shown as typed, never &amp;#39;; markup escaped", mailHtml.includes("O'Brien's NAS") && mailHtml.includes("'s-Hertogenbosch") && !mailHtml.includes('&amp;#39;') && mailHtml.includes('&lt;b&gt;') && !mailHtml.includes('<b>'));
check("server-rendered sign-in pages escape an apostrophe once (O&#39;Brien), and & once", esc("O'Brien & co") === 'O&#39;Brien &amp; co');
const tester = parseTester({ email: 'sean@x.ie', name: "Seán O'Brien", country: 'IE', ups: "APC 's-Hertogenbosch", protects: ['nas'], ups_count: 1, heard: '', consent: true, website: '' });
check("the tester form keeps Seán O'Brien as typed", tester.ok && tester.value.name === "Seán O'Brien" && tester.value.ups === "APC 's-Hertogenbosch");

done();
