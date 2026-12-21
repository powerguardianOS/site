// DEL-1 (right to erasure): the owner deletes their own account on the Account tab (POST /api/account/delete).
// Only the session's own account, JSON + same origin, the address typed back, the step-up checked on the server (and
// used up), running licenses only after the owner said they end; the same removal as the admin's Delete customer
// (licenses with their token index, site status, passkeys, sessions, two-step, password, activity, account); an audit
// line and a confirmation mail (Brevo is faked by the harness: nothing is sent). Run: npx tsx tests/account-delete.test.mts
import { kv, seed, lic, check, done, mails, put, DAY } from './harness.mts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { POST as delPost } from '../app/api/_routes/account-delete.ts';
import { POST as stepUpPost } from '../app/api/_routes/account-step-up.ts';
import { createSession, getSessionInfo } from '../app/lib/session.ts';
import { setPassword, getPassword } from '../app/lib/password.ts';
import { enableMfa, newSecret, totpAt, stepOf } from '../app/lib/mfa.ts';
import { logAudit } from '../app/lib/audit.ts';
import { ownRunningLicenses, deleteTenant } from '../app/lib/tenant-admin.ts';
import * as CardModule from '../app/account/components/DeleteAccountCard.tsx';
import { NextRequest } from 'next/server';
import { POST as magicPost } from '../app/api/auth/magic/route.ts';
import * as verify from '../app/api/auth/verify/route.ts';

const SITE = 'https://powerguardian.cloud';
const j = async (res: Response) => ({ status: res.status, ...(await res.json().catch(() => ({}))) });
const hdr = (session: string, o: { origin?: string; type?: string } = {}) => ({ 'content-type': o.type ?? 'application/json', origin: o.origin ?? SITE, cookie: 'pg_session=' + session });
const del = (session: string, body: unknown, o: { origin?: string; type?: string } = {}) =>
  delPost(new Request(SITE + '/api/account/delete', { method: 'POST', body: JSON.stringify(body), headers: hdr(session, o) }));
const stepApi = (session: string, body: unknown) => stepUpPost(new Request(SITE + '/api/account/step-up', { method: 'POST', body: JSON.stringify(body), headers: hdr(session) }));
const lastMail = (to: string) => [...mails].reverse().find((m) => m.to === to);
async function stepUpByMail(session: string, email: string) {
  await stepApi(session, { action: 'start' });
  const code = lastMail(email)!.text.match(/\b(\d{6})\b/)![1];
  return (await j(await stepApi(session, { action: 'verify', code }))).status;
}
const account = (email: string) => kv.set('account:' + email, JSON.stringify({ email, created_at: new Date().toISOString(), verified: true }));
const audits = () => [...kv.entries()].filter(([k]) => k.startsWith('audit:')).map(([, v]) => JSON.parse(v));
const keysWith = (s: string) => [...kv.keys()].filter((k) => k.includes(s));

// ------------------------------------------------------------------------------------------------ the owner, Pro paid
const A = 'ann@x.test', B = 'bob@x.test';
account(A); account(B);
const PAID = lic('annsite', A, { plan: 'pro', site_name: "O'Brien's NAS", expires_at: new Date(Date.now() + 200 * DAY).toISOString(), notes: 'paypal:ORDER-1' });
const ADDON = lic('annadd', A, { plan: 'addon_connector', parent_id: 'annsite', connector_limit: 2 });
const OLD = lic('annold', A, { plan: 'home', expires_at: new Date(Date.now() - 5 * DAY).toISOString() });
const BOBS = lic('bobsite', B, { plan: 'home' });
seed(PAID, ADDON, OLD, BOBS);
put('sitestatus:annsite', { received_at: Date.now(), devices: [] });
put('sitestatus:bobsite', { received_at: Date.now(), devices: [] });
await setPassword(A, 'correct horse battery staple');
put('passkeys:' + A, { creds: [] });
// FEEDBACK-1: two items of Ann; Bob's item was merged into Ann's second one; and one of Bob's own.
const fb = (id: string, email: string, o: Record<string, unknown> = {}) => put('feedback:item:' + id, { id, kind: 'bug', text: 'text of ' + id, status: 'new', email, source: 'web', created_at: 1, replies: [], ...o });
const fbIdx = (email: string, id: string) => kv.set(`feedback:acct:${encodeURIComponent(email)}:0000000000001:${id}`, id);
fb('fa1', A); fbIdx(A, 'fa1'); fb('fa2', A, { license_id: 'annsite', version: '0.1.9' }); fbIdx(A, 'fa2');
fb('fb1', B, { merged_into: 'fa2', merged_at: 5 }); fbIdx(B, 'fb1'); fb('fb2', B); fbIdx(B, 'fb2');
// SHARE-1: Ann was invited to Bob's site; Ann shared her own site with Bob.
put(`share:bobsite:${A}`, { site_id: 'bobsite', owner_email: B, email: A, role: 'viewer', state: 'active' }); put('shares:by-email:' + A, ['bobsite']);
put(`share:annsite:${B}`, { site_id: 'annsite', owner_email: A, email: B, role: 'viewer', state: 'invited' }); put('shares:by-email:' + B, ['annsite', 'othersite']);
const aS = await createSession(A), aOther = await createSession(A), bS = await createSession(B);
await logAudit({ actor: A, role: 'owner', action: 'auth.signin', email: A, detail: 'Email link' });

console.log('who may ask');
check('no session → 401', (await delPost(new Request(SITE + '/api/account/delete', { method: 'POST', body: JSON.stringify({ confirm: A }), headers: { 'content-type': 'application/json', origin: SITE } }))).status === 401);
check('another origin → 403 (CSRF)', (await del(aS, { confirm: A, end_licenses: ['annsite'] }, { origin: 'https://evil.example' })).status === 403);
check('no origin header → 403', (await delPost(new Request(SITE + '/api/account/delete', { method: 'POST', body: JSON.stringify({ confirm: A }), headers: { 'content-type': 'application/json', cookie: 'pg_session=' + aS } }))).status === 403);
check('a form post (not JSON) → 415', (await del(aS, { confirm: A }, { type: 'application/x-www-form-urlencoded' })).status === 415);
check('…none of that removed anything', kv.has('account:' + A) && kv.has('license:annsite'));

console.log('\nwhat the owner must confirm, before the step-up is used');
check('the running licenses: the paid Pro site only (not the expired one, not the add-on)',
  JSON.stringify((await ownRunningLicenses(A)).map((l) => l.id)) === '["annsite"]');
let r = await j(await del(aS, { confirm: 'ann@x.tes', end_licenses: ['annsite'] }));
check('a wrong address typed back → 400 confirmation_mismatch', r.status === 400 && r.error === 'confirmation_mismatch');
r = await j(await del(aS, { confirm: B, end_licenses: ['annsite'] }));
check('another account\'s address → 400; Bob\'s account is untouched', r.status === 400 && kv.has('account:' + B) && kv.has('license:bobsite'));
r = await j(await del(aS, { confirm: A, end_licenses: ['annsite'] }));
check('the right address but no step-up → 403 step_up, nothing removed', r.status === 403 && r.error === 'step_up' && kv.has('account:' + A) && kv.has('license:annsite'));
check('(setup) step-up by mail code (two-step is off)', (await stepUpByMail(aS, A)) === 200);
r = await j(await del(aS, { confirm: A }));
check('a running paid license and no "they end" → 409 licenses_running with the license, nothing removed',
  r.status === 409 && r.error === 'licenses_running' && r.licenses?.length === 1 && r.licenses[0].site_name === "O'Brien's NAS" && r.licenses[0].plan === 'pro' && kv.has('license:annsite'));
r = await j(await del(aS, { confirm: A, end_licenses: true }));
check('"they end" must name the licenses shown (ids), a bare true → 409 licenses_running', r.status === 409 && r.error === 'licenses_running');
r = await j(await del(aS, { confirm: A, end_licenses: ['annsite', 'bobsite'] }));
check('a different set than what runs (one more) → 409 licenses_changed with the current list, nothing removed',
  r.status === 409 && r.error === 'licenses_changed' && /changed/i.test(r.message) && r.licenses?.length === 1 && kv.has('license:annsite'));
r = await j(await del(aS, { confirm: A, end_licenses: ['annold'] }));
check('…or another license (an expired one) → 409 licenses_changed', r.status === 409 && r.error === 'licenses_changed');
// A sign-in Ann started before the deletion (an unused e-mail link) must not work after it.
await magicPost(new Request(SITE + '/api/auth/magic', { method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '10.9.9.9' }, body: JSON.stringify({ email: A }) }));
const pendingToken = lastMail(A)!.text.match(/token=([0-9a-f]+)/)![1];
const verifyPost = (verify as any).POST as (r: NextRequest) => Promise<Response>;

console.log('\ndelete: the same removal as the admin\'s Delete customer');
const mailsBefore = mails.length;
const res = await del(aS, { confirm: '  ANN@X.TEST ', end_licenses: ['annsite'], email: B });
r = await j(res.clone());
check('200 deleted with the same step-up: the refusals above did not use it up (the address in any case, with spaces)', r.status === 200 && r.deleted === true, JSON.stringify(r));
check('this browser\'s cookie is cleared', /pg_session=;[^,]*Max-Age=0/i.test(res.headers.get('set-cookie') ?? ''));
check('account record gone', !kv.has('account:' + A));
check('every license of the account gone (site, add-on, expired) with its token index',
  !kv.has('license:annsite') && !kv.has('license:annadd') && !kv.has('license:annold') && !kv.has('index:token:' + PAID.token) && !JSON.parse(kv.get('index:all')!).some((id: string) => id.startsWith('ann')));
check('the site status gone', !kv.has('sitestatus:annsite'));
check('password, passkeys, two-step, activity, session index gone', !(await getPassword(A)) && !kv.has('passkeys:' + A) && !kv.has('mfa:' + A) && !kv.has('activity:' + A) && !kv.has('sessions:' + A));
check('every session of the account ended (this one and the other device)', (await getSessionInfo(aS)) === null && (await getSessionInfo(aOther)) === null);
check('only the own account: Bob (named in the body) keeps account, license, status and session',
  kv.has('account:' + B) && kv.has('license:bobsite') && kv.has('sitestatus:bobsite') && (await getSessionInfo(bS))?.email === B);
check('audit line account.delete by the owner (in the admin log, not a new activity list)',
  audits().some((e) => e.action === 'account.delete' && e.actor === A && e.role === 'owner' && e.email === A && /3 licenses removed/.test(e.detail)) && !kv.has('activity:' + A));
const m = lastMail(A)!;
check('one confirmation mail to the address (faked Brevo, nothing sent)', mails.length === mailsBefore + 1 && m.subject === 'Your PowerGuardian account was deleted');
check('…it says what went, names the license that ended, and how to come back',
  /sites and their licenses, passkeys, password/.test(m.text) && m.text.includes("O'Brien's NAS (Pro, would have run until") && /sign up again/.test(m.text) && /If you did not do this/.test(m.text));
check('…the HTML part shows the name once escaped, never double', m.html.includes("O'Brien's NAS") && !m.html.includes('&amp;#39;') && !m.html.includes('&amp;amp;'));
check('a second request with the old cookie → 401 (the session is gone)', (await del(aS, { confirm: A, end_licenses: ['annsite'] })).status === 401);
check('feedback: Ann\'s own item and her list are gone', !kv.has('feedback:item:fa1') && keysWith('feedback:acct:' + encodeURIComponent(A)).length === 0);
const kept = JSON.parse(kv.get('feedback:item:fa2') ?? 'null');
check('…her item that Bob\'s was merged into stays as an empty shell (no address, text, license, version), so Bob still sees its status',
  !!kept && kept.email === '' && !kept.text.includes('fa2') && !('license_id' in kept) && !('version' in kept) && kept.status === 'new');
check('…Bob\'s items untouched', kv.has('feedback:item:fb1') && kv.has('feedback:item:fb2') && keysWith('feedback:acct:' + encodeURIComponent(B)).length === 2);
check('shares: Ann\'s invitation to Bob\'s site and her share index are gone', !kv.has(`share:bobsite:${A}`) && !kv.has('shares:by-email:' + A));
check('…the share of her own site with Bob is gone, and Bob\'s index no longer lists that site', !kv.has(`share:annsite:${B}`) && kv.get('shares:by-email:' + B) === JSON.stringify(['othersite']));
const late = await verifyPost(new NextRequest(SITE + '/api/auth/verify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE }, body: new URLSearchParams({ token: pendingToken }).toString() }));
check('a sign-in link asked for before the deletion no longer signs in', !/pg_session=[^;]+/.test(late.headers.get('set-cookie') ?? '') && !kv.has('account:' + A));
check('the address can sign up again later: no leftovers under it', keysWith(A).filter((k) => !k.startsWith('reconfirm:') && !k.startsWith('take:reconfirm:') && !k.startsWith('rl:') && !k.startsWith('signin:')).length === 0, keysWith(A).join(','));

console.log('\ntwo-step on: the step-up is the account\'s second step; no licenses → no extra question');
const C = 'cat@x.test';
account(C);
const secret = newSecret();
const recovery = (await enableMfa(C, secret, await totpAt(secret, stepOf(Date.now()))))!;
const cS = await createSession(C);
check('without the step-up → 403', (await j(await del(cS, { confirm: C }))).status === 403 && kv.has('account:' + C));
check('(setup) a recovery code passes the step-up', (await j(await stepApi(cS, { action: 'verify', code: recovery[0] }))).status === 200);
r = await j(await del(cS, { confirm: C }));
check('no running license: deleted without "they end"', r.status === 200 && !kv.has('account:' + C) && !kv.has('mfa:' + C));
check('…the mail lists no licenses', !/licenses ended/.test(lastMail(C)!.text));

console.log('\none step-up, one deletion; the admin\'s own login is never deleted here');
const D = 'dan@x.test';
account(D);
const dS = await createSession(D);
await stepUpByMail(dS, D);
const [p1, p2] = await Promise.all([del(dS, { confirm: D }), del(dS, { confirm: D })]);
check('two parallel requests on one grant: one deletes, the other is refused', [p1.status, p2.status].sort().join() === '200,403' || [p1.status, p2.status].sort().join() === '200,401', `${p1.status},${p2.status}`);
const ADMIN = process.env.ADMIN_EMAIL!;
account(ADMIN);
const adS = await createSession(ADMIN);
await stepUpByMail(adS, ADMIN);
r = await j(await del(adS, { confirm: ADMIN }));
check('the global admin → 403 protected, account kept', r.status === 403 && r.error === 'protected' && kv.has('account:' + ADMIN));

console.log('\nthe admin path: running licenses still block Delete customer; otherwise the same removal');
const E = 'eve@x.test';
account(E); seed(lic('evesite', E, { plan: 'home' }));
const t = await deleteTenant(E, E, ADMIN);
check('deleteTenant refuses while a license runs (in_use)', !t.ok && t.status === 409 && t.error === 'in_use' && kv.has('license:evesite'));
const F = 'fay@x.test';
account(F); fb('ff1', F); fbIdx(F, 'ff1'); put(`share:bobsite:${F}`, { site_id: 'bobsite', owner_email: B, email: F, role: 'viewer', state: 'active' }); put('shares:by-email:' + F, ['bobsite']);
check('deleteTenant (admin) also removes feedback and shares and ends pending sign-ins', (await deleteTenant(F, F, ADMIN)).ok
  && !kv.has('feedback:item:ff1') && !kv.has(`share:bobsite:${F}`) && !kv.has('shares:by-email:' + F) && kv.has('signin:epoch:' + F));

console.log('\nhalf-way failure: an audit line of what was done, no mail');
const G = 'gus@x.test';
account(G); await setPassword(G, 'gus long password 123'); const gSec = newSecret(); const gCodes = (await enableMfa(G, gSec, await totpAt(gSec, stepOf(Date.now()))))!; seed(lic('gussite', G, { plan: 'home', expires_at: new Date(Date.now() - DAY).toISOString() }));
const gS = await createSession(G);
await stepApi(gS, { action: 'verify', code: gCodes[0] });
const realFetch = globalThis.fetch;
// the store refuses to delete G's two-step record (KV: DELETE …/values/mfa:…; D1: DELETE … with that key)
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const u = decodeURIComponent(String(url));
  if ((init.method === 'DELETE' && u.includes('/values/mfa:' + G)) || (typeof init.body === 'string' && init.body.includes('DELETE') && init.body.includes('mfa:' + G))) return new Response('{}', { status: 500 });
  return realFetch(url, init);
};
const gMails = mails.length;
const partial = await j(await del(gS, { confirm: G }));
(globalThis as any).fetch = realFetch;
const pa = audits().find((e) => e.action === 'account.delete.partial' && e.email === G);
check('500 partial, the account itself is still there (it goes last)', partial.status === 500 && partial.error === 'partial' && kv.has('account:' + G), JSON.stringify(partial));
check('audit account.delete.partial says what was done and where it stopped', !!pa && /licenses/.test(pa.detail) && /sessions/.test(pa.detail) && /stopped at two-step/.test(pa.detail), pa?.detail);
check('…the password went BEFORE the two-step secret (a half-deleted account never keeps a password without its second step)',
  !!pa && /password/.test(pa.detail.split('·')[0]) && !kv.has('password:' + G) && kv.has('mfa:' + G), pa?.detail);

console.log('\na repeated delete after a half-way failure removes everything (also the shares of its own sites)');
const H = 'hal@x.test';
account(H); seed(lic('halsite', H, { plan: 'home', expires_at: new Date(Date.now() - DAY).toISOString() }));
put(`share:halsite:${B}`, { site_id: 'halsite', owner_email: H, email: B, role: 'viewer', state: 'active' });
put('shares:by-email:' + B, ['othersite', 'halsite']);
const realFetch2 = globalThis.fetch;
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const u = decodeURIComponent(String(url));
  if ((init.method === 'DELETE' && u.includes(`/values/share:halsite:${B}`)) || (typeof init.body === 'string' && init.body.includes('DELETE') && init.body.includes(`share:halsite:${B}`))) return new Response('{}', { status: 500 });
  return realFetch2(url, init);
};
const h1 = await deleteTenant(H, H, ADMIN);
(globalThis as any).fetch = realFetch2;
check('first try stops half-way (500 partial)', !h1.ok && h1.status === 500 && h1.error === 'partial');
const h2 = await deleteTenant(H, H, ADMIN);
check('the second try removes the rest: license, the share of its site and that site in Bob\'s index, the account',
  h2.ok && !kv.has('license:halsite') && !kv.has(`share:halsite:${B}`) && kv.get('shares:by-email:' + B) === JSON.stringify(['othersite']) && !kv.has('account:' + H), JSON.stringify(h2));
check('…no confirmation mail, no account.delete line', mails.length === gMails && !audits().some((e) => e.action === 'account.delete' && e.email === G));

console.log('\nthe card on the Account tab (server render): inline, says what happens to a license');
const DeleteAccountCard = ((CardModule as any).default?.default ?? (CardModule as any).default) as typeof CardModule.default; // tsx: CJS interop of a .tsx
const html = renderToStaticMarkup(createElement(DeleteAccountCard, { email: A, licenses: [] }));
check('closed: one quiet line "Delete account · Delete…"', html.includes('Delete account') && html.includes('id="delete-account-open"') && !html.includes('delete-account-confirm'));
const src = (await import('node:fs')).readFileSync(new URL('../app/account/components/DeleteAccountCard.tsx', import.meta.url), 'utf8');
check('no modal, alert(), confirm() or toast in the card', !/\balert\(|window\.confirm|\bconfirm\(|<dialog|toast|modal/i.test(src.replace(/^\/\/.*$/gm, '')));
check('the card names what happens to a running license (ends with the account, time lost, not restorable, controllers unlinked)',
  src.includes('with the account:') && src.includes('is lost') && src.includes('restored or moved to another account') && src.includes('longer linked to PowerGuardian Cloud') && src.includes('id="delete-account-ack"'));

done();
