// The purchase tests on D1 (KV_BACKEND=d1, or dual when asked): the recovery of a lost capture answer needs D1's atomic
// claim, so tests/purchase.test.mts checks it here and checks the refusal on KV only. Run: npx tsx tests/purchase-d1.test.mts
process.env.KV_BACKEND = process.env.KV_BACKEND === 'dual' ? 'dual' : 'd1';
await import('./purchase.test.mts');
