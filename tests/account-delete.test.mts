// DEL-1 (right to erasure): the owner deletes their own account on the Account tab (POST /api/account/delete).
// Only the session's own account, JSON + same origin, the address typed back, the step-up checked on the server (and
// used up), running licenses only after the owner said they end; the same removal as the admin's Delete customer
// (licenses with their token index, site status, passkeys, sessions, two-step, password, activity, account); an audit
// line and a confirmation mail (Brevo is faked by the harness: nothing is sent). Run: npx tsx tests/account-delete.test.mts
import { kv, seed, lic, check, done, mails, put, DAY } from './harness.mts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { POST as delPost } from '../app/api/account/delete/route.ts';
import { POST as stepUpPost } from '../app/api/account/step-up/route.ts';
import { createSession, getSessionInfo } from '../app/lib/session.ts';
import { setPassword, getPassword } from '../app/lib/password.ts';
import { enableMfa, newSecret, totpAt, stepOf } from '../app/lib/mfa.ts';
import { logAudit } from '../app/lib/audit.ts';
import { ownRunningLicenses, deleteTenant } from '../app/lib/tenant-admin.ts';
import * as CardModule from '../app/account/components/DeleteAccountCard.tsx';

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
const aS = await createSession(A), aOther = await createSession(A), bS = await createSession(B);
await logAudit({ actor: A, role: 'owner', action: 'auth.signin', email: A, detail: 'Email link' });

console.log('who may ask');
check('no session → 401', (await delPost(new Request(SITE + '/api/account/delete', { method: 'POST', body: JSON.stringify({ confirm: A }), headers: { 'content-type': 'application/json', origin: SITE } }))).status === 401);
check('another origin → 403 (CSRF)', (await del(aS, { confirm: A, end_licenses: true }, { origin: 'https://evil.example' })).status === 403);
check('no origin header → 403', (await delPost(new Request(SITE + '/api/account/delete', { method: 'POST', body: JSON.stringify({ confirm: A }), headers: { 'content-type': 'application/json', cookie: 'pg_session=' + aS } }))).status === 403);
check('a form post (not JSON) → 415', (await del(aS, { confirm: A }, { type: 'application/x-www-form-urlencoded' })).status === 415);
check('…none of that removed anything', kv.has('account:' + A) && kv.has('license:annsite'));

console.log('\nwhat the owner must confirm, before the step-up is used');
check('the running licenses: the paid Pro site only (not the expired one, not the add-on)',
  JSON.stringify((await ownRunningLicenses(A)).map((l) => l.id)) === '["annsite"]');
let r = await j(await del(aS, { confirm: 'ann@x.tes', end_licenses: true }));
check('a wrong address typed back → 400 confirmation_mismatch', r.status === 400 && r.error === 'confirmation_mismatch');
r = await j(await del(aS, { confirm: B, end_licenses: true }));
check('another account\'s address → 400; Bob\'s account is untouched', r.status === 400 && kv.has('account:' + B) && kv.has('license:bobsite'));
r = await j(await del(aS, { confirm: A, end_licenses: true }));
check('the right address but no step-up → 403 step_up, nothing removed', r.status === 403 && r.error === 'step_up' && kv.has('account:' + A) && kv.has('license:annsite'));
check('(setup) step-up by mail code (two-step is off)', (await stepUpByMail(aS, A)) === 200);
r = await j(await del(aS, { confirm: A }));
check('a running paid license and no "they end" → 409 licenses_running with the license, nothing removed',
  r.status === 409 && r.error === 'licenses_running' && r.licenses?.length === 1 && r.licenses[0].site_name === "O'Brien's NAS" && r.licenses[0].plan === 'pro' && kv.has('license:annsite'));
r = await j(await del(aS, { confirm: '  ANN@X.TEST ', end_licenses: 'yes' }));
check('"they end" must be true, not just truthy → 409 again', r.status === 409);

console.log('\ndelete: the same removal as the admin\'s Delete customer');
const mailsBefore = mails.length;
const res = await del(aS, { confirm: '  ANN@X.TEST ', end_licenses: true, email: B });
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
check('a second request with the old cookie → 401 (the session is gone)', (await del(aS, { confirm: A, end_licenses: true })).status === 401);
check('the address can sign up again later: no leftovers under it', keysWith(A).filter((k) => !k.startsWith('reconfirm:') && !k.startsWith('rl:') && !k.startsWith('signin:')).length === 0, keysWith(A).join(','));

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

console.log('\nthe admin path is unchanged: running licenses still block Delete customer');
const E = 'eve@x.test';
account(E); seed(lic('evesite', E, { plan: 'home' }));
const t = await deleteTenant(E, E, ADMIN);
check('deleteTenant refuses while a license runs (in_use)', !t.ok && t.status === 409 && t.error === 'in_use' && kv.has('license:evesite'));

console.log('\nthe card on the Account tab (server render): inline, says what happens to a license');
const DeleteAccountCard = ((CardModule as any).default?.default ?? (CardModule as any).default) as typeof CardModule.default; // tsx: CJS interop of a .tsx
const html = renderToStaticMarkup(createElement(DeleteAccountCard, { email: A, licenses: [] }));
check('closed: one quiet line "Delete account · Delete…"', html.includes('Delete account') && html.includes('id="delete-account-open"') && !html.includes('delete-account-confirm'));
const src = (await import('node:fs')).readFileSync(new URL('../app/account/components/DeleteAccountCard.tsx', import.meta.url), 'utf8');
check('no modal, alert(), confirm() or toast in the card', !/\balert\(|window\.confirm|\bconfirm\(|<dialog|toast|modal/i.test(src.replace(/^\/\/.*$/gm, '')));
check('the card names what happens to a running license (ends with the account, time lost, not restorable, controllers unlinked)',
  src.includes('with the account:') && src.includes('is lost') && src.includes('restored or moved to another account') && src.includes('longer linked to PowerGuardian Cloud') && src.includes('id="delete-account-ack"'));

done();
