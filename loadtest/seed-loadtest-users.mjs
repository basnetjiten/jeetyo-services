#!/usr/bin/env node
// Seeds load-test users on STAGING (refuses anything that looks like Prod):
// registers via the API, marks email verified, gives basic KYC (phone + eSewa) and 20,000 coins.
//   BASE_URL=https://api-staging... SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... USERS=500 node loadtest/seed-loadtest-users.mjs
import { createClient } from '@supabase/supabase-js';

const { BASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
const USERS = Number(process.env.USERS || 500);
const PASSWORD = process.env.PASSWORD || 'LoadTest!2026';
if (!BASE_URL || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('BASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY required');
if (/prod/i.test(BASE_URL) || process.env.TARGET_ENV === 'production') throw new Error('Refusing to seed Prod');
const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

// Allow repeated requests during the run (restored by --restore).
if (process.argv.includes('--restore')) {
  const { data } = await db.from('app_config').select('value').eq('key', 'withdrawal_config').single();
  await db.from('app_config').update({ value: { ...data.value, max_requests_per_day: 1, max_open_requests: 1 } }).eq('key', 'withdrawal_config');
  console.log('withdrawal_config limits restored'); process.exit(0);
}
const { data: wc } = await db.from('app_config').select('value').eq('key', 'withdrawal_config').single();
await db.from('app_config').update({ value: { ...wc.value, max_requests_per_day: 100000, max_open_requests: 1 } }).eq('key', 'withdrawal_config');

let created = 0;
for (let i = 0; i < USERS; i++) {
  const email = `loadtest+${i}@jeetyo.test`;
  await fetch(`${BASE_URL}/v1/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD, full_name: `Load ${i}` }),
  }).catch(() => undefined);
  const { data: u } = await db.from('users').select('id').eq('email', email).maybeSingle();
  if (!u) { console.warn(`no user for ${email}`); continue; }
  await db.from('users').update({ email_verified: true, created_at: new Date(Date.now() - 30 * 864e5).toISOString() }).eq('id', u.id);
  await db.from('kyc_profiles').upsert({ user_id: u.id, phone: `98${String(10000000 + i)}`, phone_verified: true,
    wallet_esewa_id: `98${String(10000000 + i)}`, wallet_esewa_hash: `loadtest-${i}`, full_name: `Load ${i}` }, { onConflict: 'user_id' });
  await db.rpc('rpc_wallet_credit', { p_user_id: u.id, p_amount: 20000, p_source: 'admin_adjustment', p_idempotency_key: `loadtest-seed-${i}` });
  created++;
  if (i % 50 === 0) console.log(`${i}/${USERS}`);
}
console.log(`seeded ${created} users. After the run: node loadtest/seed-loadtest-users.mjs --restore`);
