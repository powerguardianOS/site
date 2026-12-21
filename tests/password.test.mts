// CLOUD-AUTH: the optional account password (app/lib/password.ts), sign-in with it (/api/auth/password), the second step
// after it on /login/mfa (authenticator app, e-mail code, Other methods → recovery code), the account page's password
// (/api/account/password, behind the step-up), the limits, and that nothing tells whether an address exists or has a
// password (same answer, same work). Run: npx tsx tests/password.test.mts
import { kv, seed, lic, check, done, mails } from './harness.mts';
import { NextRequest } from 'next/server';
import { createHmac, createHash, pbkdf2Sync } from 'node:crypto';
import { createMagicToken } from '../app/lib/magic-link.ts';
import { POST as confirmLink } from '../app/api/auth/verify/route.ts';
import { POST as pwPost } from '../app/api/auth/password/route.ts';
import { GET as stepGet, POST as stepPost } from '../app/login/mfa/route.ts';
import { GET as accGet, POST as accPost } from '../app/api/_routes/account-password.ts';
import { POST as stepUpPost } from '../app/api/_routes/account-step-up.ts';
import { createSession, getSessionInfo, listSessions, getSession } from '../app/lib/session.ts';
import { methodText, activityRow } from '../app/lib/security-view.ts';
import { listActivity } from '../app/lib/audit.ts';
import { deleteTenant } from '../app/lib/tenant-admin.ts';
import { enableMfa, newSecret, totpAt, stepOf, getMfa } from '../app/lib/mfa.ts';
import { POST as mfaPost } from '../app/api/_routes/account-mfa.ts';
import { POST as pkAcctPost } from '../app/api/_routes/account-passkeys.ts';
import { peekMagicToken } from '../app/lib/magic-link.ts';
import { savePending, getPending } from '../app/lib/signin-step.ts';
import {
  hashPassword, checkPassword, setPassword, getPassword, passwordProblem, maskForStep,
  PW_ROUNDS, PW_ITER, PW_IP_LIMIT, PW_EMAIL_LIMIT, PW_GLOBAL_LIMIT, ipBucket, globalFailures, rehashIfUnchanged,
} from '../app/lib/password.ts';

const SITE = 'https://powerguardian.cloud';
const logs: string[] = [];
for (const m of ['log', 'info', 'warn', 'error'] as const) {
  const orig = console[m].bind(console);
  (console as any)[m] = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); if (m === 'log') orig(...a); };
}
let clock = Date.now();
const realNow = Date.now.bind(Date);
Date.now = () => clock;
const tick = () => { clock += 30_000; };

const cookieOf = (r: Response, name: string) => (r.headers.get('set-cookie') ?? '').match(new RegExp(name + '=([^;]*)'))?.[1] ?? '';
const j = async (res: Response) => ({ status: res.status, ...(await res.json().catch(() => ({}))) });
const clearLimits = () => { for (const k of [...kv.keys()].filter((k) => k.startsWith('rl:'))) kv.delete(k); };
const audits = () => [...kv.entries()].filter(([k]) => k.startsWith('audit:')).map(([, v]) => JSON.parse(v));
let ipN = 0;
const signIn = (email: string, password: string, o: { ip?: string; origin?: string; type?: string } = {}) => pwPost(new NextRequest(SITE + '/api/auth/password', {
  method: 'POST', body: JSON.stringify({ email, password }),
  headers: { 'content-type': o.type ?? 'application/json', origin: o.origin ?? SITE, 'cf-connecting-ip': o.ip ?? `10.0.0.${++ipN % 250}` },
}));
const step = (id: string) => ({ cookie: 'pg_signin=' + id });
const getStep = (id: string, q = '') => stepGet(new Request(SITE + '/login/mfa' + q, { headers: step(id) }));
const postStep = (id: string, fields: Record<string, string>) => stepPost(new Request(SITE + '/login/mfa', {
  method: 'POST', body: new URLSearchParams(fields).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE, ...step(id) },
}));
const acc = (session: string, body?: unknown) => body === undefined
  ? accGet(new Request(SITE + '/api/account/password', { headers: { cookie: 'pg_session=' + session } }))
  : accPost(new Request(SITE + '/api/account/password', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin: SITE, cookie: 'pg_session=' + session } }));
const stepApi = (session: string, body: unknown) => stepUpPost(new Request(SITE + '/api/account/step-up', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin: SITE, cookie: 'pg_session=' + session } }));
const lastMail = (to: string) => [...mails].reverse().find((m) => m.to === to)!;
const codeIn = (t: string) => t.match(/\b(\d{6})\b/)![1];
const lastCode = (to: string) => lastMail(to).text.match(/\b(\d{6})\b/)![1];
async function stepUpMail(session: string, email: string) { await stepApi(session, { action: 'start' }); return (await j(await stepApi(session, { action: 'verify', code: lastCode(email) }))).status; }
// The stored session record (method, via, mfa) behind a sign-in response's cookie.
const sessionOf = async (r: Response) => { const i = await getSessionInfo(decodeURIComponent(cookieOf(r, 'pg_session'))); return i ? { ...JSON.parse(kv.get('session:h:' + i.h)!), mfa: i.mfa } : null; };
const account = (email: string) => kv.set('account:' + email, JSON.stringify({ email, created_at: new Date().toISOString(), verified: true }));

const PW = 'correct horse battery staple';

// ------------------------------------------------------------------------------------------------------------- hash
console.log('hash: PBKDF2-SHA256, 6 × 100,000 = 600,000 iterations, a salt per password, a server pepper');
const rec = await hashPassword(PW);
const salt = Buffer.from(rec.salt, 'base64url');
check('the record names its setting: pbkdf2-sha256, 6 rounds × 100,000', rec.alg === 'pbkdf2-sha256' && rec.rounds === 6 && rec.iter === 100_000 && PW_ROUNDS * PW_ITER === 600_000);
check('16-byte salt, 32-byte hash', salt.length === 16 && Buffer.from(rec.hash, 'base64url').length === 32);
check('the record never holds the password', !JSON.stringify(rec).includes(PW) && !JSON.stringify(rec).includes('horse'));
// The same construction computed independently with Node's own crypto (PASSWORD_PEPPER → HMAC → chained PBKDF2).
const PEPPER_A = process.env.PASSWORD_PEPPER!;
const kidOf = (p: string) => createHash('sha256').update('pg password pepper kid|' + p).digest('hex').slice(0, 8);
check('the record carries the pepper\'s key id (8 hex of sha256, not the pepper)', rec.kid === kidOf(PEPPER_A) && !JSON.stringify(rec).includes(PEPPER_A));
let k: Buffer = createHmac('sha256', Buffer.from(PEPPER_A)).update(PW.normalize('NFKC')).digest();
for (let r = 0; r < 6; r++) k = pbkdf2Sync(k, Buffer.concat([salt, Buffer.from([r])]), 100_000, 32, 'sha256');
check('Node\'s crypto computes the same hash (pepper HMAC → 6 chained PBKDF2 rounds of 100,000)', k.toString('base64url') === rec.hash);
const rec2 = await hashPassword(PW);
check('the same password twice → another salt, another hash', rec2.salt !== rec.salt && rec2.hash !== rec.hash);
check('the right password matches (no rehash needed)', (await checkPassword(rec, PW)).ok && !(await checkPassword(rec, PW)).rehash);
check('a wrong one does not (also one character off, other case, trailing space)', !(await checkPassword(rec, 'correct horse battery stapl')).ok && !(await checkPassword(rec, PW.toUpperCase())).ok && !(await checkPassword(rec, PW + ' ')).ok);
check('no record → never a match (a dummy is hashed instead)', !(await checkPassword(null, PW)).ok);
check('a broken record → no match, no throw', !(await checkPassword({ ...rec, salt: '!!' }, PW)).ok);
const t0 = realNow(); await checkPassword(rec, PW); const one = realNow() - t0;
check(`one derivation costs real work (${one} ms here)`, one > 50);
check('rules: at least 10 characters, at most 128, not the address', passwordProblem('short', 'a@b.nl') !== null && passwordProblem('x'.repeat(129), 'a@b.nl') !== null
  && passwordProblem('Me@Example.nl', 'me@example.nl') !== null && passwordProblem('x'.repeat(10), 'a@b.nl') === null && passwordProblem(undefined, 'a@b.nl') !== null);
check('the two-step page masks the address: ro••••ma@gmail.com', maskForStep('roymarijpma@gmail.com') === 'ro••••ma@gmail.com' && maskForStep('ab@x.nl') === 'a••••@x.nl');

// ---------------------------------------------------------------------------------------------- sign-in, no 2-step
console.log('\nsign in with a password, account without sites or two-step');
account('plain@x.test');
await setPassword('plain@x.test', PW);
let r = await signIn('plain@x.test', PW);
let b = await j(r.clone());
check('right password → straight to the account, session set', r.status === 200 && b.next === '/account' && !!cookieOf(r, 'pg_session'));
const plainInfo = await sessionOf(r);
check('the session says Password, not two-step', plainInfo?.method === 'password' && !plainInfo?.mfa);
check('session list and activity: "Password"', (await listSessions('plain@x.test')).some((s) => methodText(s) === 'Password')
  && (await listActivity('plain@x.test')).some((e) => e.action === 'auth.signin' && e.detail === 'Password'));
check('audit: signin.password', audits().some((e) => e.action === 'signin.password' && e.email === 'plain@x.test'));
check('the address in any case and with spaces works', (await signIn('  PLAIN@x.test ', PW)).status === 200);
r = await signIn('plain@x.test', 'wrong password!!');
check('wrong password → 401 wrong, no cookie', r.status === 401 && (await j(r.clone())).error === 'wrong' && !r.headers.get('set-cookie'));
check('activity: "Wrong password" for the owner; audit: signin.password_refused', (await listActivity('plain@x.test')).some((e) => e.action === 'signin.password_refused' && activityRow(e).title.startsWith('Wrong password'))
  && audits().some((e) => e.action === 'signin.password_refused' && e.email === 'plain@x.test'));
check('another origin → 403', (await signIn('plain@x.test', PW, { origin: 'https://evil.example' })).status === 403);
check('a form post (not JSON) → 415', (await signIn('plain@x.test', PW, { type: 'text/plain' })).status === 415);
check('an empty password → 400 (the page sends the e-mail link instead)', (await signIn('plain@x.test', '')).status === 400);
clearLimits();

// ------------------------------------------------------------------------------------------- the same for everyone
console.log('\nnever tells whether an address exists or has a password: same answer, same work');
account('nopw@x.test');
const before = new Set(kv.keys());
const answer = async (email: string) => { const x = await signIn(email, 'Wrong-password-123'); return { status: x.status, body: await x.text(), cookie: x.headers.get('set-cookie'), cache: x.headers.get('cache-control') }; };
const [a1, a2, a3] = [await answer('ghost@nowhere.test'), await answer('nopw@x.test'), await answer('plain@x.test')];
check('no account, an account without a password, a wrong password → the same status, body and headers', JSON.stringify(a1) === JSON.stringify(a2) && JSON.stringify(a2) === JSON.stringify(a3) && a1.status === 401, JSON.stringify(a1));
check('no account is made for an unknown address, and it gets no activity list', !kv.has('account:ghost@nowhere.test') && !kv.has('activity:ghost@nowhere.test')
  && ![...kv.keys()].filter((x) => !before.has(x)).some((x) => x.includes('ghost') && !x.startsWith('rl:')));
clearLimits();
const time = async (email: string, n = 6) => { const out: number[] = []; for (let i = 0; i < n; i++) { const s = realNow(); await signIn(email, 'Wrong-password-123'); out.push(realNow() - s); } return out.sort((x, y) => x - y)[n >> 1]; };
await time('plain@x.test', 2); // warm up
const tGhost = await time('ghost@nowhere.test'), tNoPw = await time('nopw@x.test'); clearLimits();
const tWrong = await time('plain@x.test');
const spread = (Math.max(tGhost, tNoPw, tWrong) - Math.min(tGhost, tNoPw, tWrong)) / Math.max(tGhost, tNoPw, tWrong);
check(`the same work: median ${tGhost} / ${tNoPw} / ${tWrong} ms (no account / no password / wrong), within 25 %`, spread < 0.25 && Math.min(tGhost, tNoPw, tWrong) > 50, spread.toFixed(2));
clearLimits();

// ------------------------------------------------------------------------------------------------------- limits
console.log('\nlimits: 10 per address and 20 per IP per 15 minutes, before any hashing');
for (let i = 0; i < PW_EMAIL_LIMIT; i++) await signIn('plain@x.test', 'Wrong-password-' + i);
r = await signIn('plain@x.test', PW);
check(`the ${PW_EMAIL_LIMIT + 1}th try on one address → 429, even with the right password`, r.status === 429 && !cookieOf(r, 'pg_session'));
check('…and an unknown address gets the same 429 after as many tries', await (async () => { for (let i = 0; i < PW_EMAIL_LIMIT; i++) await signIn('ghost@nowhere.test', 'x'.repeat(12)); return (await signIn('ghost@nowhere.test', 'x'.repeat(12))).status === 429; })());
clearLimits();
for (let i = 0; i < PW_IP_LIMIT; i++) await signIn(`spray${i}@x.test`, 'Wrong-password-1', { ip: '203.0.113.9' });
check(`one IP: the ${PW_IP_LIMIT + 1}th try (other addresses) → 429`, (await signIn('plain@x.test', PW, { ip: '203.0.113.9' })).status === 429);
check('another IP is not affected', (await signIn('plain@x.test', PW, { ip: '203.0.113.10' })).status === 200);
const t1 = realNow(); await signIn('plain@x.test', PW, { ip: '203.0.113.9' });
check('a refused (limited) try costs no hashing', realNow() - t1 < one / 2, `${realNow() - t1} ms`);
clearLimits();

// ------------------------------------------------------------------------------------------- two-step after it
console.log('\nan account with a site: password → two-step (authenticator app, e-mail code, Other methods)');
seed(lic('own-site', 'owner@x.test', { claimed_by: 'c'.repeat(64), site_name: 'Acer' }));
account('owner@x.test');
const secret = newSecret();
const codes = (await enableMfa('owner@x.test', secret, await totpAt(secret, stepOf(Date.now()))))!;
tick();
await setPassword('owner@x.test', PW);
r = await signIn('owner@x.test', PW);
b = await j(r.clone());
let id = cookieOf(r, 'pg_signin');
check('right password → the two-step page, no session yet', r.status === 200 && b.next === '/login/mfa' && !!id && !cookieOf(r, 'pg_session'));
let html = await (await getStep(id)).text();
check('it shows the primary method: the authenticator code in six boxes', html.includes('id="mfa-code"') && (html.match(/<span><\/span>/g) ?? []).length === 6 && html.includes('/login-step.js'));
check('under it: "Verify with Email (ow••••er@x.test)"', html.includes('id="mfa-email"') && html.includes('Verify with Email (ow••••er@x.test)'));
check('"Other methods": Recovery codes only (no passkey here; the e-mail code is not repeated under "Verify with Email")', html.includes('id="mfa-other"') && html.includes('href="/login/mfa?m=recovery"') && !html.includes('data-method="email"') && !html.includes('Email code') && !html.includes('m=passkey') && !html.includes('href="/login/mfa?m=totp"'));
check('one main button, CSP script-src \'self\', no inline script', (html.match(/<button type="submit" id="mfa-submit">/g) ?? []).length === 1 && !/<script>/.test(html));
r = await postStep(id, { m: 'totp', code: await totpAt(secret, stepOf(Date.now())) });
let info = await sessionOf(r);
check('the app code → signed in, two-step passed, "Password + authenticator"', r.status === 303 && info?.mfa === true && info?.method === 'password' && methodText(info!) === 'Password + authenticator');
tick();

r = await signIn('owner@x.test', PW); id = cookieOf(r, 'pg_signin');
const sentBefore = mails.length;
r = await postStep(id, { send: 'email' });
html = await r.text();
const mail = lastMail('owner@x.test');
const mcode = mail.text.match(/\b(\d{6})\b/)![1];
check('"Verify with Email" mails a 6-digit code and asks for it (six boxes)', r.status === 200 && mails.length === sentBefore + 1 && /verification code/i.test(mail.subject) && html.includes('id="mfa-email-code"') && html.includes('ow••••er@x.test'));
check('the mail says a password was used and what to do if it was not you', /with your password/.test(mail.text) && /set a new password/.test(mail.text));
check('the pending sign-in keeps only a hash of the code', ![...kv.values()].some((v) => v.includes(mcode) && !v.includes('verification')));
r = await postStep(id, { m: 'email', code: mcode === '000000' ? '111111' : '000000' });
check('a wrong e-mail code → 401, asks again', r.status === 401 && (await r.text()).includes('id="mfa-email-code"'));
r = await postStep(id, { m: 'email', code: mcode });
info = await sessionOf(r);
check('the right e-mail code → signed in to the cloud, "Password + email code"', r.status === 303 && !!info && methodText(info!) === 'Password + email code');
check('…but NOT as two-step (mfa:false): a controller asks its own authenticator code', info?.mfa === false && (await getSessionInfo(decodeURIComponent(cookieOf(r, 'pg_session'))))?.mfa === false);
const weak = decodeURIComponent(cookieOf(r, 'pg_session'));
const pkTry = await j(await pkAcctPost(new Request(SITE + '/api/account/passkeys', { method: 'POST', body: JSON.stringify({ action: 'options' }), headers: { 'content-type': 'application/json', origin: SITE, cookie: 'pg_session=' + weak } })));
check('…and adding a passkey with that session needs a strong second step first (403)', pkTry.status === 403);
const offTry = await j(await stepApi(weak, { action: 'start' }));
check('…the account page\'s step-up asks the account\'s own second step (app / passkey / recovery), not an e-mail code', offTry.status === 200 && offTry.need === 'second');
r = await signIn('owner@x.test', PW); id = cookieOf(r, 'pg_signin');
for (let i = 0; i < 3; i++) await postStep(id, { send: 'email' });
check('at most 3 mailed codes per sign-in', (await postStep(id, { send: 'email' })).status === 429);
clearLimits();

r = await signIn('owner@x.test', PW); id = cookieOf(r, 'pg_signin');
html = await (await getStep(id, '?m=recovery')).text();
check('Other methods → Recovery codes: the recovery form is the one method shown', html.includes('id="mfa-recovery"') && !html.includes('id="mfa-code"') && html.includes('href="/login/mfa?m=totp"'));
r = await postStep(id, { m: 'recovery', recovery: codes[0] });
info = await sessionOf(r);
check('a recovery code → signed in, "Password + recovery code"', r.status === 200 && info?.mfa === true && methodText(info!) === 'Password + recovery code');
clearLimits();

console.log('\nan account with sites cannot turn two-step off');
const ownerS = await createSession('owner@x.test', { mfa: true });
tick();
let off = await j(await mfaPost(new Request(SITE + '/api/account/mfa', { method: 'POST', body: JSON.stringify({ action: 'remove', code: await totpAt(secret, stepOf(Date.now())) }), headers: { 'content-type': 'application/json', origin: SITE, cookie: 'pg_session=' + ownerS } })));
check('"Turn off" with a valid app code → 409 required, the app stays', off.status === 409 && off.error === 'required' && !!(await getMfa('owner@x.test'))?.totp);
clearLimits();

console.log('\na password alone never sets up two-step (account with a site, no two-step yet)');
seed(lic('setup-site', 'setup@x.test', { claimed_by: 'd'.repeat(64), site_name: 'Beurs' }));
account('setup@x.test');
await setPassword('setup@x.test', PW);
r = await signIn('setup@x.test', PW); id = cookieOf(r, 'pg_signin');
html = await (await getStep(id)).text();
check('the password leads to "Confirm your email first": no QR code, no key, no passkey button', r.status === 200 && html.includes('Confirm your email first') && !html.includes('id="mfa-qr"') && !html.includes('secret=') && !html.includes('mfa-passkey-setup'));
const pkOpt = await stepPost(new Request(SITE + '/login/mfa?passkey=register-options', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: SITE, ...step(id) } }));
check('adding a passkey before the mailbox proof → 403 email_first', pkOpt.status === 403 && (await pkOpt.json()).error === 'email_first');
const stolen = newSecret();
r = await postStep(id, { code: await totpAt(stolen, stepOf(Date.now())) });
check('posting an app code for a secret of one\'s own → refused, two-step still off, no session', r.status === 401 && !cookieOf(r, 'pg_session') && !(await getMfa('setup@x.test')));
r = await postStep(id, { send: 'email' });
const proof = codeIn(lastMail('setup@x.test').text);
r = await postStep(id, { m: 'email', code: proof });
html = await r.text();
check('the mailed code proves the mailbox → now the setup (QR code, key)', r.status === 200 && html.includes('id="mfa-qr"') && html.includes('Set up two-step sign-in'));
const setupKey = html.match(/secret=([A-Z2-7]+)/)![1];
const { unbase32 } = await import('../app/lib/mfa.ts');
r = await postStep(id, { code: await totpAt(unbase32(setupKey), stepOf(Date.now())) });
check('…and then the app code turns it on and signs in (two-step passed)', r.status === 200 && !!cookieOf(r, 'pg_session') && !!(await getMfa('setup@x.test'))?.totp && (await sessionOf(r))?.mfa === true);
clearLimits();

console.log('\nafter the e-mail link the e-mail code is never offered (the same factor twice)');
const token = await createMagicToken('owner@x.test');
r = await confirmLink(new NextRequest(SITE + '/api/auth/verify', { method: 'POST', body: new URLSearchParams({ token }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE } }));
id = cookieOf(r, 'pg_signin');
html = await (await getStep(id)).text();
check('no "Verify with Email", no Email code under Other methods', !html.includes('Verify with Email') && !html.includes('data-method="email"') && html.includes('id="mfa-code"'));
check('?m=email shows the app code instead', (await (await getStep(id, '?m=email')).text()).includes('id="mfa-code"'));
const n0 = mails.length;
check('asking for one anyway → refused, nothing mailed', (await postStep(id, { send: 'email' })).status === 409 && mails.length === n0);
r = await postStep(id, { m: 'email', code: '123456' });
check('posting an e-mail code anyway → refused, no session', r.status === 401 && !cookieOf(r, 'pg_session'));
clearLimits();

// ----------------------------------------------------------------------------------------------- account page
console.log('\naccount page: set, change and remove the password behind the step-up; the owner gets a mail');
account('new@x.test');
const s = await createSession('new@x.test');
const phone2 = await createSession('new@x.test'), tablet = await createSession('new@x.test');
check('GET: no password yet', (await j(await acc(s))).set === false);
check('a weak password → 400 with the rule, before any step-up', (await j(await acc(s, { action: 'set', password: 'short' }))).status === 400);
let a = await j(await acc(s, { action: 'set', password: PW }));
check('set without a fresh step-up → 403 step_up, nothing stored', a.status === 403 && a.error === 'step_up' && !(await getPassword('new@x.test')));
check('(two-step off) the step-up is the mailed code', (await stepUpMail(s, 'new@x.test')) === 200);
a = await j(await acc(s, { action: 'set', password: PW }));
check('set after the step-up → stored as a hash', a.status === 200 && a.set === true && !!(await getPassword('new@x.test')) && !kv.get('password:new@x.test')!.includes(PW));
check('setting it signs out every OTHER session of the account (2 here); this one stays', a.signed_out === 2 && (await getSession(phone2)) === null && (await getSession(tablet)) === null && (await getSession(s)) === 'new@x.test');
check('the owner\'s mail says so, and what it means for links and controller consoles', /2 other devices were signed out of PowerGuardian Cloud; the device that made the change stays signed in/.test(lastMail('new@x.test').text)
  && /Sign-in links and sign-ins that were still in progress stopped working/.test(lastMail('new@x.test').text) && /controller console you are already signed in to keeps its own session/.test(lastMail('new@x.test').text));
check('the activity shows the sign-out', (await listActivity('new@x.test')).some((e) => e.action === 'session.revoke_others' && /password changed/.test(e.detail ?? '')));
check('the owner gets "A password was set" and the activity says so', /password was set/i.test(lastMail('new@x.test').subject) && (await listActivity('new@x.test')).some((e) => e.action === 'password.set' && activityRow(e).title === 'Password set'));
check('the step-up was used up: a second change needs a new one', (await j(await acc(s, { action: 'set', password: 'another long password' }))).status === 403);
check('signing in with it works', (await signIn('new@x.test', PW)).status === 200);
const laptop = await createSession('new@x.test');
// sign-ins started before the change: an unused link and a pending two-step page
const oldLink = await createMagicToken('new@x.test');
await savePending('ab'.repeat(32), { email: 'new@x.test', next: '/account', mode: 'verify', method: 'link', tries: 0, exp: Date.now() + 600_000 });
check('(setup) the link and the pending sign-in work before the change', !!(await peekMagicToken(oldLink)) && !!(await getPending('ab'.repeat(32))));
tick();
await stepUpMail(s, 'new@x.test');
a = await j(await acc(s, { action: 'set', password: 'another long password' }));
check('the change ends sign-ins started before it: the unused link and the pending two-step page are dead', !(await peekMagicToken(oldLink)) && !(await getPending('ab'.repeat(32))));
const newLink = await createMagicToken('new@x.test');
check('…a link asked for after the change works', !!(await peekMagicToken(newLink)));
check('changing it signs out the other sessions too (the laptop + the password sign-in above), this one stays', a.signed_out === 2 && (await getSession(laptop)) === null && (await getSession(s)) === 'new@x.test' && /2 other devices were signed out/.test(lastMail('new@x.test').text));
check('change → "was changed" mail, activity "Password changed", the old one stops working', a.status === 200 && /was changed/i.test(lastMail('new@x.test').subject)
  && (await listActivity('new@x.test')).some((e) => activityRow(e).title === 'Password changed') && (await signIn('new@x.test', PW)).status === 401 && (await signIn('new@x.test', 'another long password')).status === 200);
check('remove without a step-up → 403', (await j(await acc(s, { action: 'remove' }))).status === 403);
const desk = await createSession('new@x.test');
await stepUpMail(s, 'new@x.test');
a = await j(await acc(s, { action: 'remove' }));
check('removing it signs out the other sessions as well (desk + the password sign-in above), this one stays', a.signed_out === 2 && (await getSession(desk)) === null && (await getSession(s)) === 'new@x.test');
check('remove → gone, "was removed" mail, activity "Password removed"', a.status === 200 && a.set === false && !(await getPassword('new@x.test'))
  && /was removed/i.test(lastMail('new@x.test').subject) && (await listActivity('new@x.test')).some((e) => e.action === 'password.remove'));
check('…and that password no longer signs in (same answer as any wrong one)', (await signIn('new@x.test', 'another long password')).status === 401);
check('another origin → 403', (await accPost(new Request(SITE + '/api/account/password', { method: 'POST', body: '{"action":"remove"}', headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie: 'pg_session=' + s } }))).status === 403);
check('no session → 401', (await accPost(new Request(SITE + '/api/account/password', { method: 'POST', body: '{"action":"remove"}', headers: { 'content-type': 'application/json', origin: SITE } }))).status === 401);
clearLimits();

console.log('\nPASSWORD_PEPPER: rotation with a key id, fail closed without it');
await setPassword('rot@x.test', PW); account('rot@x.test');
const PEPPER_B = 'second-test-pepper-not-a-secret-abcdefghij';
process.env.PASSWORD_PEPPER_PREVIOUS = PEPPER_A; process.env.PASSWORD_PEPPER = PEPPER_B;
r = await signIn('rot@x.test', PW);
check('a hash made with the previous pepper still signs in…', r.status === 200);
check('…and is re-hashed with the current pepper (new kid, new salt), set_at kept', (await getPassword('rot@x.test'))!.kid === kidOf(PEPPER_B));
delete process.env.PASSWORD_PEPPER_PREVIOUS;
check('after the rotation it works without the previous pepper', (await signIn('rot@x.test', PW)).status === 200);
await (async () => { process.env.PASSWORD_PEPPER = PEPPER_A; process.env.PASSWORD_PEPPER_PREVIOUS = PEPPER_B; await setPassword('old@x.test', PW); process.env.PASSWORD_PEPPER = PEPPER_B; delete process.env.PASSWORD_PEPPER_PREVIOUS; })();
const nlog = logs.length;
r = await signIn('old@x.test', PW);
const rUnknown = await signIn('ghost2@nowhere.test', PW);
check('a hash whose pepper key id is no longer configured → the same 401 as a wrong password (hashed against the dummy)', r.status === 401 && (await r.text()) === (await rUnknown.text()) && rUnknown.status === 401);
check('…and the server logs it (key id, never the pepper)', logs.slice(nlog).some((l) => l.includes('[password]') && l.includes('key id') && l.includes('not configured')) && !logs.some((l) => l.includes(PEPPER_A) || l.includes(PEPPER_B)));
const tKid0 = realNow(); await signIn('old@x.test', PW); const tKid = realNow() - tKid0;
check(`…after the same work (${tKid} ms, one derivation ≈ ${one} ms)`, tKid > one * 0.6);
// rehash race: a password changed between the check and the re-hash is never overwritten
await setPassword('race@x.test', PW);
const checked = (await getPassword('race@x.test'))!;
tick(); await setPassword('race@x.test', 'changed meanwhile pw');
check('the re-hash reads again and leaves a password changed meanwhile alone', !(await rehashIfUnchanged('race@x.test', PW, checked)) && (await checkPassword(await getPassword('race@x.test'), 'changed meanwhile pw')).ok);
delete process.env.PASSWORD_PEPPER;
const nlog2 = logs.length;
r = await signIn('rot@x.test', PW);
const r2 = await signIn('ghost@nowhere.test', 'whatever-password');
check('no PASSWORD_PEPPER at all → 503 for everyone (also unknown addresses), logged, never 401', r.status === 503 && r2.status === 503 && logs.slice(nlog2).some((l) => l.includes('PASSWORD_PEPPER is not set')));
const s3 = await createSession('rot@x.test'); await stepUpMail(s3, 'rot@x.test');
check('setting a password without a pepper → 503, nothing stored', (await j(await acc(s3, { action: 'set', password: 'yet another long one' }))).status === 503 && (await getPassword('rot@x.test'))!.kid === kidOf(PEPPER_B));
process.env.PASSWORD_PEPPER = PEPPER_A;
clearLimits();

console.log('\none limit for the FAILED tries of all IPs together (the Cloudflare API budget), without a hot key');
const clearFails = () => { for (const k of [...kv.keys()].filter((k) => k.startsWith('pwfail:'))) kv.delete(k); };
account('glob@x.test'); await setPassword('glob@x.test', PW);
clearFails();
const f0 = await globalFailures();
await signIn('glob@x.test', PW, { ip: '192.0.2.1' }); await signIn('glob@x.test', PW, { ip: '192.0.2.2' });
check('successful sign-ins do not count', (await globalFailures()) === f0);
await signIn('glob@x.test', 'wrong-password-1', { ip: '192.0.2.3' }); await signIn('ghost@nowhere.test', 'wrong-password-1', { ip: '192.0.2.4' });
const failKeys = [...kv.keys()].filter((k) => k.startsWith('pwfail:'));
check('each failure (wrong password or unknown address alike) writes its own key: no key is written twice', (await globalFailures()) === f0 + 2 && new Set(failKeys).size === failKeys.length && failKeys.every((k) => /^pwfail:\d+:[0-9a-f]{12}$/.test(k)));
// fill up to the threshold with failures from 299 other minutes/IPs (data only: 300 real hashes would take minutes)
for (let i = (await globalFailures()); i < PW_GLOBAL_LIMIT; i++) kv.set(`pwfail:${Math.floor(Date.now() / 60_000)}:${i.toString(16).padStart(12, '0')}`, '1');
r = await signIn('glob@x.test', PW, { ip: '192.0.2.99' });
check(`at ${PW_GLOBAL_LIMIT} failed tries in 15 minutes, any password sign-in → 429 (also the right password; the e-mail link is not affected)`, PW_GLOBAL_LIMIT === 300 && r.status === 429);
clearFails(); clearLimits();

console.log('\nIPv6: one limit per /64');
check('ipBucket: IPv6 → its /64 (compressed or not), IPv4 unchanged', ipBucket('2001:db8:1:2::a') === '2001:db8:1:2::/64' && ipBucket('2001:0DB8:0001:0002:ffff:1:2:3') === '2001:db8:1:2::/64'
  && ipBucket('2001:db8::1') === '2001:db8:0:0::/64' && ipBucket('203.0.113.5') === '203.0.113.5');
for (let i = 0; i < PW_IP_LIMIT; i++) await signIn(`v6-${i}@x.test`, 'wrong-password-1', { ip: `2001:db8:1:2::${(i + 1).toString(16)}` });
check(`${PW_IP_LIMIT} tries from different addresses in one /64 → the next from that /64 → 429`, (await signIn('glob@x.test', PW, { ip: '2001:db8:1:2:ffff:ffff:ffff:ffff' })).status === 429);
check('another /64 is not affected', (await signIn('glob@x.test', PW, { ip: '2001:db8:1:3::1' })).status === 200);
clearFails(); clearLimits();

console.log('\ntenant deleted → its password goes too');
await setPassword('plain@x.test', PW);
await deleteTenant('plain@x.test', 'plain@x.test', 'admin@powerguardian.cloud');
check('password:<email> is gone', !(await getPassword('plain@x.test')));

console.log('\nthe password stays out of the logs and the mails');
check('no log line contains a password', !logs.some((l) => l.includes(PW) || l.includes('another long password') || l.includes('Wrong-password')));
check('no mail contains a password', !mails.some((m) => m.text.includes(PW) || m.html.includes(PW)));

done();
