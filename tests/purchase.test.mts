import { get, seed, lic, check, done, DAY, kv, mails } from './harness.mts';

process.env.PAYPAL_CLIENT_ID = 'id'; process.env.PAYPAL_CLIENT_SECRET = 's';
// A tiny fake PayPal on top of the harness' KV/Brevo fetch.
const orders = new Map<string, any>();
let captures = 0;
let strict = false, paypalDown = false; // strict: PayPal refuses a second capture of one order, as it does for real
let captureStatus = 'COMPLETED'; // what PayPal says about the capture itself (PENDING, DECLINED, REFUNDED…)
let declined = false, dropAfterCapture = false; // declined: a clean 422 (card refused); drop: PayPal captured, the answer never arrived
const base = globalThis.fetch;
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const u = String(url);
  if (!u.includes('paypal.com')) return base(url, init);
  if (u.includes('/oauth2/token')) return Response.json({ access_token: 'tok' });
  const m = u.match(/orders\/([^/]+)(\/capture)?$/)!;
  const o = orders.get(decodeURIComponent(m[1]));
  if (!o) return Response.json({});
  if (m[2] && paypalDown) return new Response('{}', { status: 503 });
  if (m[2] && declined) return Response.json({ name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'INSTRUMENT_DECLINED' }] }, { status: 422 });
  if (m[2] && strict && o.status === 'COMPLETED') return Response.json({ name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }, { status: 422 });
  if (m[2]) { captures++; o.status = 'COMPLETED'; o.purchase_units[0].payments = { captures: [{ status: captureStatus, custom_id: o.purchase_units[0].custom_id, amount: o.purchase_units[0].amount }] }; }
  if (m[2] && dropAfterCapture) throw new TypeError('fetch failed');
  return Response.json(o);
};
const order = (id: string, custom_id: string, value: string, status = 'APPROVED', payer = 'cust@x.nl') =>
  orders.set(id, { status, payer: { email_address: payer }, purchase_units: [{ custom_id, amount: { currency_code: 'EUR', value } }] });
// An order PayPal already captured (paid), as GET /v2/checkout/orders/<id> then shows it.
const paidOrder = (id: string, custom_id: string, value: string, payer = 'cust@x.nl', status = 'COMPLETED') => {
  order(id, custom_id, value, 'COMPLETED', payer);
  const u = orders.get(id).purchase_units[0]; u.payments = { captures: [{ status, custom_id, amount: u.amount }] };
};
const ATOMIC = process.env.KV_BACKEND !== 'kv'; // the recovery of a lost capture answer needs D1's atomic claim

const { fulfilPurchase, parseCustomId } = await import('../app/lib/purchase.ts');
const { PRICING, priceOf, yearEnd, isPeriod } = await import('../app/lib/pricing.ts');
const { POST: createOrder } = await import('../app/api/paypal/create-order/route.ts');
const { POST: captureOrder } = await import('../app/api/paypal/capture-order/route.ts');

// An existing customer on the OLD price (bought before this price table): nothing below may touch this licence.
const OLD = lic('site1', 'cust@x.nl', { plan: 'home', connector_limit: 1, expires_at: new Date(Date.now() + 100 * DAY).toISOString(), notes: 'paypal:OLD-ORDER' });
seed(OLD, lic('sub9', 'old@x.nl', { plan: 'pro', notes: 'paypal-sub:I-OLD' }));
const before9 = JSON.stringify(get('license:sub9'));
const months = (iso: string) => { const a = new Date(), b = new Date(iso); return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth(); };

console.log('price table');
check('new prices, yearly only: Home €49/year, Pro €149/year, extra connector €25/year',
  priceOf('home', 'year') === 49 && priceOf('pro', 'year') === 149 && priceOf('addon_connector', 'year') === 25);
check('there is no monthly price (yearly only at launch)', !isPeriod('month') && Object.values(PRICING).every((p) => !('month' in p)));
check('connectors per plan unchanged: Home 1, Pro 5', PRICING.home.connectors === 1 && PRICING.pro.connectors === 5);
check('12 months after 29 February 2028 is 28 February 2029', yearEnd(Date.UTC(2028, 1, 29, 12)).startsWith('2029-02-28'));
check('12 months after 31 January 2027 is 31 January 2028', yearEnd(Date.UTC(2027, 0, 31, 12)).startsWith('2028-01-31'));

console.log('order');
check('custom_id is parsed: plan, period, and a site only for add-ons',
  parseCustomId('home/year')?.period === 'year' && parseCustomId('pro/year')?.plan === 'pro' &&
  parseCustomId('addon_connector/year:site1')?.parent === 'site1' && parseCustomId('pro/month') === null &&
  parseCustomId('addon_connector/year') === null && parseCustomId('pro/year:site1') === null && parseCustomId('lifetime/year') === null &&
  parseCustomId('home/week') === null && parseCustomId('home/year/x') === null && parseCustomId('toString/year') === null);
check('an order from before this price table (no period, old price) is not understood', parseCustomId('home') === null);

const sent: any[] = [];
const base2 = globalThis.fetch;
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  if (String(url).endsWith('/v2/checkout/orders')) { sent.push(JSON.parse(init.body)); return Response.json({ id: 'NEW' }); }
  return base2(url, init);
};
const capture = (orderID: string) => captureOrder(new Request('http://x/api/paypal/capture-order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderID }) }) as any);
const mk = (b: unknown) => createOrder(new Request('http://x/api/paypal/create-order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }) as any);
console.log('checkout switch (closed unless CHECKOUT_OPEN=1)');
order('c1', 'home/year', '49.00');
for (const v of [undefined, '', '0', 'true', 'yes', ' 1']) {
  if (v === undefined) delete process.env.CHECKOUT_OPEN; else process.env.CHECKOUT_OPEN = v;
  const a = await mk({ plan: 'home', period: 'year' }), c = await capture('c1');
  check(`CHECKOUT_OPEN=${JSON.stringify(v)}: create and capture → 403 checkout_closed`,
    a.status === 403 && (await a.json()).error === 'checkout_closed' && c.status === 403 && (await c.json()).error === 'checkout_closed');
}
check('…closed: no PayPal order made, nothing captured, no licence', sent.length === 0 && captures === 0 && orders.get('c1').status === 'APPROVED' && !get('license:x'));
process.env.CHECKOUT_OPEN = '1';

await mk({ plan: 'home', period: 'year', amount: '0.01' });
await mk({ plan: 'pro', period: 'year', value: '1.00' });
await mk({ plan: 'home' });
check('create-order charges OUR price, whatever amount the browser sends',
  sent[0]?.purchase_units[0].amount.value === '49.00' && sent[1]?.purchase_units[0].amount.value === '149.00');
check('create-order writes plan and period into the order', sent[0]?.purchase_units[0].custom_id === 'home/year' && sent[1]?.purchase_units[0].custom_id === 'pro/year');
check('no period given: yearly', sent[2]?.purchase_units[0].custom_id === 'home/year' && sent[2]?.purchase_units[0].amount.value === '49.00');
check('monthly is refused (yearly only): 400, no PayPal order', (await mk({ plan: 'pro', period: 'month' })).status === 400 && (await mk({ plan: 'home', period: 'month' })).status === 400 && sent.length === 3);
check('an unknown period or plan is refused', (await mk({ plan: 'home', period: 'week' })).status === 400 && (await mk({ plan: 'founder', period: 'year' })).status === 400 && sent.length === 3);

console.log('purchase');
order('y1', 'home/year', '49.00');
const r1 = await fulfilPurchase('y1') as any;
const l1 = get('license:' + r1.license_id);
check('Home yearly at €49: a Home licence (1 connector) that runs 12 months', r1.ok && l1.plan === 'home' && l1.connector_limit === 1 && months(l1.expires_at) === 12, l1?.expires_at);

order('y2', 'pro/year', '149.00');
const r2 = await fulfilPurchase('y2') as any;
const l2 = get('license:' + r2.license_id);
check('Pro yearly at €149: a Pro licence (5 connectors) that runs 12 months', r2.ok && l2.plan === 'pro' && l2.connector_limit === 5 && months(l2.expires_at) === 12, l2?.expires_at);

order('m1', 'pro/month', '14.99');
check('a monthly order (not sold) is refused before capture', (await fulfilPurchase('m1') as any).error === 'unknown_order');

order('t1', 'pro/year', '14.99');
check('tampered: Pro yearly paid at a lower price is refused', (await fulfilPurchase('t1') as any).error === 'amount_mismatch');
order('t2', 'home/year', '25.00');
check('tampered: Home yearly at the OLD price (€25) is refused', (await fulfilPurchase('t2') as any).error === 'amount_mismatch');
order('t3', 'addon_connector/year:site1', '2.99');
check('tampered: an add-on at the OLD monthly price (€2.99) is refused', (await fulfilPurchase('t3') as any).error === 'amount_mismatch');
order('t4', 'home/year', '149.00');
check('paying the Pro price on a Home order is refused (exact match only)', (await fulfilPurchase('t4') as any).error === 'amount_mismatch');
order('t5', 'home', '25.00');
check('a legacy order without a period is refused', (await fulfilPurchase('t5') as any).error === 'unknown_order');
const captured = captures;
check('a refused price is never captured (no money taken)', ['m1', 't1', 't2', 't3', 't4', 't5'].every((id) => orders.get(id).status === 'APPROVED') && captured === 2);
check('an unapproved order is refused', (await fulfilPurchase('nope') as any).error === 'order_not_approved');
order('u1', 'whatever/year', '49.00');
check('an unknown plan in the order is refused', (await fulfilPurchase('u1') as any).error === 'unknown_order');
order('y1', 'home/year', '49.00');
check('…an order is fulfilled once, even if PayPal still reports it as approved', (await fulfilPurchase('y1') as any).error === 'already_fulfilled' && captures === captured);

order('a1', 'addon_connector/year:site1', '25.00');
const r5 = await fulfilPurchase('a1', 'cust@x.nl') as any;
const add = get('license:' + r5.license_id);
check('an add-on order creates a licence that points at the site (parent_id) and runs 12 months', r5.ok && add.plan === 'addon_connector' && add.parent_id === 'site1' && months(add.expires_at) === 12);
check('the site licence lists the add-on', get('license:site1').addon_ids.includes(r5.license_id));
order('a2', 'addon_connector/year:ghost', '25.00');
let capBefore = captures;
check('an add-on for a site that does not exist is refused BEFORE capture (no money taken)', (await fulfilPurchase('a2', 'cust@x.nl') as any).error === 'parent_not_found' && captures === capBefore && orders.get('a2').status === 'APPROVED');
order('a3', 'addon_connector/year:site1', '5.00');
check('an add-on at the wrong price is refused', (await fulfilPurchase('a3', 'cust@x.nl') as any).error === 'amount_mismatch');
seed(lic('evesite', 'eve@x.nl', { plan: 'pro' }), lic('revsite', 'cust@x.nl', { plan: 'pro', status: 'revoked' }), lic('unlim', 'cust@x.nl', { plan: 'founder', connector_limit: 0 }));
order('a4', 'addon_connector/year:evesite', '25.00');
check('an add-on for ANOTHER customer\'s site is refused before capture', (await fulfilPurchase('a4', 'cust@x.nl') as any).error === 'parent_not_found' && captures === capBefore && orders.get('a4').status === 'APPROVED');
order('a5', 'addon_connector/year:site1', '25.00');
check('an add-on without a signed-in buyer is refused before capture', (await fulfilPurchase('a5') as any).error === 'parent_not_found' && captures === capBefore);
order('a6', 'addon_connector/year:revsite', '25.00');
check('an add-on for a revoked site is refused before capture', (await fulfilPurchase('a6', 'cust@x.nl') as any).error === 'parent_revoked' && captures === capBefore);
order('a7', 'addon_connector/year:unlim', '25.00');
check('an add-on for a site with unlimited connectors is refused before capture', (await fulfilPurchase('a7', 'cust@x.nl') as any).error === 'unlimited' && captures === capBefore);

const { createSession } = await import('../app/lib/session.ts');
const custS = await createSession('cust@x.nl');
order('a8', 'addon_connector/year:site1', '25.00');
const viaRoute = await captureOrder(new Request('http://x/api/paypal/capture-order', { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'pg_session=' + custS }, body: JSON.stringify({ orderID: 'a8' }) }) as any);
order('a9', 'addon_connector/year:site1', '25.00');
check('capture-order takes the buyer from the session: the owner signed in → add-on; without a session → refused, not captured',
  viaRoute.status === 200 && (await capture('a9')).status === 404 && orders.get('a9').status === 'APPROVED');

console.log('the same order captured twice at the same time (double click, two tabs, a retry)');
const licencesOf = (id: string) => [...kv.keys()].filter((k) => k.startsWith('license:')).map((k) => JSON.parse(kv.get(k)!)).filter((l: any) => l.notes === 'paypal:' + id);
order('race1', 'pro/year', '149.00');
const purchaseMails = () => mails.filter((m) => m.subject === 'Your PowerGuardian purchase is active').length;
const mailsBefore = purchaseMails();
const [ra, rb] = await Promise.all([capture('race1'), capture('race1')]);
const both = [await ra.json(), await rb.json()];
check('two capture-order requests at once → one licence, the other 409 (in_progress / already_fulfilled)',
  licencesOf('race1').length === 1 && both.filter((b) => b.ok).length === 1 && both.some((b) => b.error === 'already_fulfilled' || b.error === 'in_progress'), JSON.stringify(both));
check('…and one purchase mail', purchaseMails() === mailsBefore + 1, String(purchaseMails() - mailsBefore));
order('race2', 'home/year', '49.00');
const five = await Promise.all([1, 2, 3, 4, 5].map(() => fulfilPurchase('race2')));
check('five at once → still one licence', licencesOf('race2').length === 1 && five.filter((x) => x.ok).length === 1);
// PayPal itself refuses a second capture (422 ORDER_ALREADY_CAPTURED): also then never a second licence.
strict = true;
order('race3', 'pro/year', '149.00');
const three = await Promise.all([1, 2, 3].map(() => fulfilPurchase('race3')));
check('PayPal refusing the second capture: one licence, the others refused', licencesOf('race3').length === 1 && three.filter((x) => x.ok).length === 1);
strict = false;
// A capture PayPal refused cleanly (422, card declined) frees the order: the customer's retry still gets the licence.
order('race4', 'home/year', '49.00');
declined = true;
const down = await fulfilPurchase('race4');
declined = false;
const retry = await fulfilPurchase('race4');
check('a declined capture frees the order: the retry is fulfilled once', !down.ok && (down as any).error === 'payment_not_completed' && retry.ok && licencesOf('race4').length === 1, JSON.stringify([down, retry]));
check('…after which it is already_fulfilled', (await fulfilPurchase('race4') as any).error === 'already_fulfilled');

console.log(`the capture itself must be COMPLETED (not PENDING, DECLINED, REFUNDED…)`);
const licencesOf2 = (id: string) => [...kv.keys()].filter((k) => k.startsWith('license:')).map((k) => JSON.parse(kv.get(k)!)).filter((l: any) => l.notes === 'paypal:' + id);
for (const st of ['PENDING', 'DECLINED', 'REFUNDED', 'PARTIALLY_REFUNDED', 'FAILED', '']) {
  captureStatus = st;
  order('cs-' + st, 'home/year', '49.00');
  const x = await fulfilPurchase('cs-' + st);
  check(`order COMPLETED but its capture ${st || '(no status)'} → no licence`, !x.ok && licencesOf2('cs-' + st).length === 0, JSON.stringify(x));
}
captureStatus = 'COMPLETED';

console.log(`\na lost capture answer (${ATOMIC ? 'D1: recovered' : 'KV only: refused, no atomic claim'})`);
const claimOf = (id: string) => kv.get('paypal:claim:' + id);
order('drop1', 'pro/year', '149.00');
dropAfterCapture = true;
capBefore = captures;
const dropped = await fulfilPurchase('drop1').catch((e) => ({ ok: false, status: 0, error: 'threw:' + e.message }));
dropAfterCapture = false;
check('the answer to the capture is lost (PayPal did capture): no licence yet, the claim stays (uncertain)', !dropped.ok && captures === capBefore + 1 && licencesOf('drop1').length === 0 && /^uncertain/.test(claimOf('drop1') ?? ''), JSON.stringify(dropped) + ' ' + claimOf('drop1'));
const again = await Promise.all([fulfilPurchase('drop1'), fulfilPurchase('drop1')]);
if (ATOMIC) {
  check('two retries at once: PayPal says COMPLETED → exactly one licence from our own claimed order, never a second capture',
    again.filter((x) => x.ok).length === 1 && licencesOf('drop1').length === 1 && captures === capBefore + 1, JSON.stringify(again));
  const got = get('license:' + (again.find((x) => x.ok) as any)?.license_id);
  check('…for the payer, Pro', got?.email === 'cust@x.nl' && got?.plan === 'pro');
  check('…the claim now says fulfilled, and a further retry is already_fulfilled', claimOf('drop1') === 'fulfilled' && (await fulfilPurchase('drop1') as any).error === 'already_fulfilled');
} else {
  check('KV only: the retry is refused (409), no licence, no second capture', again.every((x) => !x.ok && (x as any).status === 409) && licencesOf('drop1').length === 0 && captures === capBefore + 1, JSON.stringify(again));
}
// PayPal 5xx on capture: it may have captured. Same as a lost answer: the claim stays.
order('drop2', 'home/year', '49.00');
paypalDown = true;
const five0 = await fulfilPurchase('drop2').catch((e) => ({ ok: false, error: 'threw:' + e.message }));
paypalDown = false;
check('PayPal answering 5xx to the capture: the claim stays (it may have been captured)', !five0.ok && /^uncertain/.test(claimOf('drop2') ?? ''));
// A fresh claim of another request is respected (it may still be capturing): in_progress, nothing taken over.
order('busy1', 'home/year', '49.00');
kv.set('paypal:claim:busy1', `pending:${Date.now()}:abc`);
check('a fresh claim of another request → 409 in_progress, no capture', (await fulfilPurchase('busy1') as any).error === 'in_progress' && orders.get('busy1').status === 'APPROVED');
// A crashed attempt's claim (older than any request can run) is taken over on D1; the order is captured normally.
kv.set('paypal:claim:busy1', `pending:${Date.now() - 10 * 60_000}:abc`);
const takeover = await fulfilPurchase('busy1');
check(ATOMIC ? 'a stale claim (crashed attempt) is taken over: captured once, one licence' : 'KV only: a stale claim is not taken over (409)',
  ATOMIC ? takeover.ok && licencesOf('busy1').length === 1 : !takeover.ok && licencesOf('busy1').length === 0, JSON.stringify(takeover));

console.log('\nan order this site never claimed, already COMPLETED at PayPal: refused, nothing told');
paidOrder('paid1', 'home/year', '49.00', 'secret.payer@x.nl');
capBefore = captures;
const unk = await fulfilPurchase('paid1');
check('unknown COMPLETED order → 409, no licence, no capture', !unk.ok && (unk as any).status === 409 && licencesOf('paid1').length === 0 && captures === capBefore);
const unkRoute = await (await capture('paid1')).text();
check('…and capture-order does not reveal the payer\'s address', !unkRoute.includes('secret.payer'));
// Our own uncertain claim, but PayPal's capture is not COMPLETED (refunded meanwhile): no licence.
paidOrder('paid2', 'home/year', '49.00', 'cust@x.nl', 'REFUNDED');
kv.set('paypal:claim:paid2', `uncertain:${Date.now()}`);
check('our uncertain claim but the capture was REFUNDED → no licence', !(await fulfilPurchase('paid2')).ok && licencesOf('paid2').length === 0);
paidOrder('paid3', 'home/year', '25.00');
kv.set('paypal:claim:paid3', `uncertain:${Date.now()}`);
check('our uncertain claim but not our price → no licence', !(await fulfilPurchase('paid3')).ok && licencesOf('paid3').length === 0);
paidOrder('paid4', 'addon_connector/year:evesite', '25.00');
kv.set('paypal:claim:paid4', `uncertain:${Date.now()}`);
check('our uncertain claim, an add-on for a site not of the buyer → no licence', (await fulfilPurchase('paid4', 'cust@x.nl') as any).error === 'parent_not_found' && licencesOf('paid4').length === 0);
// The licence of a fulfilled order is gone (account deleted): the paid order never makes a new one.
order('paid5', 'home/year', '49.00');
const p5 = await fulfilPurchase('paid5') as any;
kv.delete('license:' + p5.license_id);
check('a fulfilled order whose licence was deleted later is not fulfilled again', (await fulfilPurchase('paid5') as any).error === 'already_fulfilled' && licencesOf('paid5').length === 0);

console.log('\nthe fulfilled marker cannot be written: the buyer still gets the licence and the mail');
order('mark1', 'home/year', '49.00');
const realFetch = globalThis.fetch;
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const u = decodeURIComponent(String(url));
  const body = typeof init.body === 'string' ? init.body : '';
  if ((init.method === 'PUT' && u.includes('/values/paypal:claim:mark1') && body === 'fulfilled') || (body.includes('paypal:claim:mark1') && body.includes('"fulfilled"'))) return new Response('{}', { status: 500 });
  return realFetch(url, init);
};
const mailsAt = mails.length;
const markRes = await capture('mark1');
(globalThis as any).fetch = realFetch;
check('200 ok, one licence, the purchase mail went out', markRes.status === 200 && licencesOf('mark1').length === 1 && mails.slice(mailsAt).some((m) => m.subject === 'Your PowerGuardian purchase is active'));
check('…the marker failure is in the audit log', [...kv.entries()].some(([k, v]) => k.startsWith('audit:') && JSON.parse(v).action === 'paypal.marker_failed' && JSON.parse(v).detail.includes('mark1')));
check('…and the licence notes still block a second one', (await fulfilPurchase('mark1') as any).error === 'already_fulfilled' && licencesOf('mark1').length === 1);

console.log('existing customers keep their deal');
const now1 = get('license:site1');
check('the existing licence keeps plan, connectors, end date and order (only the add-on link was added)',
  now1.plan === OLD.plan && now1.connector_limit === OLD.connector_limit && now1.expires_at === OLD.expires_at && now1.notes === OLD.notes && now1.status === 'active' && now1.token === OLD.token);
check('another customer\'s old-price subscription licence is untouched by new purchases', JSON.stringify(get('license:sub9')) === before9);
done();
