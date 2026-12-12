#!/usr/bin/env node
// Idempotency / double-spend stress test against a REAL database (Dev or staging — never Prod).
//   node scripts/security/idempotency-stress.mjs            (reads apps/api/.env)
//   POSTBACK_URL=https://<ref>.supabase.co/functions/v1/postback/cpx_research POSTBACK_SECRET=... node ...
//
// 1. 100 concurrent identical wallet credits (same idempotency key)  → exactly 1 ledger row
// 2. 100 concurrent identical postback_events inserts (same tx id)   → exactly 1 row
// 3. 30 concurrent store orders when the balance covers only 1       → exactly 1 order, balance ≥ 0
// 4. (optional) 100 concurrent identical HTTP postbacks to the Edge Function → 1 credit
import { readFileSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const env = Object.fromEntries(
  readFileSync(new URL('../../apps/api/.env', import.meta.url), 'utf8')
    .split('\n').filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^"|"$/g, '')]),
);
const url = process.env.SUPABASE_URL || env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
if (/prod/i.test(process.env.TARGET_ENV || '')) throw new Error('Refusing to run against Prod');
const db = createClient(url, key, { auth: { persistSession: false } });

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failures++; };
const N = 100;

// Test user (left on Dev, tagged by email)
const email = `stress+${Date.now()}@jeetyo.test`;
const { data: created, error: cErr } = await db.auth.admin.createUser({ email, password: randomUUID(), email_confirm: true });
if (cErr) throw cErr;
const userId = created.user.id;
await new Promise((r) => setTimeout(r, 500)); // handle_new_auth_user trigger creates users + wallet
console.log(`test user ${userId} (${email})\n`);

// 1. concurrent identical credits
const idem = `stress-credit-${randomUUID()}`;
const t1 = Date.now();
const r1 = await Promise.allSettled(Array.from({ length: N }, () =>
  db.rpc('rpc_wallet_credit', { p_user_id: userId, p_amount: 100, p_source: 'offerwall', p_idempotency_key: idem })));
const { count: ledgerRows } = await db.from('ledger_entries').select('id', { count: 'exact', head: true })
  .eq('user_id', userId).eq('idempotency_key', idem);
const { data: w1 } = await db.from('wallets').select('balance_cached').eq('user_id', userId).single();
check(ledgerRows === 1 && Number(w1.balance_cached) === 100,
  `${N} concurrent identical credits → ${ledgerRows} ledger row, balance ${w1.balance_cached} (${Date.now() - t1} ms, ${r1.filter((r) => r.status === 'fulfilled' && !r.value.error).length} ok responses)`);

// 2. concurrent identical postback events
const tx = `stress-tx-${randomUUID()}`;
await Promise.allSettled(Array.from({ length: N }, () =>
  db.from('postback_events').upsert({ provider_code: 'stress_test', provider_tx_id: tx, payout_coins: 0, raw_payload: {}, status: 'received' },
    { onConflict: 'provider_code,provider_tx_id', ignoreDuplicates: true })));
const { count: pbRows } = await db.from('postback_events').select('id', { count: 'exact', head: true })
  .eq('provider_code', 'stress_test').eq('provider_tx_id', tx);
check(pbRows === 1, `${N} concurrent identical postback inserts → ${pbRows} row`);

// 3. concurrent store orders, balance covers one
const { data: item } = await db.from('store_items').select('id, coins_price, required_fields').eq('active', true)
  .order('coins_price').limit(1).single();
const topUp = Number(item.coins_price) - 100; // balance is 100 → exactly one order affordable
await db.rpc('rpc_wallet_credit', { p_user_id: userId, p_amount: topUp, p_source: 'admin_adjustment', p_idempotency_key: `stress-topup-${idem}` });
const fields = Object.fromEntries((item.required_fields || []).map((f) => [f.key, f.key === 'account_id' ? '9800000000' : '123456789']));
const r3 = await Promise.allSettled(Array.from({ length: 30 }, () =>
  db.rpc('rpc_store_order_create', { p_user_id: userId, p_item_id: item.id, p_quantity: 1, p_fields: fields, p_idempotency_key: randomUUID() })));
const okOrders = r3.filter((r) => r.status === 'fulfilled' && !r.value.error).length;
const { data: w3 } = await db.from('wallets').select('balance_cached').eq('user_id', userId).single();
check(okOrders === 1 && Number(w3.balance_cached) === 0,
  `30 concurrent orders with balance for 1 → ${okOrders} succeeded, balance ${w3.balance_cached} (rest: INSUFFICIENT_BALANCE)`);

// 4. optional HTTP postback stress against the deployed Edge Function
if (process.env.POSTBACK_URL && process.env.POSTBACK_SECRET) {
  const httpTx = `stress-http-${randomUUID()}`;
  const sig = createHmac('sha256', process.env.POSTBACK_SECRET).update(`${httpTx}:${userId}:50`).digest('hex');
  const u = `${process.env.POSTBACK_URL}?trans_id=${httpTx}&user_id=${userId}&amount_local=50&status=1&hash=${sig}`;
  const statuses = await Promise.all(Array.from({ length: N }, () => fetch(u).then((r) => r.json()).then((j) => j.status ?? j.data?.status).catch(() => 'error')));
  const { count: credits } = await db.from('ledger_entries').select('id', { count: 'exact', head: true })
    .eq('user_id', userId).like('idempotency_key', `%${httpTx}%`);
  check(credits === 1, `${N} concurrent identical HTTP postbacks → ${credits} credit (${statuses.filter((s) => s === 'credited').length} credited, ${statuses.filter((s) => s === 'duplicate').length} duplicate)`);
} else {
  console.log('SKIP  HTTP postback stress (set POSTBACK_URL + POSTBACK_SECRET with an enabled provider)');
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
