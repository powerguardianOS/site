// CONSOLE-TTL: the relay asks whether a console in use may go on: only while the cloud session it was opened from is still
// signed in and the site is still on that account. Run: npx tsx tests/console-ttl.test.mts
import { kv, seed, put, lic, check, done, DAY } from './harness.mts';
import { createSession, deleteSession, getSessionInfo, revokeOtherSessions, sessionAlive } from '../app/lib/session.ts';

process.env.RELAY_MINT_SECRET = 'shh-relay';
const bodies: any[] = [];
const kvFetch = (globalThis as any).fetch;
let kvDown = false;
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  if (String(url).startsWith('https://relay.powerguardian.cloud/mint/')) { bodies.push(JSON.parse(init.body)); return Response.json({ token: 'sub.tok' }); }
  if (kvDown) throw new Error('kv down');
  return kvFetch(url, init);
};
const { POST: validate } = await import('../app/api/relay/validate/route.ts');
const { GET: reopen } = await import('../app/console/reopen/route.ts');
const { GET: open } = await import('../app/console/open/route.ts');
const { POST: portal } = await import('../app/api/account/relay-session/route.ts');
const { siteLabel } = await import('../app/lib/relay-mint.ts');
const { createSwitchTicket } = await import('../app/lib/console-switch.ts');

seed(lic('S1', 'acme@test', { plan: 'pro' }), lic('S2', 'other@test', { plan: 'pro' }), lic('S3', 'acme@test', { plan: 'basic' }));
const ask = async (b: any, secret = 'shh-relay') => {
  const r = await validate(new Request('http://x/api/relay/validate', { method: 'POST', headers: { 'X-Mint-Secret': secret }, body: JSON.stringify(b) }) as any);
  return { status: r.status, ...(await r.json()) } as any;
};
const s = await createSession('Acme@test'); const h = (await getSessionInfo(s))!.h!;
const q = { license_id: 'S1', actor: 'acme@test', session: h };
const yes = (r: any) => r.status === 200 && r.console === true && r.valid === true;
const no = (r: any) => r.status === 200 && r.console === true && r.valid === false;

console.log('every way in gives the relay the session hash, never the session itself');
const cookie = { cookie: 'pg_session=' + encodeURIComponent(s) };
await portal(new Request('https://powerguardian.cloud/x', { method: 'POST', headers: cookie, body: JSON.stringify({ license_id: 'S1' }) }));
await reopen(new Request(`https://powerguardian.cloud/console/reopen?site=${await siteLabel('S1')}&path=/`, { headers: cookie }));
await open(new Request('https://powerguardian.cloud/console/open?t=' + await createSwitchTicket('S1', 'acme@test'), { headers: cookie }));
check('Open Console, reopen and the site switcher', bodies.length === 3 && bodies.every((b) => b.session === h && b.ttl_seconds === 600 && b.scope === 'customer'), JSON.stringify(bodies));
check('…the id is not in it', !JSON.stringify(bodies).includes(s.split('.')[1]));

console.log('\nmay this console go on?');
check('signed in, own site: yes', yes(await ask(q)));
check('wrong secret: 401', (await ask(q, 'nope')).status === 401);
check('another account\'s site: no', no(await ask({ ...q, license_id: 'S2' })));
check('another account with this session: no', no(await ask({ license_id: 'S2', actor: 'other@test', session: h })));
check('a plan without the remote console: no', no(await ask({ ...q, license_id: 'S3' })));
check('unknown or malformed: no', no(await ask({ ...q, session: 'f'.repeat(64) })) && no(await ask({ ...q, session: 5 })) && no(await ask({ ...q, session: null })) && no(await ask({ session: h })) && no(await ask({ ...q, session: '../x' })));
check('a controller token question is answered as before', await (async () => { const r = await ask({ token: 'z'.repeat(32) }); return r.valid === false && r.console === undefined; })());
check('an expired session: no', !(await sessionAlive(h, 'acme@test', Date.now() + DAY + 1000)));
kvDown = true; const d = await ask(q); kvDown = false;
check('storage down: 503, not a no', d.status === 503 && d.valid === undefined, JSON.stringify(d));
put('license:S1', JSON.stringify(lic('S1', 'acme@test', { plan: 'pro', status: 'revoked' })));
check('the licence was revoked: no', no(await ask(q)));
seed(lic('S1', 'acme@test', { plan: 'pro' }));
check('…and yes again once it is back', yes(await ask(q)));
const s2 = await createSession('acme@test');
await revokeOtherSessions('acme@test', (await getSessionInfo(s2))!.h!);
check('signed out from another device: no', no(await ask(q)));
const h2 = (await getSessionInfo(s2))!.h!;
check('…the other session goes on', yes(await ask({ ...q, session: h2 })));
await deleteSession(s2);
check('signed out in this browser: no', no(await ask({ ...q, session: h2 })));
void kv;
done();
