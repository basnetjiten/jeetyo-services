# Jeetyo API contract (v1, launch)

Single source of truth for the mobile app and admin panel. The live OpenAPI schema (request and response bodies, every field) is served at **`/docs`** on each API environment. This file is the stable summary: auth, envelope, error codes, idempotency, and every route.

## 1. Basics

| | |
|---|---|
| NestJS API base | `https://<api-host>` (Dev / Prod per flavour) |
| Edge Functions base | `https://<project-ref>.supabase.co/functions/v1` |
| Auth | `Authorization: Bearer <access_token>`. The API takes tokens from `/v1/auth/*`. The Edge Functions marked "Supabase JWT" take the Supabase session token. |
| Content type | `application/json` |
| Time | ISO-8601 UTC. "Today", streaks and daily caps use **Asia/Kathmandu (NPT)**. |
| Coins | integers; **100 coins = NPR 1** (`GET /v1/config` → `economy`) |
| Localisation | user text has `_en` / `_ne` fields. Legal pages take `?locale=ne`. |

### Response envelope (API)

```json
{ "success": true, "data": { ... }, "error": null, "meta": { "request_id": "…", "server_time": "…" } }
{ "success": false, "data": null, "error": { "code": "INSUFFICIENT_BALANCE", "message": "…", "message_ne": "…" }, "meta": { … } }
```
Paginated lists return `data: { data: [...], pagination: { total, hasNextPage } }` with `?limit=&skip=&orderBy=&order=&searchText=`.

Edge Functions use the same envelope. The server-to-server callbacks (`/postback`, `/ad-reward-callback`, `/video-reward-callback`) are different: they **always answer 200** and put the outcome in `status`, so a failure never triggers a provider retry storm.

### Idempotency

Send an **`Idempotency-Key`** header (a UUID per user action) on every money-moving POST: withdrawals, store orders, claims. Retrying with the same key returns the original response; nothing is charged or credited twice.

### Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `VALIDATION_ERROR` | 400 | bad input (see `message`) |
| `AUTH_*`, `UNAUTHORIZED` | 401 | missing, invalid or expired token |
| `FORBIDDEN`, `ACCOUNT_BANNED`, `ACCOUNT_SUSPENDED`, `ACCOUNT_NOT_ACTIVE` | 403 | not allowed |
| `NOT_FOUND` | 404 | |
| `INSUFFICIENT_BALANCE` | 402/422 | not enough coins |
| `ALREADY_CLAIMED`, `DUPLICATE_TX`, `INVALID_STATE_TRANSITION`, `WITHDRAWAL_IN_PROGRESS`, `NOT_COMPLETED`, `NOT_STARTED`, `PHONE_IN_USE` | 409 | state conflict |
| `MISSION_EXPIRED` | 410 | quest/mission ended |
| `DAILY_CAP_REACHED`, `RATE_LIMITED`, `GAME_COOLDOWN_ACTIVE` | 429 | try later; cooldown errors include `details.remaining_wait_seconds` |
| `KYC_REQUIRED`, `KYC_PENDING`, `KYC_REJECTED` | 403/422 | complete KYC first |
| `OTP_INVALID`, `OTP_EXPIRED` | 400 | |
| `INTERNAL_ERROR` | 500 | retry with the same Idempotency-Key |

## 2. NestJS API routes

**Access:** public = no token · user = signed-in user · admin = `admin`/`super_admin` role (also audited).

### Auth & profile
| Method | Path | Access | Purpose |
|---|---|---|---|
| POST | `/v1/auth/register` | public | Register (email+password); sends OTP |
| POST | `/v1/auth/login` | public | Sign in → `access_token`, `refresh_token` |
| POST | `/v1/auth/google` | public | Google Sign-In (ID token) |
| POST | `/v1/auth/otp/send` · `/v1/auth/otp/verify` | public | Email OTP |
| POST | `/v1/auth/refresh` | public | Rotate refresh token |
| POST | `/v1/auth/logout` · `/v1/auth/logout-all` | user | End session(s) |
| POST | `/v1/auth/forgot-password` · `/v1/auth/reset-password` | public | Password reset by OTP |
| POST | `/v1/devices/register` | user | Device fingerprint (fraud); send `is_emulator`, `is_rooted`, `is_vpn` |
| GET / PATCH | `/v1/me` | user | Profile |
| POST | `/v1/me/locale` | user | `en` / `ne` |
| POST | `/v1/me/payout-currency` | user | `{payout_currency: NPR\|USD\|INR}`; drives display + payout methods |
| GET | `/v1/config` | public | Display-safe config only: `economy`, `coin_rate`, `legal`, `spin_rules`, `withdrawal_config`, `referral` |

### Earning
| Method | Path | Access | Purpose |
|---|---|---|---|
| GET / POST | `/v1/checkin` · `/v1/checkin/claim` | user | Daily check-in (7-day ladder, NPT) |
| GET / POST | `/v1/spin` · `/v1/spin/claim` | user | Spin wheel (10 free/day + verified rewarded-ad bonus plays). State includes remaining plays, cooldown seconds and `can_watch_rewarded_ad`; claim returns `segment_index` and updated `gameplay_state` |
| GET / POST | `/v1/ads/rewards` | user | Rewarded-ad history / record a finished ad as `pending` (`{nonce, ad_network?}`; nonce = SSV `custom_data`). Grants nothing: the SSV callback settles it to `granted`, `capped` or `rejected`; unsettled after 1 h shows `expired` |
| GET | `/v1/rewards` · `/v1/rewards/summary` · `/v1/rewards/:id` | user | Held rewards (`?status=unclaimed|claimed&source=&reference_id=`). Wins from check-in, spin, missions, quests, classic games, scratch, slots, three cups and tic-tac-toe are held as `unclaimed` and **never expire** |
| POST | `/v1/rewards/:id/claim` → `/v1/rewards/:id/claim/confirm` | user | Claim with a rewarded ad: start returns `{nonce, custom_data: "claim:<nonce>"}` for SSV; only the verified SSV postback credits the wallet. Confirm (`{nonce}`) returns `claimed` or `awaiting_verification` (poll `GET /v1/rewards/:id`). Dev only: `REWARD_CLAIM_TRUST_CLIENT=true` (ignored in production) credits on confirm, since Google test ads send no SSV |
| GET | `/v1/missions` | user | Missions + progress |
| POST | `/v1/chances/:game/start` → `/v1/chances/:game/confirm` | user | Explicitly requested extra play for `spin`, `scratch`, `slots` or `cups`, available only after the 10 free plays and any granted bonus plays are used. Start returns `{nonce, custom_data: "chance:<nonce>", granted_today, max_per_day}`; verified SSV grants it. Confirm returns `granted` or `awaiting_verification` |
| POST | `/v1/missions/:id/claim` | user | Claim mission reward |
| GET | `/v1/providers` · `/v1/offers` | user | Offerwalls and offers |
| POST | `/v1/offers/:id/click` | user | Tracked launch URL |
| GET | `/v1/playtime/summary` · `/v1/playtime/sessions` | user | Android PlayTime |
| GET | `/v1/games` · `/v1/games/sessions` | user | Game catalog and history |
| GET | `/v1/games/builtin` | user | In-app classic games (crossword, word_search, trivia_quiz, sudoku, memory_match, game_2048) and their catalog ids. Excluded from `/v1/games` |
| POST | `/v1/games/sessions` · `/v1/games/sessions/:id/end` | user | Start (`{game_code}` or `{game_id}`) / end (`{duration_seconds}`) a game session. Coins are **held**: in-app classic games (provider `jeetyo`) earn the fixed play reward per finished session, partner games duration × coins_per_minute (daily cap for both). The end response carries `pending_reward` to claim |
| GET | `/v1/videos/sessions` | user | Video reward history |
| GET | `/v1/quests` | user | Quest chains + step progress |
| POST | `/v1/quests/:id/claim` | user | Claim quest |
| GET | `/v1/leaderboards` · `/v1/leaderboards/:id?limit=` | user | Boards, top players (first name), `me` |
| POST | `/v1/referrals/apply` | user | `{code}` — apply a friend's code once |
| GET | `/v1/referrals/stats` | user | My code, counts, commission |

### Arcade (free to play; every play settled server-side, responses include `wallet`)

Every play earns the fixed play reward `app_config.game_ad_reward.coins_per_ad` (10), held as an unclaimed reward that only a fully watched rewarded ad credits (see `/v1/rewards/:id/claim`). Prizes, multipliers and reels are for display. `bet` / `stake` are optional and ignored (accepted so older app versions keep working). Tic-Tac-Toe: both players earn the reward when a match finishes.

For **spin, scratch, slots and cups**, each user gets at least 10 free plays per Nepal day. A server-side randomized 4–7 minute cooldown applies between attempts, including ad-earned plays. Their existing GET state routes report `free_plays_remaining`, `bonus_plays_available`, `can_play`, `can_watch_rewarded_ad`, `next_eligible_at` and `cooldown_remaining_seconds`; each successful play response includes updated `gameplay_state`. The database enforces the same checks atomically. The app must show rewarded ads only after an explicit View Ads action; interstitial presentation remains client-side after a win.
| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/v1/scratch` · `/v1/scratch/odds` (public) | user | Card price, daily limit, cards left · published odds |
| POST | `/v1/scratch/buy` | user, Idempotency-Key | Free card (`card_cost` 0), draw symbol → `{prize_label, symbol, reward_coins, grid[9], wallet}` |
| GET | `/v1/slots` · `/v1/slots/odds` (public) | user | Bet options, paytable, spins left · odds + RTP |
| POST | `/v1/slots/spin` | user, Idempotency-Key | `{}` → `{outcome_label, multiplier, payout_coins, reels[5][3], wallet}` (row 1 = payline; `payout_coins` = play reward, held) |
| GET | `/v1/cups` | user | Bet options, multiplier ladder, games left |
| POST | `/v1/cups/start` | user, Idempotency-Key | `{}` → round 1 `{session_id, start_cup, swaps[[a,b]], swap_ms, multipliers}` (play reward held at start) |
| POST | `/v1/cups/:id/pick` · `/next` · `/cashout` | user | `{cup}` 0–2 → `{correct, pearl_cup, banked_coins, next_coins}` · next round · collect |
| GET | `/v1/ttt` | user | Stake options, turn timer, `current_match` (resume) |
| POST | `/v1/ttt/quick-match` · `/v1/ttt/private` · `/v1/ttt/join` | user, Idempotency-Key | `{}` / `{}` / `{code}` → match (free) |
| GET | `/v1/ttt/matches` · `/v1/ttt/matches/:id` | user | History · match state (settles missed turn deadline) |
| POST | `/v1/ttt/matches/:id/move` · `/cancel` · `/forfeit` | user | `{cell, move_no}` · refund a waiting match · resign |

Live board: Supabase Realtime `postgres_changes` UPDATE on `public.ttt_matches` (`id=eq.<match>`; RLS = the two players). Config: `app_config` keys `scratch_rules`, `slots_rules`, `cups_rules`, `ttt_rules`; prize tables `scratch_prizes`, `slot_paytable`. Cron `arcade-expire` (every minute) refunds unmatched games, settles turn timeouts and closes idle Three Cups games.

### Wallet, withdrawals, KYC, store
| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/v1/wallet` · `/v1/wallet/summary` | user | Balance, locked, lifetime |
| GET | `/v1/wallet/transactions` · `/:id` | user | Append-only ledger |
| GET | `/v1/withdrawals/options?currency=` | user | For one currency (default: user setting): methods (NPR eSewa/Khalti/bank, USD PayPal, INR UPI), tiers (bonus thresholds), blockers, `minimum_coins` (smallest tier) and `withdraw_all_amount` (the whole balance in that currency). Rates in `app_config.coin_rate.currencies` (currently 100 coins = 1 unit for all three) |
| POST | `/v1/withdrawals` | user | `{method, withdraw_all: true}` withdraws the whole balance (read under the wallet lock); `coins_amount` is still accepted. Below `minimum_coins` → `INSUFFICIENT_BALANCE`. Bonus from the largest tier reached; locks coins; Idempotency-Key |
| GET | `/v1/withdrawals` · `/:id` | user | History + status timeline |
| POST | `/v1/withdrawals/:id/cancel` | user | Cancel while requested / under review |
| GET · PUT | `/v1/me/ad-consent` | user | Ads & tracking permission asked once after sign-in. GET → `{decided, ads_personalization, tracking, consent_version, decided_at}`. PUT `{ads_personalization: allowed\|denied, tracking: allowed\|denied\|restricted\|not_determined, consent_version, platform?, app_version?}`; current choice in `user_ad_consents`, every answer in `user_ad_consent_events` |
| GET | `/v1/kyc` | user | KYC level and status |
| POST | `/v1/kyc/phone/send-otp` · `/phone/verify` | user | Phone OTP |
| POST | `/v1/kyc/payout-accounts` | user | eSewa / Khalti / bank / `paypal_email` / `upi_id` |
| POST | `/v1/kyc/documents/presign` · `/v1/kyc/submit` | user | ID documents |
| GET | `/v1/store/items?category=` | user | Items with `required_fields` |
| POST | `/v1/store/orders` | user | `{item_id, quantity, fields}`; **debits immediately**; Idempotency-Key |
| GET | `/v1/store/orders` · `/:id` | user | Orders (`fulfillment_ref` = voucher/tx once fulfilled) |

### Notifications
| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/v1/notifications` | user | In-app inbox |
| POST | `/v1/notifications/:id/read` · `/read-all` | user | Mark read |
| POST | `/v1/notifications/register` · `/unregister` | user | Push token |
| GET / POST | `/v1/notifications/preferences` | user | Categories, quiet hours |

### Compliance & legal
| Method | Path | Access | Purpose |
|---|---|---|---|
| POST | `/v1/account-delete-request` | user | Start 7-day grace → `scheduled_for` |
| POST | `/v1/account-delete-cancel` | user | Cancel during grace |
| POST | `/v1/account-delete-confirm` | user | After grace: anonymize, delete KYC docs and devices, zero wallet (ledger kept, anonymized). Before grace → `NOT_STARTED`. The nightly job also runs it automatically. |
| GET | `/v1/user-data-export` | user | All my data (JSON), 3/hour |
| GET | `/v1/legal` | public | Document versions |
| GET | `/v1/legal/privacy?locale=` · `/v1/legal/terms?locale=` | public | Markdown + version |
| POST | `/v1/me/delete-request` · `/v1/me/delete-cancel` | user | Legacy aliases (same flow) |

### Health
| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/health/live` | public | Liveness (no dependencies) |
| GET | `/health` | public | DB + Auth + Storage. **200 ok / 503 degraded**, cached 10 s |

### Admin (`/v1/admin/*`, all role-checked; mutations audited)
| Area | Routes |
|---|---|
| Dashboard / users | `GET dashboard`, `GET users`, `POST users/:id/suspend`, `POST users/:id/ban`, `POST users/:id/adjust-balance`, `POST users/:id/delete` (force erasure), `GET users/:id/data-export`, `GET users/:id/fraud-score`, `GET audit` |
| Withdrawals | `GET withdrawals`, `GET withdrawals/:id`, `POST withdrawals/:id/action` `{approve\|reject\|review\|process\|mark_paid\|mark_failed}` (+ `/approve`, `/reject`, `/mark-paid`) |
| Payout batches | `POST payout-batches` → CSV, `GET payout-batches`, `GET payout-batches/:id/csv`, `POST payout-batches/:id/mark-paid` |
| KYC | `GET kyc/queue`, `GET kyc/:userId` (signed doc URLs), `POST kyc/:userId/verify` |
| Fraud | `GET fraud-flags`, `POST fraud-flags/:id/resolve` |
| Providers / postbacks | `POST providers` (secret_key is moved to Vault automatically), `POST providers/:id/test-postback`, `GET postbacks` |
| PlayTime / games | `playtime-config` CRUD, `playtime/sessions`, `games` CRUD |
| Store | `store/items` CRUD, `GET store/orders` (queue), `GET store/orders/:id`, `POST store/orders/:id/action` `{process\|fulfill\|fail\|refund}` |
| Leaderboards | `leaderboards` CRUD, `POST leaderboards/:id/recalculate`, `POST leaderboards/:id/close`, `POST leaderboards/rollover` |
| Quests | `quests` CRUD |

## 3. Edge Functions

| Function | Auth | Body | Notes |
|---|---|---|---|
| `GET /me` | Supabase JWT | — | profile + wallet + flags |
| `POST /device-register` | Supabase JWT | device fingerprint | |
| `POST /playtime-sync` | Supabase JWT | `{source, device, sessions[]}` | Android only; ≤50 sessions, 30 calls/hour |
| `POST /game-session-start` | Supabase JWT | `{game_id}` | |
| `POST /game-session-end` | Supabase JWT | `{session_id, duration_seconds, ad_impressions}` | 30–3600 s |
| `POST /store-order` | Supabase JWT | `{item_id, quantity, fields}` + Idempotency-Key | |
| `POST /store-admin` | Supabase JWT (admin) | `{order_id, action, fulfillment_ref?, reason?}` | |
| `POST /quest-claim` | Supabase JWT | `{quest_id}` | |
| `POST /postback/:provider` | provider signature | provider-specific | always 200 |
| `GET /ad-reward-callback` | AdMob SSV | query | disabled until ECDSA SSV is implemented |
| `GET\|POST /video-reward-callback?provider=` | provider signature | provider-specific | disabled until connected |
| `POST /fraud-score` | service | — | |

## 4. Versioning

Breaking changes get a new prefix (`/v2`). Additive fields can appear at any time; clients must ignore unknown fields.
