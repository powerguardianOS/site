// CLOUD-AUTH: an optional password per PowerGuardian Cloud account (Roy, 2026-11: sign in like UniFi — e-mail +
// password, then the second step). The e-mail link stays: an empty password field, "Forgot password?" and accounts
// without a password all get the link, exactly as before.
//
// Storage: KV password:<email> = { v, alg, kid, rounds, iter, salt, hash, set_at }.
//   hash = PBKDF2-SHA256 over HMAC-SHA256(pepper, password), 6 chained rounds of 100,000 iterations (600,000 in all),
//   salt = 16 random bytes per account (a new salt with every new password), 32-byte output.
//   - 600,000 is OWASP's figure for PBKDF2-SHA256. Cloudflare's WebCrypto caps one PBKDF2 call at 100,000 iterations,
//     so the work is done as 6 calls, each round's output the next round's input (salt || round number): the same
//     600,000 sequential HMACs, nothing to parallelise for an attacker. Argon2/scrypt are not in WebCrypto on the edge.
//   - pepper = its own secret, env PASSWORD_PEPPER (at least 32 characters), used as an HMAC-SHA256 key: a copy of KV
//     alone is not enough to try passwords offline. kid = the first 8 hex of sha256 of the pepper, stored with the hash.
//     Rotation: put the old value in PASSWORD_PEPPER_PREVIOUS and a new one in PASSWORD_PEPPER; hashes with the old kid
//     still verify and are re-hashed with the current pepper at their next sign-in.
//     No pepper (or a hash whose kid is no longer configured): fail closed — a server log line and 503, never a silent
//     "wrong password". The e-mail link keeps working.
//   - rounds/iter are stored with the hash too; a hash with an older setting is also re-hashed at the next sign-in.
// The password itself is never stored, logged or mailed.
//
// Nothing here tells whether an address exists or has a password: a refused sign-in costs the same work (a dummy record
// is hashed when there is none) and gets the same answer. Limits (fail closed, before any hashing): 20 tries per IP
// (IPv6 grouped per /64) and 10 per address per 15 minutes, like the code limits, and 300 FAILED tries per 15 minutes for
// all IPs together, so a spread-out attack cannot use up the Cloudflare API budget the site shares with the controllers'
// heartbeats (EU-1-RUNBOOK: 1,200 REST calls per 5 minutes). Successful sign-ins never count against it. The global count
// has no hot key: every failure writes its own key pwfail:<minute>:<random> (written once, kept 15 minutes) and the check
// is one prefix listing that counts them, so no key ever gets more than one write. Over the limit a password sign-in says
// "too many tries"; the e-mail link keeps working.
import { kvGet, kvPut, kvDel, kvList } from '@/app/lib/kv';
import { b64u, unb64u } from '@/app/lib/keys';
import { rateLimited } from '@/app/lib/ratelimit';

export const PW_ALG = 'pbkdf2-sha256';
export const PW_ROUNDS = 6;
export const PW_ITER = 100_000;          // per round (the Workers cap per call); 6 × 100,000 = 600,000
export const PW_MIN = 10;
export const PW_MAX = 128;
export const PW_IP_LIMIT = 20;
export const PW_EMAIL_LIMIT = 10;
export const PW_GLOBAL_LIMIT = 300;  // FAILED tries per 15 minutes, all IPs together
export const PW_WINDOW_S = 900;

export type PasswordRecord = { v: 1; alg: typeof PW_ALG; kid: string; rounds: number; iter: number; salt: string; hash: string; set_at: string };

// ---- pepper (env PASSWORD_PEPPER, optional PASSWORD_PEPPER_PREVIOUS); read at call time
export class PepperMissing extends Error { constructor(why: string) { super(why); this.name = 'PepperMissing'; } }
type Pepper = { kid: string; key: CryptoKey };
const pepperCache = new Map<string, Pepper>();
async function pepperOf(secret: string | undefined): Promise<Pepper | null> {
  const s = (secret ?? '').trim();
  if (s.length < 32) return null;
  const hit = pepperCache.get(s);
  if (hit) return hit;
  const kid = [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('pg password pepper kid|' + s)))].slice(0, 4).map((x) => x.toString(16).padStart(2, '0')).join('');
  const key = await crypto.subtle.importKey('raw', enc.encode(s), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const p = { kid, key }; pepperCache.set(s, p);
  return p;
}
async function currentPepper(): Promise<Pepper> {
  const p = await pepperOf(process.env.PASSWORD_PEPPER);
  if (!p) throw new PepperMissing('PASSWORD_PEPPER is not set (at least 32 characters)');
  return p;
}
// The pepper a hash was made with, or null when its key id is no longer configured.
async function pepperFor(kid: string): Promise<Pepper | null> {
  const cur = await currentPepper();
  if (kid === cur.kid) return cur;
  const prev = await pepperOf(process.env.PASSWORD_PEPPER_PREVIOUS);
  return prev && prev.kid === kid ? prev : null;
}
export function logPepperMissing(e: unknown): void {
  console.error('[password] password sign-in is off:', e instanceof Error ? e.message : 'pepper');
}

const enc = new TextEncoder();
const keyOf = (email: string) => `password:${email.trim().toLowerCase()}`;

// What a new password must be: 10 to 128 characters, not the address itself. No composition rules (NIST 800-63B):
// length is what counts, and a password manager's random string always passes.
export function passwordProblem(password: unknown, email: string): string | null {
  if (typeof password !== 'string') return 'Enter a password.';
  const n = [...password].length;
  if (n < PW_MIN) return `Use at least ${PW_MIN} characters.`;
  if (n > PW_MAX) return `Use at most ${PW_MAX} characters.`;
  if (password.trim().toLowerCase() === email.trim().toLowerCase()) return 'Do not use your email address as the password.';
  return null;
}

export async function derive(password: string, salt: Uint8Array, rounds: number, iter: number, pepper: Pepper): Promise<Uint8Array> {
  let k = new Uint8Array(await crypto.subtle.sign('HMAC', pepper.key, enc.encode(password.normalize('NFKC'))));
  for (let r = 0; r < rounds; r++) {
    const s = new Uint8Array(salt.length + 1); s.set(salt); s[salt.length] = r;
    const base = await crypto.subtle.importKey('raw', k as BufferSource, 'PBKDF2', false, ['deriveBits']);
    k = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: s as BufferSource, iterations: iter }, base, 256));
  }
  return k;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// Throws PepperMissing when PASSWORD_PEPPER is not configured.
export async function hashPassword(password: string, now = Date.now()): Promise<PasswordRecord> {
  const pep = await currentPepper();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { v: 1, alg: PW_ALG, kid: pep.kid, rounds: PW_ROUNDS, iter: PW_ITER, salt: b64u(salt), hash: b64u(await derive(password, salt, PW_ROUNDS, PW_ITER, pep)), set_at: new Date(now).toISOString() };
}

// A fixed salt to hash against when the address has none: the same work, never a match.
const DUMMY_SALT = 'cGctZHVtbXktc2FsdC0x';

// Always derives once (against a dummy when rec is null, or when its pepper's key id is no longer configured: that is
// logged and answered like a wrong password, so it says nothing about the address). ok only for the record's own
// password; rehash when the hash uses an older pepper or setting. Throws PepperMissing only when PASSWORD_PEPPER itself
// is missing (the same for everyone; callers answer 503).
export async function checkPassword(rec: PasswordRecord | null, password: string): Promise<{ ok: boolean; rehash: boolean }> {
  const cur = await currentPepper();
  let pep: Pepper | null = rec ? await pepperFor(rec.kid) : cur;
  if (rec && !pep) {
    console.error(`[password] a hash uses pepper key id ${rec.kid}, which is not configured (PASSWORD_PEPPER_PREVIOUS?); refused like a wrong password`);
    rec = null; pep = cur;
  }
  const r = rec ?? { salt: DUMMY_SALT, rounds: PW_ROUNDS, iter: PW_ITER, hash: '' };
  let got: Uint8Array;
  try { got = await derive(password, unb64u(r.salt), r.rounds, r.iter, pep!); } catch { return { ok: false, rehash: false }; }
  const ok = rec !== null && same(got, unb64u(r.hash));
  return { ok, rehash: ok && (rec!.kid !== cur.kid || rec!.rounds !== PW_ROUNDS || rec!.iter !== PW_ITER) };
}

export async function getPassword(email: string): Promise<PasswordRecord | null> {
  const raw = await kvGet(keyOf(email));
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as PasswordRecord;
    return r && r.alg === PW_ALG && typeof r.kid === 'string' && typeof r.salt === 'string' && typeof r.hash === 'string' && r.rounds > 0 && r.iter > 0 ? r : null;
  } catch { return null; }
}
export async function setPassword(email: string, password: string, now = Date.now(), keepSetAt?: string): Promise<PasswordRecord> {
  const rec = await hashPassword(password, now);
  const out = keepSetAt ? { ...rec, set_at: keepSetAt } : rec;
  await kvPut(keyOf(email), JSON.stringify(out));
  return out;
}
export const deletePassword = (email: string) => kvDel(keyOf(email));

// The re-hash after a sign-in (current pepper / setting): read again right before writing and only write when the
// stored hash is still the one that was checked, so a password changed meanwhile on the account page is never undone.
export async function rehashIfUnchanged(email: string, password: string, checked: PasswordRecord): Promise<boolean> {
  const fresh = await hashPassword(password);
  const now = await getPassword(email);
  if (!now || now.set_at !== checked.set_at || now.hash !== checked.hash) return false;
  await kvPut(keyOf(email), JSON.stringify({ ...fresh, set_at: checked.set_at }));
  return true;
}

// IPv6 addresses are grouped per /64 (one customer line usually gets a whole /64); IPv4 stays as it is.
export function ipBucket(ip: string): string {
  if (!ip.includes(':')) return ip;
  const clean = ip.toLowerCase().split('%')[0];
  const [head, tail = ''] = clean.split('::');
  const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
  const full = clean.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return full.slice(0, 4).map((h) => (parseInt(h || '0', 16) || 0).toString(16)).join(':') + '::/64';
}

// Per IP (/64 for IPv6), per address, then the failed tries of everyone together, before any hashing (also bounds the
// CPU cost). Throws when KV fails.
export async function passwordTriesExceeded(ip: string, email: string): Promise<boolean> {
  return (await rateLimited(`pw:ip:${ipBucket(ip)}`, PW_IP_LIMIT, PW_WINDOW_S, true))
    || (await rateLimited(`pw:email:${email.trim().toLowerCase()}`, PW_EMAIL_LIMIT, PW_WINDOW_S, true))
    || (await globalFailures()) >= PW_GLOBAL_LIMIT;
}
const FAIL_PREFIX = 'pwfail:';
export async function globalFailures(): Promise<number> {
  return (await kvList(FAIL_PREFIX, PW_GLOBAL_LIMIT + 1)).length;
}
// One failed try: its own key (written once, never a hot key), gone after the window.
export async function countFailure(now = Date.now()): Promise<void> {
  const r = [...crypto.getRandomValues(new Uint8Array(6))].map((x) => x.toString(16).padStart(2, '0')).join('');
  await kvPut(`${FAIL_PREFIX}${Math.floor(now / 60_000)}:${r}`, '1', PW_WINDOW_S);
}

// "ro••••ma@gmail.com": enough for the owner to recognise on the two-step page (they already gave the password).
export function maskForStep(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '••••';
  const local = email.slice(0, at), domain = email.slice(at);
  return (local.length <= 4 ? local[0] + '••••' : local.slice(0, 2) + '••••' + local.slice(-2)) + domain;
}
