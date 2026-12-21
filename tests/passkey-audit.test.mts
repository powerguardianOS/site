// PASSKEY-AUDIT (Dec 2026): the findings of the two passkey sign-in audits, each as a check that failed before the fix.
// Run: npx tsx tests/passkey-audit.test.mts        (KV_BACKEND=d1: the same against D1)
// Parallel requests run with a random delay per store call. KV alone has no atomic writes (kvTake/kvClaim close the
// window for parallel requests at one edge location, they are not locks), so the races that need one taker are run
// with delays on D1 and in lockstep on KV; everything else runs with delays on both.
import { kv, seed, check, done, mails } from './harness.mts';
import { NextRequest } from 'next/server';
import { SoftAuthenticator, cbor } from '../scripts/soft-authenticator.mjs';
import * as W from '../app/lib/webauthn.ts';
import * as P from '../app/lib/passkeys.ts';
import { kvAtomic } from '../app/lib/kv.ts';
import { createSession, getSessionInfo } from '../app/lib/session.ts';
import { createAccount } from '../app/lib/accounts.ts';
import { deleteTenant } from '../app/lib/tenant-admin.ts';
import { sendReconfirmCode, verifyReconfirmCode } from '../app/lib/owner.ts';
import { securityMail } from '../app/lib/security-mail.ts';
import { saveMfa, sealSecret, newSecret, hashRecoveryCodes, newRecoveryCodes, totpAt, stepOf, unbase32 } from '../app/lib/mfa.ts';
import { hasStepUp } from '../app/lib/step-up.ts';
import { readFileSync } from 'node:fs';
import { createMagicToken } from '../app/lib/magic-link.ts';
import { savePending, getPending } from '../app/lib/signin-step.ts';
import { createSignInRequest, getSignInRequest } from '../app/lib/signin-code.ts';
import { GET as statusGet } from '../app/api/auth/status/route.ts';
import { GET as linkGet } from '../app/api/auth/verify/route.ts';
import { POST as confirmLink } from '../app/api/auth/verify/route.ts';
import { POST as loginStep } from '../app/login/mfa/route.ts';
import { POST as reconfirmVerify } from '../app/api/_routes/account-reconfirm-verify.ts';
import { POST as pkOptions } from '../app/api/_routes/passkey-options.ts';
import { POST as pkVerify } from '../app/api/_routes/passkey-verify.ts';
import { POST as acctPost } from '../app/api/_routes/account-passkeys.ts';
import { POST as mfaPost } from '../app/api/_routes/account-mfa.ts';
import { POST as stepPost } from '../app/api/_routes/account-step-up.ts';

process.env.BREVO_API_KEY = 'x';
const SITE = 'https://powerguardian.cloud';
const RP = { id: 'powerguardian.cloud', origin: SITE };
const harnessFetch = (globalThis as any).fetch;
let LAT = 0;
// A removal that must land in the middle of a sign-in: `hook` runs once, right before the first write of a key it
// matches (KV PUT, or D1 INSERT), whichever store this run uses.
let hook: { match: (k: string) => boolean; run: () => Promise<unknown> } | null = null;
const written = (u: string, i: any): string | null => {
  if (i?.method === 'PUT') { const m = u.match(/values\/([^?]+)/); return m ? decodeURIComponent(m[1]) : null; }
  if (/\/d1\/database\//.test(u) && typeof i?.body === 'string') { const b = JSON.parse(i.body); return /^INSERT INTO kv/.test(b.sql) ? b.params[0] : null; }
  return null;
};
(globalThis as any).fetch = async (u: any, i: any) => {
  if (LAT) await new Promise((r) => setTimeout(r, Math.random() * LAT));
  const k = hook ? written(String(u), i) : null;
  if (hook && k && hook.match(k)) { const h = hook; hook = null; await h.run(); }
  return harnessFetch(u, i);
};
const signInWrite = (email: string) => (k: string) => k === 'passkeys:' + email || k.startsWith('passkey:use:');
const RACE_LAT = kvAtomic() ? 20 : 0;
seed();

const res = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return e instanceof W.WebAuthnError ? e.code : 'other:' + String(e?.message ?? e); } };
const cookieOf = (r: Response, n: string) => (r.headers.get('set-cookie') ?? '').match(new RegExp(n + '=([^;]*)'))?.[1] ?? '';
const j = async (r: Response) => ({ status: r.status, ...(await r.json().catch(() => ({}))) });
let ipN = 0;
const ip = () => `198.51.100.${(ipN++ % 250) + 1}`;
const post = (url: string, s: string, body: unknown, from = ip()) => new Request(SITE + url, { method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', origin: SITE, cookie: 'pg_session=' + s, 'cf-connecting-ip': from } });
const acct = (s: string, body: unknown) => acctPost(post('/api/account/passkeys', s, body));
const mfa = (s: string, body: unknown) => mfaPost(post('/api/account/mfa', s, body));
const stepApi = (s: string, body: unknown, from?: string) => stepPost(post('/api/account/step-up', s, body, from));
const opts = async () => { const r = await pkOptions(new Request(SITE + '/api/auth/passkey/options', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: SITE, 'cf-connecting-ip': ip() } })); return { bind: cookieOf(r, 'pg_pk'), ...(await r.json()) }; };
const verify = (bind: string, credential: unknown, from = ip()) => pkVerify(new NextRequest(SITE + '/api/auth/passkey/verify', { method: 'POST', body: JSON.stringify({ credential }),
  headers: { 'content-type': 'application/json', origin: SITE, cookie: bind ? `pg_pk=${bind}` : '', 'cf-connecting-ip': from } }));
const activity = (email: string) => JSON.parse(kv.get('activity:' + email) ?? '[]') as { action: string }[];
const clearLimits = () => { for (const k of [...kv.keys()].filter((k) => k.startsWith('rl:'))) kv.delete(k); };
const lastCode = (to: string) => [...mails].reverse().find((m) => m.to === to)!.text.match(/\b(\d{6})\b/)![1];
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const credKey = async (id: string) => 'passkey:cred:' + hex(await W.sha256(id));
const usageKey = async (id: string) => 'passkey:use:' + hex(await W.sha256(id));
// A signed-in account whose session passed the e-mail step-up (two-step off), ready to add a passkey.
async function owner(email: string): Promise<string> {
  await createAccount(email);
  const s = await createSession(email);
  await stepApi(s, { action: 'start' });
  await stepApi(s, { action: 'verify', code: lastCode(email) });
  return s;
}
async function addPasskeyCred(s: string, a: SoftAuthenticator, name?: string) {
  const o = await j(await acct(s, { action: 'options' }));
  const reg = await a.create(o.publicKey);
  return { reg, r: await j(await acct(s, { action: 'register', credential: reg, name })) };
}
async function stepUpWithPasskey(s: string, a: SoftAuthenticator) {
  const co = await j(await acct(s, { action: 'confirm-options' }));
  return j(await stepApi(s, { action: 'verify', credential: await a.get(co.publicKey) }));
}

// An authenticator whose flags byte the test sets.
class Flags extends SoftAuthenticator {
  flags?: number; extra?: Uint8Array;
  async authData(a: any) {
    const d: Uint8Array = await super.authData(a);
    if (this.flags !== undefined) d[32] = this.flags | (a.attested ? 0x40 : 0);
    return this.extra ? new Uint8Array([...d, ...this.extra]) : d;
  }
}

// ------------------------------------------------------------------------------------------------ verifier (crypto)
console.log('verifier: flags, crossOrigin');
{
  const a = new Flags({ origin: SITE }); a.flags = 0x01 | 0x04 | 0x10; // BS without BE
  const ch = W.newChallenge();
  check('[crypto-L4] registration with BS=1 but BE=0 → refused (flags)', (await res(W.verifyRegistration(await a.create({ challenge: ch, user: { id: 'AA' } }), ch, RP))) === 'flags');
}
{
  const a = new Flags({ origin: SITE }); a.flags = 0x05; // BE=0
  let ch = W.newChallenge();
  const reg = await W.verifyRegistration(await a.create({ challenge: ch, user: { id: 'AA' } }), ch, RP);
  a.flags = 0x05 | 0x18; ch = W.newChallenge();
  const as = await a.get({ challenge: ch });
  check('[crypto-L4] the verifier reports BE (the caller compares it with what it stored)', !reg.backupEligible && (await W.verifyAssertion(as, ch, RP, reg).then((x) => x.backupEligible, () => null)) === true);
}
{
  const a = new Flags({ origin: SITE }); let ch = W.newChallenge();
  const reg = await W.verifyRegistration(await a.create({ challenge: ch, user: { id: 'AA' } }), ch, RP);
  ch = W.newChallenge();
  a.flags = 0x05 | 0x40; a.extra = new Uint8Array([...new Uint8Array(16), 0, 16, ...new Uint8Array(16).fill(1), ...cbor(new Map([[1, 2]]))]);
  check('[crypto] assertion with AT=1 (attested data, signed by the real key) → refused', (await res(W.verifyAssertion(await a.get({ challenge: ch }), ch, RP, reg))) === 'auth_data');
}
{
  const a = new SoftAuthenticator({ origin: SITE }); let ch = W.newChallenge();
  const reg = await W.verifyRegistration(await a.create({ challenge: ch, user: { id: 'AA' } }), ch, RP);
  const got: string[] = [];
  for (const co of ['true', 1, 'false', null]) { ch = W.newChallenge(); got.push(await res(W.verifyAssertion(await a.get({ challenge: ch }, { crossOrigin: co }), ch, RP, reg))); }
  check('[crypto] crossOrigin "true" / 1 / "false" / null → refused (origin)', got.every((g) => g === 'origin'), got.join(' '));
  ch = W.newChallenge(); const okFalse = await res(W.verifyAssertion(await a.get({ challenge: ch }, { crossOrigin: false }), ch, RP, reg));
  ch = W.newChallenge(); const okNone = await res(W.verifyAssertion(await a.get({ challenge: ch }), ch, RP, reg));
  check('[crypto] crossOrigin false or absent → accepted', okFalse === 'ok' && okNone === 'ok');
}

// ------------------------------------------------------------------------------------------------ lib flows
console.log('\npasskeys: user handle, single-use challenge, backup eligibility, concurrent removal');
const V = 'victim@x.test';
const phone = new SoftAuthenticator({ origin: SITE });
await P.finishRegistration('register', 'session:S1', V, await phone.create(await P.creationOptions('register', 'session:S1', V)), 'Phone', '');
{
  let ro = await P.requestOptions('signin', 'cookie:C1');
  check('[crypto-L2] passwordless sign-in without a user handle → refused', (await res(P.finishAssertion('signin', 'cookie:C1', await phone.get(ro, { userHandle: null })))) === 'user_handle');
  ro = await P.requestOptions('signin', 'cookie:C1b');
  check('[crypto-L2] passwordless sign-in with the right user handle → accepted', (await res(P.finishAssertion('signin', 'cookie:C1b', await phone.get(ro)))) === 'ok');
  ro = await P.requestOptions('step', 'step:X1', V);
  check('two-step page (account known) without a user handle → still accepted', (await res(P.finishAssertion('step', 'step:X1', await phone.get(ro, { userHandle: null }), V))) === 'ok');
}
{
  LAT = RACE_LAT;
  const ro = await P.requestOptions('signin', 'cookie:C2');
  const as = await phone.get(ro);
  const r = await Promise.all([1, 2, 3].map(() => res(P.finishAssertion('signin', 'cookie:C2', JSON.parse(JSON.stringify(as))))));
  LAT = 0;
  check('[L1] one signed answer sent 3× at once → exactly one accepted', r.filter((x) => x === 'ok').length === 1, r.join(' / '));
}
{
  const E = 'be@x.test'; const a = new Flags({ origin: SITE }); a.flags = 0x05; // registered with BE=0
  await P.finishRegistration('register', 'session:B', E, await a.create(await P.creationOptions('register', 'session:B', E)), '', '');
  const rec = JSON.parse(kv.get('passkeys:' + E)!);
  check('[crypto-L4] backup eligibility is stored at registration', rec.creds[0].be === false);
  delete rec.creds[0].be; kv.set('passkeys:' + E, JSON.stringify(rec)); // a record from before
  let ro = await P.requestOptions('signin', 'cookie:B1');
  let n = mails.length;
  check('[crypto-L4] old record without BE: sign-in accepted, BE stored, nobody told', (await res(P.finishAssertion('signin', 'cookie:B1', await a.get(ro)))) === 'ok'
    && (await P.getPasskeys(E))!.creds[0].be === false && mails.length === n);
  a.flags = 0x05 | 0x18; ro = await P.requestOptions('signin', 'cookie:B2'); n = mails.length;
  const changed = await res(P.finishAssertion('signin', 'cookie:B2', await a.get(ro)));
  check('[crypto-L4] BE changed since → accepted, the new BE stored', changed === 'ok' && (await P.getPasskeys(E))!.creds[0].be === true, changed);
  check('[crypto-L4] …with an activity line and a security mail', activity(E).some((x) => x.action === 'passkey.backup')
    && mails.slice(n).some((m) => m.to === E && /changed how it is stored/.test(m.subject)));
  ro = await P.requestOptions('signin', 'cookie:B3'); n = mails.length;
  check('[crypto-L4] the same BE again → no new mail', (await res(P.finishAssertion('signin', 'cookie:B3', await a.get(ro)))) === 'ok' && mails.length === n);
  // flipping back and forth: every change is logged, at most one mail per passkey per hour
  const lines = activity(E).filter((x) => x.action === 'passkey.backup').length;
  for (const f of [0x05, 0x05 | 0x18, 0x05]) { a.flags = f; ro = await P.requestOptions('signin', 'cookie:BF' + f); await P.finishAssertion('signin', 'cookie:BF' + f, await a.get(ro)); }
  const flips = activity(E).filter((x) => x.action === 'passkey.backup');
  check('[crypto-L4] BE flipping back and forth → no mail flood (1 per passkey per hour), every change still logged',
    mails.slice(n).filter((m) => /changed how it is stored/.test(m.subject)).length === 0 && (flips.length > lines || (flips.at(0) as any)?.n > 1));
}
{
  const E = 'race@x.test';
  const k1 = new SoftAuthenticator({ origin: SITE }); const k2 = new SoftAuthenticator({ origin: SITE });
  await P.finishRegistration('register', 'session:R', E, await k1.create(await P.creationOptions('register', 'session:R', E)), '', '');
  await P.finishRegistration('register', 'session:R', E, await k2.create(await P.creationOptions('register', 'session:R', E)), '', '');
  const id2 = [...k2.creds.keys()][0];
  const ro = await P.requestOptions('signin', 'cookie:R');
  hook = { match: signInWrite(E), run: () => P.removePasskey(E, id2) }; // removed after the signature checked out
  const r = await res(P.finishAssertion('signin', 'cookie:R', await k2.get(ro)));
  hook = null;
  const after = (await P.getPasskeys(E))!.creds.map((c) => c.id);
  check('[L2] a passkey removed while it signs in → that sign-in is refused', r === 'unknown_credential', r);
  check('[L2] …and it is not back in the record, index or use', !after.includes(id2) && !kv.has(await credKey(id2)) && !kv.has(await usageKey(id2)) && after.length === 1);
}

// ------------------------------------------------------------------------------------------------ routes
console.log('\nroutes: replay, lockout, ghost passkey, names in mail');
clearLimits();
const E = 'owner@x.test';
const s = await owner(E);
const A = new SoftAuthenticator({ origin: SITE }); const B = new SoftAuthenticator({ origin: SITE });
const before = mails.length;
const { reg: regA, r: ra } = await addPasskeyCred(s, A, 'Ignore if you https://evil.example/fix or www.evil.example');
const stored = (await P.getPasskeys(E))!.creds[0].name;
check('[L3] a passkey name with a web address is stored without it', ra.status === 200 && !/evil|https?:|www\./i.test(stored), JSON.stringify(stored));
const added = mails.slice(before).find((m) => m.to === E && /passkey was added/.test(m.subject));
check('[L3] the "passkey added" mail has no attacker link', !!added && !/evil/.test(added.html) && !/evil/.test(added.text));
{
  const n = mails.length;
  await securityMail('n@x.test', 'passkey.add', { name: 'Old https://evil.example/x' }); // a name stored before cleanName dropped addresses
  check('[L3] a security mail never turns a name into a link, nor shows it in the plain-text part', !mails[n].html.includes('href="https://evil.example') && !mails[n].text.includes('evil.example'));
  check('[L3] names with a dot but no address stay ("Pixel 8.Pro", "MacBook.Air")', P.defaultName('', 'Pixel 8.Pro') === 'Pixel 8.Pro' && P.defaultName('', 'MacBook.Air') === 'MacBook.Air');
}
await stepUpWithPasskey(s, A);
const { reg: regB, r: rb } = await addPasskeyCred(s, B);
check('setup: passkey B added', rb.status === 200);
clearLimits();

{
  LAT = RACE_LAT;
  const so = await opts();
  const as = await A.get(so.publicKey);
  const rs = await Promise.all([1, 2, 3].map(() => verify(so.bind, as)));
  LAT = 0;
  const ok = rs.filter((r) => r.status === 200 && cookieOf(r, 'pg_session')).length;
  check('[L1] one assertion, 3 parallel sign-ins → one session', ok === 1, String(ok));
}
clearLimits();
{
  const junk = { id: regA.id, rawId: regA.id, type: 'public-key', response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'AA' } };
  for (let i = 0; i < 12; i++) await verify('', junk);
  const so = await opts();
  const legit = await verify(so.bind, await A.get(so.publicKey));
  check('[M3] 12 requests with only the victim\'s credential id → the real passkey still signs in', legit.status === 200, String(legit.status));
  const codeTry = await j(await stepApi(s, { action: 'verify', code: '000000' }));
  check('[M3] …and they did not use up the account\'s code limit', codeTry.status === 401, String(codeTry.status));
}
{
  // An attacker with valid challenges of their own, the victim's credential id and junk signatures: their place is slowed
  // down (per account AND IP), the owner signing in from anywhere else never is.
  let last = 0;
  for (let i = 0; i < 11; i++) {
    const so = await opts();
    const as: any = await A.get(so.publicKey, { counter: 0 });
    as.response.signature = Buffer.from('3006020101020101', 'hex').toString('base64url');
    last = (await verify(so.bind, as, '203.0.113.66')).status;
  }
  check('[M3] refused passkeys with a valid challenge count per account and IP (11th from that IP → 429)', last === 429, String(last));
  const so = await opts();
  const owner2 = await verify(so.bind, await A.get(so.publicKey), '198.18.0.1');
  check('[M3] …the owner signing in from another IP is never locked out by it', owner2.status === 200, String(owner2.status));
}
clearLimits();
{
  const ipFixed = '203.0.113.9';
  let last = 0;
  for (let i = 0; i < 21; i++) {
    last = (await pkVerify(new NextRequest(SITE + '/api/auth/passkey/verify', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: SITE, 'cf-connecting-ip': ipFixed } }))).status;
  }
  check('[M3] the per-IP limit holds before anything else (21st → 429)', last === 429, String(last));
}
clearLimits();
{
  const co = await j(await acct(s, { action: 'confirm-options' }));
  const confirmCred = await B.get(co.publicKey, { useId: regB.id }); // B confirms its own removal (A's counter is busy)
  const so = await opts();
  const signinCred = await A.get(so.publicKey);
  let rm0: Response | null = null;
  hook = { match: signInWrite(E), run: async () => { rm0 = await acct(s, { action: 'remove', id: regB.id, credential: confirmCred }); } };
  const vr = await verify(so.bind, signinCred);
  hook = null;
  rm0 ??= await acct(s, { action: 'remove', id: regB.id, credential: confirmCred });
  const after = (await P.getPasskeys(E))!.creds.map((c) => c.id);
  check('[L2] B removed while A signs in → A signs in, B stays removed', vr.status === 200 && rm0.status === 200 && !after.includes(regB.id) && after.includes(regA.id), `${vr.status} ${rm0.status}`);
  const rm = mails.filter((m) => m.to === E && /passkey was removed/.test(m.subject));
  check('[L4] passkey removed → security mail', rm.length === 1);
}

// ------------------------------------------------------------------------------------------------ step-up codes (M1)
console.log('\nstep-up: the mailed 6-digit code');
clearLimits();
{
  const X = 'brute@x.test';
  await sendReconfirmCode(X);
  const real = lastCode(X);
  const wrong = Array.from({ length: 50 }, (_, i) => String(100000 + ((Number(real) - 100000 + 1 + i) % 900000)));
  LAT = 20;
  const r = await Promise.all(wrong.map((g) => verifyReconfirmCode(X, 'sess-x', g)));
  LAT = 0;
  const compared = r.filter((x) => x === 'wrong').length;
  const rightAfter = await verifyReconfirmCode(X, 'sess-x', real);
  check('[M1] 50 parallel wrong guesses, then the right code → refused (5 tries per code, counted per try)', rightAfter !== 'ok', `${compared} compared`);
  if (kvAtomic()) check('[M1] D1: at most 5 of the 50 were compared with the code', compared <= 5, String(compared));
  // KV alone has no atomic write: kvClaim closes the window only at one edge location. With random delays a burst can
  // still compare more than 5 guesses before every slot is taken; strict "5 per code" needs KV_BACKEND=d1. What does
  // hold on KV: once the burst is over, every slot is taken and the code is gone.
  else check(`[M1] KV (documented limit): ${compared} of 50 parallel guesses compared (strict ≤5 needs D1); burned afterwards`, compared >= 1 && compared <= 50 && rightAfter !== 'ok');
  await sendReconfirmCode(X);
  const c2 = lastCode(X);
  const okAfterTypo = (await verifyReconfirmCode(X, 'sess-y', '000000')) === 'wrong' && (await verifyReconfirmCode(X, 'sess-y', c2)) === 'ok';
  check('a new code: one typo, then the right code → accepted', okAfterTypo);
  check('…and that code works once', (await verifyReconfirmCode(X, 'sess-z', c2)) !== 'ok');
}
clearLimits();
{
  const X = 'nofactor@x.test';
  const sx = await createSession(X); // a stolen session, two-step off
  await stepApi(sx, { action: 'start' });
  const real = lastCode(X);
  const guesses = Array.from({ length: 200 }, (_, i) => String(100000 + ((Number(real) - 100000 + 1 + i) % 900000)));
  LAT = 20;
  const rs = await Promise.all(guesses.map((g) => stepApi(sx, { action: 'verify', code: g }, '192.0.2.7')));
  LAT = 0;
  const after = (await stepApi(sx, { action: 'verify', code: real }, '192.0.2.8')).status;
  check('[M1] 200 parallel guesses through the route, then the right code → refused', rs.every((r) => r.status !== 200) && after !== 200, String(after));
}
clearLimits();
{
  const X = 'limit@x.test';
  const sx = await createSession(X);
  let last = 0;
  for (let i = 0; i < 11; i++) {
    if (i % 5 === 0) await stepApi(sx, { action: 'start' });
    last = (await stepApi(sx, { action: 'verify', code: '000000' })).status;
  }
  check('[M1] the mailed code shares the account\'s code limit (11th try → 429)', last === 429, String(last));
}
clearLimits();
{
  let last = 0;
  for (let i = 0; i < 31; i++) {
    const sx = await createSession(`ip${i}@x.test`);
    last = (await stepApi(sx, { action: 'verify', code: '000000' }, '192.0.2.99')).status;
  }
  check('[M1] step-up verify is limited per IP across accounts (31st → 429)', last === 429, String(last));
}
clearLimits();

// ------------------------------------------------------------------------------------------------ atomic step-up use
console.log('\nadding a second step uses the step-up once');
{
  const X = 'twice@x.test';
  const sx = await owner(X);
  const k1 = new SoftAuthenticator({ origin: SITE }); const k2 = new SoftAuthenticator({ origin: SITE });
  const o1 = await j(await acct(sx, { action: 'options' }));
  const o2 = await j(await acct(sx, { action: 'options' }));
  const [c1, c2] = [await k1.create(o1.publicKey), await k2.create(o2.publicKey)];
  LAT = RACE_LAT;
  const r = await Promise.all([acct(sx, { action: 'register', credential: c1 }), acct(sx, { action: 'register', credential: c2 })]);
  LAT = 0;
  check('[Info] two passkeys registered at once on one step-up → one added', r.filter((x) => x.status === 200).length === 1 && (await P.passkeyCount(X)) === 1, r.map((x) => x.status).join(' / '));
  const late = await j(await acct(sx, { action: 'options' }));
  check('[Info] the step-up is used up afterwards', late.status === 403 && late.error === 'step_up');
}
{
  const X = 'app@x.test';
  const sx = await owner(X);
  const st = await j(await mfa(sx, { action: 'start' }));
  const typo = await j(await mfa(sx, { action: 'confirm', code: '000000' }));
  const good = await totpAt(unbase32(st.key.replace(/\s/g, '')), stepOf(Date.now()));
  const ok = await j(await mfa(sx, { action: 'confirm', code: good }));
  check('[Info] authenticator app: a typo keeps the step-up, the right code turns it on', typo.status === 401 && ok.status === 200 && ok.enabled === true, `${typo.status} ${ok.status}`);
  check('[Info] …and the step-up is used up', !(await hasStepUp(sx)));
}

// ------------------------------------------------------------------------------------------------ security mails (L4)
console.log('\nsecurity mails');
clearLimits();
{
  const X = 'mails@x.test';
  await createAccount(X);
  const sx = await createSession(X, { mfa: true });
  const secret = newSecret();
  const codes = ['aaaa-bbbb-cccc', 'dddd-eeee-ffff'];
  await saveMfa(X, { v: 1, totp: await sealSecret(X, secret), created_at: new Date().toISOString(), last_step: 0, recovery: await hashRecoveryCodes(X, codes), recovery_created_at: new Date().toISOString() });
  const rec = await j(await mfa(sx, { action: 'recovery', code: await totpAt(secret, stepOf(Date.now())) }));
  check('[L4] new recovery codes → security mail', rec.status === 200 && mails.some((m) => m.to === X && /New recovery codes/.test(m.subject)));
  const off = await j(await mfa(sx, { action: 'remove', code: rec.recovery_codes[0] }));
  check('[L4] authenticator app turned off → security mail', off.status === 200 && mails.some((m) => m.to === X && /authenticator app was turned off/.test(m.subject)));
}

// ------------------------------------------------------------------------------------------------ account deletion (M2)
console.log('\naccount deletion while a passkey signs in');
clearLimits();
{
  let hits = 0, alive = 0, left = 0;
  for (let n = 0; n < 15; n++) {
    const X = `del${n}@x.test`;
    const sx = await owner(X);
    const k = new SoftAuthenticator({ origin: SITE });
    const { reg } = await addPasskeyCred(sx, k);
    const so = await opts(); const as = await k.get(so.publicKey);
    LAT = 30;
    const [vr] = await Promise.all([verify(so.bind, as), deleteTenant(X, X, 'admin@powerguardian.cloud')]);
    LAT = 0;
    if ((await P.getPasskeys(X)) || (await P.twoStep(X)).on) hits++;
    const c = decodeURIComponent(cookieOf(vr, 'pg_session'));
    if (c && await getSessionInfo(c, Date.now() + 130_000)) alive++;
    if (kv.has(await usageKey(reg.id)) || kv.has(await credKey(reg.id))) left++;
    clearLimits();
  }
  check('[M2] passkey record back after account delete (concurrent passkey sign-in): 0/15', hits === 0, `${hits}/15`);
  check('[M2] session from that sign-in alive after delete: 0/15', alive === 0, `${alive}/15`);
  check('[M2] nothing of the passkey left after delete: 0/15', left === 0, `${left}/15`);
}
{
  const X = 'gone@x.test';
  const sx = await owner(X);
  const k = new SoftAuthenticator({ origin: SITE });
  await addPasskeyCred(sx, k);
  kv.delete('account:' + X); // the account went, the passkey index stayed (a removal that stopped half-way)
  const so = await opts();
  const r = await verify(so.bind, await k.get(so.publicKey));
  check('[M2] no session for an address without an account', r.status !== 200 && !cookieOf(r, 'pg_session'), String(r.status));
}

// ------------------------------------------------------------------------------------------------ account gone mid sign-in
console.log('\nthe account is deleted while a sign-in runs');
clearLimits();
const GONE = '/login?error=gone';
const isGone = (r: Response) => r.status === 303 && new URL(r.headers.get('location') ?? '', SITE).pathname + new URL(r.headers.get('location') ?? '', SITE).search === GONE;
const dropAccount = async (email: string) => { kv.delete('account:' + email); };
check('the login page says so inline (error=gone)', /gone: 'This account no longer exists/.test(readFileSync(new URL('../app/login/page.tsx', import.meta.url), 'utf8')));
{
  const X = 'link-gone@x.test';
  await createAccount(X);
  const token = await createMagicToken(X);
  await dropAccount(X);
  const r = await confirmLink(new NextRequest(SITE + '/api/auth/verify', { method: 'POST', body: new URLSearchParams({ token }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE } }));
  check('[NoAccount] sign-in link for a deleted account → /login?error=gone, no session, nothing in its activity', isGone(r) && !cookieOf(r, 'pg_session') && activity(X).length === 0, `${r.status} ${r.headers.get('location')}`);
}
const RC = newRecoveryCodes()[0];
async function pendingWithApp(email: string) {
  await createAccount(email);
  const secret = newSecret();
  await saveMfa(email, { v: 1, totp: await sealSecret(email, secret), created_at: new Date().toISOString(), last_step: 0, recovery: await hashRecoveryCodes(email, [RC]), recovery_created_at: new Date().toISOString() });
  const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
  await savePending(id, { email, next: '/account', mode: 'verify', method: 'link', tries: 0, exp: Date.now() + 600_000 });
  return { id, secret };
}
const codeForm = (id: string, code: string) => loginStep(new Request(SITE + '/login/mfa', { method: 'POST', body: new URLSearchParams({ code }).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE, cookie: 'pg_signin=' + id } }));
{
  const X = 'mfa-gone@x.test';
  const { id, secret } = await pendingWithApp(X);
  await dropAccount(X);
  const r = await codeForm(id, await totpAt(secret, stepOf(Date.now())));
  check('[NoAccount] two-step page, account already gone → /login?error=gone, pending dropped', isGone(r) && !(await getPending(id)) && !cookieOf(r, 'pg_session'), `${r.status} ${r.headers.get('location')}`);
}
for (const how of ['totp', 'recovery'] as const) {
  const X = `mfa-race-${how}@x.test`;
  const { id, secret } = await pendingWithApp(X);
  const before = activity(X).length;
  hook = { match: (k) => k.startsWith('session:h:'), run: () => dropAccount(X) }; // gone while the session is made
  const r = await codeForm(id, how === 'totp' ? await totpAt(secret, stepOf(Date.now())) : RC);
  hook = null;
  const sess = decodeURIComponent(cookieOf(r, 'pg_session'));
  check(`[NoAccount] two-step page (${how}), account deleted while the session is made → error=gone, no 500, no session`,
    isGone(r) && !sess && !(await getPending(id)), `${r.status} ${r.headers.get('location')}`);
  check(`[NoAccount] …no sign-in or wrong-code line written to its activity (${how})`, activity(X).length === before && !activity(X).some((x) => x.action === 'auth.mfa_failed'));
}
{
  const X = 'pk-gone@x.test';
  const sx = await owner(X);
  const k = new SoftAuthenticator({ origin: SITE });
  await addPasskeyCred(sx, k);
  const before = activity(X).length;
  const so = await opts();
  hook = { match: (key) => key.startsWith('passkey:use:'), run: () => dropAccount(X) }; // deleted as the passkey checks out
  const r = await verify(so.bind, await k.get(so.publicKey), '203.0.113.77');
  hook = null;
  const body = await j(r);
  check('[NoAccount] passkey sign-in, account deleted meanwhile → error gone (→ /login?error=gone), no session', body.status === 410 && body.error === 'gone' && body.next === GONE && !cookieOf(r, 'pg_session'), JSON.stringify(body));
  check('[NoAccount] …not counted as a refused passkey, no sign-in or refused line in its activity',
    ![...kv.keys()].some((key) => key.startsWith(`rl:pk:refused:${X}`)) && activity(X).length === before, String(activity(X).length - before));
}

// ------------------------------------------------------------------------------------------------ site re-confirmation code
console.log('\nre-confirmation code (site actions) shares the step-up checks');
clearLimits();
{
  const reconf = (sx: string, code: string, from = ip()) => reconfirmVerify(post('/api/account/reconfirm/verify', sx, { code }, from));
  const X = 'reconf@x.test';
  const sx = await createSession(X);
  let last = 0;
  for (let i = 0; i < 11; i++) { if (i % 5 === 0) await sendReconfirmCode(X); last = (await reconf(sx, '000000')).status; }
  check('[M1] reconfirm/verify uses the account\'s code limit (11th → 429)', last === 429, String(last));
  clearLimits();
  for (let i = 0; i < 31; i++) last = (await reconf(await createSession(`rip${i}@x.test`), '000000', '192.0.2.123')).status;
  check('[M1] reconfirm/verify is limited per IP (31st → 429)', last === 429, String(last));
  clearLimits();
  const Y = 'reconf2@x.test';
  const sy = await createSession(Y);
  for (let i = 0; i < 30; i++) await stepApi(await createSession(`sip${i}@x.test`), { action: 'verify', code: '000000' }, '192.0.2.124');
  await sendReconfirmCode(Y);
  check('[M1] …one limit per IP across the step-up and the re-confirmation', (await reconf(sy, lastCode(Y), '192.0.2.124')).status === 429);
  check('…and from another place the right code works', (await reconf(sy, lastCode(Y), '192.0.2.125')).status === 200);
}

console.log('\nmore of the same: link in the waiting browser, passkey set up, store errors');
clearLimits();
{
  const X = 'wait-gone@x.test';
  await createAccount(X);
  const req = await createSignInRequest(X);
  const token = await createMagicToken(X, req.id);
  await dropAccount(X);
  const jar = `pg_login_req=${req.nonce}`;
  const r = await linkGet(new NextRequest(SITE + '/api/auth/verify?token=' + token, { headers: { cookie: jar } }));
  const rec = await getSignInRequest(req.id);
  check('[NoAccount] link opened in the waiting browser, account gone → this tab goes to /login?error=gone', isGone(r), `${r.status} ${r.headers.get('location')}`);
  check('[NoAccount] …the sign-in request is not marked done (nothing usable left in it)', !rec || (rec.state !== 'done' && !rec.email));
  const st = await (await statusGet(new Request(SITE + '/api/auth/status', { headers: { cookie: jar + '; pg_login_done=1' } }))).json();
  check('[NoAccount] …and the waiting tab is told "gone" (it shows the notice)', st.state === 'gone', JSON.stringify(st));
  check('the waiting tab sends "gone" to the login notice', /state === 'gone'\)\s*go\('\/login\?error=gone'\)/.test(readFileSync(new URL('../app/login/check-inbox.tsx', import.meta.url), 'utf8')));
}
{
  const X = 'setup-gone@x.test';
  await createAccount(X);
  const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
  await savePending(id, { email: X, next: '/account', mode: 'setup', method: 'link', tries: 0, exp: Date.now() + 600_000 });
  const pk = (action: string, body: unknown = {}) => loginStep(new Request(SITE + '/login/mfa?passkey=' + action, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin: SITE, cookie: 'pg_signin=' + id } }));
  const o = await j(await pk('register-options'));
  const k = new SoftAuthenticator({ origin: SITE });
  const cred = await k.create(o.publicKey);
  const n = mails.length, before = activity(X).length;
  hook = { match: (key) => key === 'passkeys:' + X, run: () => dropAccount(X) }; // deleted while the passkey is stored
  const body = await j(await pk('register', { credential: cred }));
  hook = null;
  check('[NoAccount] passkey set up on the two-step page while the account is deleted → gone', body.status === 410 && body.error === 'gone' && body.next === GONE, JSON.stringify(body));
  check('[NoAccount] …the new passkey, its index and recovery codes are removed again',
    !kv.has('passkeys:' + X) && !kv.has(await credKey(cred.id)) && !kv.has('mfa:' + X) && ![...kv.keys()].some((key) => key.includes(X) && key.startsWith('mfa')));
  check('[NoAccount] …no "passkey added" mail, nothing in its activity', !mails.slice(n).some((m) => m.to === X) && activity(X).length === before);
}
{
  const X = 'kv-err@x.test';
  const { id, secret } = await pendingWithApp(X);
  const failKey = 'account:' + X;
  const realFetch = (globalThis as any).fetch;
  (globalThis as any).fetch = async (u: any, i: any) => { // the store cannot read this account right now
    const url = String(u);
    if (url.includes('/values/' + encodeURIComponent(failKey)) && (i?.method ?? 'GET') === 'GET') return new Response('err', { status: 500 });
    if (/\/d1\/database\//.test(url) && typeof i?.body === 'string' && JSON.parse(i.body).params?.[0] === failKey && /^SELECT/.test(JSON.parse(i.body).sql)) return new Response('err', { status: 500 });
    return realFetch(u, i);
  };
  let r: Response | null = null, threw = false;
  try { r = await codeForm(id, await totpAt(secret, stepOf(Date.now()))); } catch { threw = true; }
  (globalThis as any).fetch = realFetch;
  const p = await getPending(id);
  check('[NoAccount] the store fails while checking the account → 503, not "gone"', !threw && !!r && r.status === 503 && !isGone(r), threw ? 'threw' : String(r?.status));
  check('[NoAccount] …the pending sign-in is kept, no try used', !!p && p.tries === 0);
}

done();
