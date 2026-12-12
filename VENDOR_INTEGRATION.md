# Vendor Integration Guide

For whoever connects each third-party vendor: what to sign up for, what to configure, which code to touch, and how to verify it. Every vendor ships **disabled**. Connect them one at a time on **Dev**, verify, then repeat on Prod.

> ⚠ The signature formulas in `supabase/functions/_shared/providers.ts` are **stubs**: they accept a few common HMAC/MD5 shapes. For each vendor, read their postback documentation and make the adapter's `buildCandidates` return **only the vendor's exact formula** before enabling it in Prod. A loose candidate list makes forging easier.

---

## Common steps (every reward provider)

1. **Account.** Sign up as a publisher and register the app (package `app.jeetyo`, or whatever your package id is). Choose the currency name **"Coins"** and the exchange rate **100 coins = USD 1 × your margin**. See "Coin rate" below.
2. **User id.** Pass our user **UUID** as the vendor's `user_id` / `sub_id` / `uid`. The app gets it from `/v1/me`.
3. **Postback URL.** Give the vendor:
   - Offerwalls / surveys / PlayTime: `https://<ref>.supabase.co/functions/v1/postback/<provider_code>?<vendor macros>`. Use POST if the vendor supports it; query parameters also work.
   - Video: `https://<ref>.supabase.co/functions/v1/video-reward-callback?provider=<code>&…`
4. **Secret.** Store the vendor's postback secret. It goes straight into Supabase Vault and is never kept in a table:
   ```sql
   update providers set secret_key = '<vendor secret>' where code = '<provider_code>';
   -- verify: select provider_has_secret('<provider_code>');   → true; providers.secret_key stays NULL
   ```
   Or use the admin API: `POST /v1/admin/providers` with `secret_key`.
5. **IP allowlist** (if the vendor publishes server IPs): `update providers set ip_allowlist = array['1.2.3.4'] where code = '…';`
6. **Coin conversion.** Set `providers.config.conversion`:
   - `{"mode":"multiplier","multiplier":1}` when the vendor already sends coins (recommended: configure the currency on the vendor side).
   - `{"mode":"usd_to_coins","coins_per_usd":…}` when it sends USD.
7. **Signature.** Make the adapter exact (see the warning above). Run the Deno tests: `npx deno test --allow-env --allow-net supabase/functions/_shared/`. Redeploy `postback`.
8. **Test on Dev:**
   - Use the vendor's "test postback" button, or `POST /v1/admin/providers/:id/test-postback`.
   - Check `select status, rejection_reason from postback_events where provider_code = '…' order by created_at desc limit 5;`
   - Then run a reversal or chargeback test and confirm the coins are deducted.
9. **Enable:** `update providers set is_enabled = true where code = '…';`. Also flip any feature flag the vendor needs.
10. **Load test the path:** `POSTBACK_URL=… POSTBACK_SECRET=… node scripts/security/idempotency-stress.mjs` must show exactly one credit for 100 identical postbacks.

**Coin rate.** Withdrawals pay **100 coins = NPR 1**. To keep a margin, the coins a vendor credits per USD of *your* revenue must be lower than the coins worth that USD in NPR at the payout rate. Example: USD 1 ≈ NPR 135 ≈ 13,500 coins of payout value; crediting 6,750 coins per USD of revenue gives users 50%. That matches `ops_config.user_revenue_share = 0.5`, which the "emission vs revenue" alert uses.

---

## Offerwalls & surveys (`postback/<code>`)

| Vendor | `provider_code` | What to confirm in their docs | Notes |
|---|---|---|---|
| **CPX Research** | `cpx_research` | Parameter names for transaction id, user id, amount and status, and the hash formula (CPX documents an MD5 of transaction id + secure hash). Status `2` = reversal. | Surveys: give the offers type `survey` so quests count them as `complete_survey`. |
| **TimeWall** | `timewall` | Hash formula (TimeWall documents a SHA-256 over user id + revenue + secret). `type=chargeback` for reversals. | |
| **Monlix** | `monlix` | Signature parameter and formula; reversal flag. | |
| **PubScale** | `pubscale` | `transaction_token` and signature formula. | |
| **Notik** | `notik` | Signature formula and reversal parameter. | |
| **Klink** | `klink` | Signature formula. | |

## PlayTime SDKs

| Vendor | Integration | Server side |
|---|---|---|
| **GrowDeck** (`growdeck`) | Add their Android SDK. Their postbacks credit through `postback/growdeck` like an offerwall. If you use their *usage* tracking instead, send sessions to `POST /functions/v1/playtime-sync` with `source:"growdeck"`. | Pick one crediting path per app, never both, or users get paid twice. |
| **SpawnTap** (`spawntap`) | Same as GrowDeck. | Same as GrowDeck. |
| **Custom tracker** (`custom`) | Android `UsageStatsManager` in the Flutter app (needs the `PACKAGE_USAGE_STATS` permission). Configure apps with `/v1/admin/playtime-config`. | Already live. |

## Games

**Gamezop:**
1. Get a publisher id and the game catalog feed from Gamezop.
2. Add games with `POST /v1/admin/games`: `provider_id:"gamezop"`, `external_game_id`, `game_url` (https), `thumbnail_url`, `category`.
3. The app opens `game_url` in a WebView, then calls `game-session-start` and `game-session-end`.
4. If Gamezop offers server-side session or ad callbacks, they can feed `ad_impressions`. Today the client reports them, and the server caps time by the wall clock.

## Video

| Vendor | `provider_code` | Steps |
|---|---|---|
| **Hideout.tv** | `hideout` | Common steps 1–9 with the URL `…/video-reward-callback?provider=hideout&session_id={…}&user_id={…}&reward={…}&videos={…}&signature={…}`. Replace the stub HMAC in `VIDEO_PROVIDER_ADAPTERS.hideout`. Turn on `feature_flags.video_rewards_enabled`. |
| **PixelPoint** | `pixelpoint` | Same as Hideout, using `VIDEO_PROVIDER_ADAPTERS.pixelpoint`. |

Daily cap: `app_config.video_rules.daily_coin_cap` (500).

## Rewarded ads

AdMob is the **only** rewarded-ad layer. Unity Ads, Meta Audience Network and AppLovin serve through **AdMob mediation** (the app's `gma_mediation_*` adapters). Their rewards arrive through AdMob SSV, so no per-network callback is used.

| Network | Status | What's needed |
|---|---|---|
| **AdMob** (`admob`) | SSV verification **implemented**: Google ECDSA P-256/SHA-256 over the raw query string before `&signature=`, with Google's rotating keys cached ≤24 h and refetched on an unknown `key_id` (`_shared/admob_ssv.ts`, tests in `admob_ssv_test.ts`). Provider still **disabled**. | 1. In the AdMob console set the SSV URL to `…/functions/v1/ad-reward-callback` and run "Verify URL". 2. Deploy the function and migration `20261204060000_ad_rewards_streak_shields.sql`. 3. Enable provider `admob`. |
| **Unity / Meta / AppLovin** | Through AdMob mediation (configured in the AdMob console). | Nothing server-side. The standalone `unity` provider and `unity-ads-callback` (migration `20261204043210`) stay **disabled and unused**. |

**Reward = non-cash perk.** AdMob forbids "direct monetary items" and rewards redeemable outside the app, and Jeetyo coins are withdrawable. So a verified ad grants **one streak shield** through `rpc_grant_ad_streak_shield`, never `credit_wallet`:
- The grant is idempotent per `transaction_id` (Google retries up to 5 times) and logged in `ad_perk_grants`.
- It's capped by `app_config.ad_config.max_streak_shields` (default 3).
- `rpc_claim_checkin_v2` spends shields to cover missed days, and `GET /v1/checkin` returns `streakShields`.
- Per-hour and per-day limits still apply (`ad_reward_rules`).

## Payouts

| Vendor | Status | Steps |
|---|---|---|
| **eSewa** | Manual CSV batches | 1. Apply for an eSewa **merchant / bulk disbursement** account. 2. Get API credentials and the sandbox. 3. Implement `PayoutDisbursementProvider` in `apps/api/src/modules/admin/payouts/payout-disbursement.ts` (`disburse({withdrawalId, accountId, accountName, amountNpr})` → `{status, txReference}` per line). 4. Call it from the batch flow instead of the CSV, marking lines paid or failed from the API result. 5. Credentials go in API env (`ESEWA_*`). 6. Turn on `feature_flags.auto_payouts_enabled`. |
| **Khalti** | Manual CSV batches | Same as eSewa, using Khalti's merchant payout API (`KHALTI_*`). |
| **Banks** | Manual (CSV) | ConnectIPS or a bank bulk-transfer file if volume justifies it. |

Until then, follow RUNBOOK.md §2.

## SMS (phone OTP)

| Vendor | Notes |
|---|---|
| **Sparrow SMS** / **Aakash SMS** | Nepal-local, cheapest for NTC/Ncell. Register a sender id (needs approval). |
| **Twilio** | Fallback; more expensive, global. |

Steps:
1. Implement `SmsSender` (`send(to, message)`, `isStub = false`) for the vendor in `apps/api/src/modules/kyc/sms/sms.sender.ts` and register it in `smsSenderProvider` under `SMS_PROVIDER=<name>`.
2. Add the credentials to API env.
3. Set `SMS_PROVIDER=sparrow` (or `aakash` / `twilio`).
4. Turn on `feature_flags.sms_otp_enabled`.
5. Test on Dev with your own number. In production the OTP is never returned in the API response.

## Push notifications

FCM (Firebase Cloud Messaging) is used **only as the push transport**. Android push cannot avoid it. No Firebase Auth, Firestore or Analytics is used. Setup is in MANUAL_SETUP §1. If "no Firebase" must also exclude FCM, the alternative is a hosted push service; OneSignal still relies on FCM for Android delivery.

## Top-up store

There is no vendor API yet; fulfilment is manual (RUNBOOK §4). Candidates:

| Vendor | Notes |
|---|---|
| **Codashop** | Reseller/partner API for game top-ups. |
| **UniPin** | Voucher and direct top-up API for SEA/South Asia publishers. |
| **SEAGM** | Reseller API. |
| **Direct publisher APIs** | For example Garena (Free Fire) or Moonton (MLBB). Best margins; needs a contract. |

Integration: add an adapter called from the admin `process` action that places the vendor order and stores the vendor tx id in `fulfillment_ref`. Keep `fail` → automatic refund. Set `store_items.provider` and `external_sku` to the vendor's SKU.

---

## Go-live checklist per vendor

- [ ] Exact signature formula implemented and unit-tested (no stub candidates left)
- [ ] Secret stored with `update providers set secret_key = …` (Vault); `select provider_has_secret('<code>')` returns true
- [ ] IP allowlist set, if the vendor publishes IPs
- [ ] Credit, duplicate and reversal tested on Dev
- [ ] Conversion rate reviewed against the payout rate
- [ ] `is_enabled = true` and feature flag on
- [ ] First live conversions watched in `postback_events`
