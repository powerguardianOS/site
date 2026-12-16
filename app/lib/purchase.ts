import { getPayPalOrder, capturePayPalOrder } from '@/app/lib/paypal';
import { PRICING, isPeriod, isPricedPlan, priceOf, yearEnd } from '@/app/lib/pricing';
import type { Period, PricedPlan } from '@/app/lib/pricing';
import { createLicense, getLicenses } from '@/app/lib/license-db';
import { addonParentProblem, createAddon } from '@/app/lib/addons';
import { kvAtomic, kvClaim, kvDel, kvGet, kvPut, kvSwap } from '@/app/lib/kv';
import { logAudit } from '@/app/lib/audit';

export type Purchase =
  | { ok: true; email: string; plan: PricedPlan; period: Period; expires_at: string; license_id: string }
  | { ok: false; status: number; error: string };

const fail = (status: number, error: string): Purchase => ({ ok: false, status, error });

// "plan/period" or "plan/period:parentLicenseId" — written by create-order, read back here. An order without a period
// (made before this price table) or with a period we do not sell is refused before anything is captured.
export function parseCustomId(v: string): { plan: PricedPlan; period: Period; parent: string } | null {
  const i = v.indexOf(':');
  const head = i < 0 ? v : v.slice(0, i), parent = i < 0 ? '' : v.slice(i + 1);
  const [plan, period, extra] = head.split('/');
  if (!isPricedPlan(plan) || !isPeriod(period) || extra !== undefined) return null;
  if (plan === 'addon_connector' ? !parent : !!parent) return null;
  return { plan, period, parent };
}

// Fulfil a PayPal order. The plan, the add-on's site and the price all come from PayPal's own record of the order
// (set by create-order on the server) — nothing the browser sends decides what gets created. buyer: the signed-in
// account, needed for an add-on (it must own the site). Paid means: the order AND its capture are COMPLETED.
//
// One licence per order, also with parallel requests and lost answers. The order's claim (paypal:claim:<order>):
//   absent               → free: whoever claims it (kvClaim) captures and fulfils. An order that is already COMPLETED
//                          at PayPal but was never claimed here is refused (it is not ours to fulfil, and nothing
//                          about it is told back);
//   pending:<ms>:<rand>  → a request is on it (in_progress). Older than STALE_MS it crashed: taken over (kvSwap);
//   uncertain:<ms>       → our capture may have gone through (5xx, dropped connection, unreadable answer, a capture not
//                          COMPLETED yet): a retry takes it over and, when PayPal shows the order and its capture
//                          COMPLETED, fulfils it from PayPal's record without capturing again;
//   fulfilled            → done for good (also after its licence was deleted with an account): already_fulfilled.
// Taking over needs an atomic swap (D1: KV_BACKEND d1 or dual); on KV alone a held claim is simply refused.
// A capture PayPal clearly refused frees the claim at once.
export const CLAIM_TTL_S = 7 * 86_400;
export const STALE_MS = 120_000; // longer than any request runs on the edge
const FULFILLED = 'fulfilled';
const rand = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, '0')).join('');
const isStale = (v: string, now: number) => v.startsWith('uncertain:') || (v.startsWith('pending:') && now - Number(v.split(':')[1]) > STALE_MS);

export async function fulfilPurchase(orderID: string, buyer?: string | null): Promise<Purchase> {
  const order = await getPayPalOrder(orderID);
  if (order.status !== 'APPROVED' && order.status !== 'COMPLETED') return fail(409, 'order_not_approved');
  const what = parseCustomId(order.custom_id);
  if (!what) return fail(400, 'unknown_order');
  // The price comes from OUR table for this plan and period; the amount on the order must match it exactly.
  const price = priceOf(what.plan, what.period);
  if (order.currency !== 'EUR' || Number(order.amount) !== price) return fail(400, 'amount_mismatch');

  const claim = `paypal:claim:${orderID}`;
  const all = await getLicenses();
  const current = await kvGet(claim);
  if (current === FULFILLED || all.some((l) => l.notes === `paypal:${orderID}`)) return fail(409, 'already_fulfilled');
  if (current === null && order.status === 'COMPLETED') return fail(409, 'order_not_approved'); // never claimed here
  // An add-on goes to a site of the signed-in buyer that can take one: checked before any money is taken.
  if (what.plan === 'addon_connector') {
    const parent = all.find((l) => l.id === what.parent);
    const problem = addonParentProblem(parent && buyer && parent.email.toLowerCase() === buyer.toLowerCase() ? parent : undefined);
    if (problem) return fail(problem.status, problem.error);
  }
  const now = Date.now();
  const mine = `pending:${now}:${rand()}`;
  const held = current === null ? await kvClaim(claim, CLAIM_TTL_S, mine)
    : isStale(current, now) && kvAtomic() ? await kvSwap(claim, current, mine, CLAIM_TTL_S)
    : false;
  if (!held) return fail(409, 'in_progress');
  const uncertain = () => kvPut(claim, `uncertain:${Date.now()}`, CLAIM_TTL_S).catch(() => {});

  let paid = order; // COMPLETED: our earlier capture went through but its answer was lost; PayPal's record says what
  if (order.status === 'APPROVED') {
    try {
      paid = await capturePayPalOrder(orderID);
    } catch {
      await uncertain();
      return fail(502, 'capture_uncertain');
    }
    if (paid.status !== 'COMPLETED') {
      await kvDel(claim).catch(() => {});
      return fail(402, 'payment_not_completed');
    }
  }
  if (paid.capture_status !== 'COMPLETED') { await uncertain(); return fail(402, 'payment_not_completed'); } // PENDING may still come
  if (paid.currency !== 'EUR' || Number(paid.amount) !== price || parseCustomId(paid.custom_id)?.plan !== what.plan) {
    await kvDel(claim).catch(() => {});
    return fail(400, 'amount_mismatch');
  }
  if (!paid.email) { await kvDel(claim).catch(() => {}); return fail(400, 'no_payer'); }

  // A purchase is a one-off payment for one year: the licence runs 12 calendar months from now.
  const notes = `paypal:${orderID}`;
  const expires_at = yearEnd();
  const done = { ok: true as const, email: paid.email, plan: what.plan, period: what.period, expires_at };
  let license_id: string;
  if (what.plan === 'addon_connector') {
    const added = await createAddon({ parent_id: what.parent, connectors: PRICING.addon_connector.connectors, expires_at, notes });
    if (!added.ok) return fail(added.status, added.error); // the claim stays; once stale, a retry reads the order back
    license_id = added.value.id;
  } else {
    license_id = (await createLicense({
      email: paid.email, plan: what.plan, site_id: 'default-site',
      connector_limit: PRICING[what.plan].connectors, expires_at, notes,
    })).id;
  }
  // The licence exists and its notes already block a second one: a marker that cannot be written is logged, never the
  // buyer's problem.
  try {
    await kvPut(claim, FULFILLED);
  } catch (e) {
    console.error('[purchase] fulfilled marker not written:', e instanceof Error ? e.message : 'error');
    await logAudit({ actor: 'paypal', role: 'system', action: 'paypal.marker_failed', license_id, detail: `order ${orderID}` });
  }
  return { ...done, license_id };
}
