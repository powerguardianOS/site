// Test harness: in-memory Cloudflare KV + D1 (EU-1) + Brevo, and a real Ed25519 lease key.
// Run a test with:  npx tsx tests/<name>.test.mts      (KV_BACKEND=d1 or dual: the same test against D1)
// `kv` is the store the app reads in this mode: the KV Map (kv), or the D1 table (d1, dual) through a Map-like view.
import { createFakeD1, D1_PATH, storeFor } from './fake-d1.mjs';
process.env.KV_BACKEND ??= 'kv';
process.env.D1_DATABASE_ID = 'db';
export const kvMap = new Map<string, string>();      // Workers KV
export const kvExp = new Map<string, number>();      // its expirations (unix s), as a key listing reports them
export const d1 = createFakeD1();
export const kv = storeFor(process.env.KV_BACKEND!, kvMap, d1, kvExp) as unknown as Map<string, string>;
export const calls = { kv: 0, d1: 0 };
export const mails: { to: string; subject: string; text: string; html: string }[] = [];
export const DAY = 86_400_000;

process.env.CLOUDFLARE_KV_NAMESPACE_ID = 'ns';
process.env.CLOUDFLARE_API_TOKEN = 't';
process.env.ADMIN_EMAIL = 'admin@powerguardian.cloud';
process.env.PASSWORD_PEPPER ??= 'test-only-pepper-not-a-secret-0123456789'; // CLOUD-AUTH (tests only)

const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));
process.env.LEASE_PRIVATE_KEY = b64(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
export const PUBKEY = b64(await crypto.subtle.exportKey('raw', kp.publicKey));

(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const u = String(url);
  if (u.includes('api.brevo.com')) {
    const b = JSON.parse(init.body); mails.push({ to: b.to[0].email, subject: b.subject, text: b.textContent, html: b.htmlContent });
    return new Response('{}', { status: 201 });
  }
  const method = init.method ?? 'GET';
  if (D1_PATH.test(new URL(u).pathname)) {
    calls.d1++;
    const r = d1.handle(JSON.parse(init.body));
    return Response.json(r.json, { status: r.status });
  }
  calls.kv++;
  if (u.includes('/keys?')) {
    const prefix = new URL(u).searchParams.get('prefix') ?? '';
    return Response.json({ result: [...kvMap.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => (kvExp.has(name) ? { name, expiration: kvExp.get(name) } : { name })) });
  }
  const k = decodeURIComponent(u.match(/values\/([^?]+)/)![1]);
  if (method === 'PUT') {
    kvMap.set(k, init.body);
    const ttl = Number(new URL(u).searchParams.get('expiration_ttl') ?? 0);
    if (ttl) kvExp.set(k, Math.floor(Date.now() / 1000) + ttl); else kvExp.delete(k);
    return new Response('{}');
  }
  if (method === 'DELETE') { kvMap.delete(k); kvExp.delete(k); return new Response('{}'); }
  return kvMap.has(k) ? new Response(kvMap.get(k)!) : new Response('', { status: 404 });
};

export const put = (k: string, v: unknown) => kv.set(k, typeof v === 'string' ? v : JSON.stringify(v));
export const get = <T = any>(k: string): T | undefined => (kv.has(k) ? JSON.parse(kv.get(k)!) : undefined);

export const lic = (id: string, email: string, o: Record<string, unknown> = {}) => ({
  id, email, plan: 'pro', site_id: 's', connector_limit: 5, expires_at: null, status: 'active', notes: '',
  created_at: new Date(Date.now() - 20 * DAY).toISOString(), token: 'tok-' + id + '-' + 'a'.repeat(20), ...o,
});
export function seed(...licenses: any[]) {
  for (const l of licenses) { put('license:' + l.id, l); put('index:token:' + l.token.toLowerCase(), l.id); }
  const ids = JSON.parse(kv.get('index:all') ?? '[]'); put('index:all', [...ids, ...licenses.map((l) => l.id)]);
}

let failed = 0, passed = 0;
export function check(label: string, ok: boolean, extra = '') {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${extra ? '  → ' + extra : ''}`);
  ok ? passed++ : failed++;
}
export function done() { console.log(`\n${passed} passed, ${failed} failed`); if (failed) process.exit(1); }
