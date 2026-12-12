import { ErrorCode } from '@app/common/enums/error-code.enum';
import { AppException } from '@app/common/exceptions/app.exception';

/**
 * Privacy Policy + Terms of Service served at GET /v1/legal/:doc.
 *
 * ⚠ DRAFT FOR LEGAL REVIEW. Written to match what the backend actually does (data collected,
 * retention, deletion, payouts). Must be reviewed by a lawyer licensed in Nepal before launch
 * (Individual Privacy Act 2075, Electronic Transactions Act 2063, Consumer Protection Act 2075,
 * NRB payment rules) and the Nepali text by a professional translator.
 * Bump `version` (and app_config.legal.*_version) on every material change.
 */
export type LegalDocKey = 'privacy' | 'terms' | 'rules';

interface LegalDoc {
  key: LegalDocKey;
  version: string;
  effective_date: string;
  title_en: string;
  title_ne: string;
  content_en: string;
  content_ne: string;
}

const COMPANY = 'Jeetyo';
const SUPPORT = 'support@jeetyo.app';
const GRIEVANCE = 'grievance@jeetyo.app';

const PRIVACY_EN = `# ${COMPANY} Privacy Policy

**Effective:** 4 December 2026 · **Version:** 2026-12-04

${COMPANY} ("we", "us") operates the ${COMPANY} mobile app, where you earn coins by completing offers, surveys, games, check-ins and other activities, and redeem them for cash payouts (eSewa, Khalti, bank) or store items. This policy explains what personal data we collect, why, how long we keep it, and your rights.

## 1. Data we collect

| Category | Examples | Why |
|---|---|---|
| Account | email, name, password (stored only as a one-way hash), sign-in provider, language | to create and secure your account |
| Contact & payout | phone number (verified by OTP), eSewa/Khalti ID, bank name, account holder name, bank account number (encrypted) | to verify you and pay you |
| Identity (KYC) | full name, date of birth, ID document type and number (encrypted), ID photos | required before larger withdrawals; fraud and AML prevention |
| Device & security | device identifier (stored as a hash), model, OS and app version, emulator/root/VPN signals, IP address | fraud prevention, one account per person |
| Activity | coins earned and spent (ledger), offers clicked and completed, check-ins, spins, missions, quests, games, app-usage minutes for PlayTime (Android, with your permission), videos watched, store orders, withdrawals, leaderboard scores | to credit rewards correctly and run the service |
| Communications | push tokens, notification preferences, support messages | to send you updates you asked for |

**PlayTime (Android):** only if you grant *Usage access*, we read how many minutes you used participating apps. We do not read content, messages or other apps' data.

We do **not** sell your personal data.

## 2. How we use it

- Provide the service: credit coins, process withdrawals and store orders, show leaderboards (first name only).
- Prevent fraud and abuse: detect multiple accounts, emulators, bots and payout-account sharing. This includes automated risk scoring; a high score may hold a withdrawal for human review. You can contact us to contest a decision.
- Comply with law: tax, accounting and anti-money-laundering record keeping.
- Communicate with you: transactional notifications; promotional notifications only if enabled (you can turn them off in Settings).

## 3. Sharing

- **Reward partners** (offerwall, survey, game and video providers) receive your anonymous user ID so they can confirm completions; they have their own privacy policies.
- **Payment partners** (eSewa, Khalti, your bank) receive what is needed to pay you.
- **Infrastructure providers** (database hosting, notification delivery, email/SMS) process data on our behalf under contract.
- **Authorities** when required by Nepali law.

## 4. Security

Data is encrypted in transit (TLS). Bank account and ID numbers are additionally encrypted at the application level; ID photos are stored in a private bucket and accessed only through short-lived links by authorised reviewers. Access is role-restricted and audited.

## 5. Retention

| Data | Kept for |
|---|---|
| Account profile, devices, KYC documents | until your account is deleted |
| Coin ledger and withdrawal records | as required by tax/accounting law (minimum 5 years); kept in anonymised form after account deletion |
| Security logs | 90 days |

## 6. Your rights

- **Access / portability:** download your data in the app (Settings → Download my data) or via \`GET /v1/user-data-export\`.
- **Correction:** edit your profile, or contact us.
- **Deletion:** Settings → Delete account. A 7-day grace period applies during which you can cancel. After that we delete your profile, KYC documents and devices, and remaining coins are forfeited. Financial records are kept in anonymised form as the law requires. Withdrawals already being paid must complete first.
- **Withdraw consent:** turn off Usage access or promotional notifications at any time.

## 7. Children

${COMPANY} is for users aged **18 and over**; withdrawals require identity verification. We do not knowingly collect data from younger children.

## 8. Contact & grievances

Support: ${SUPPORT} · Grievance officer: ${GRIEVANCE}. We respond within 15 days.

## 9. Changes

We will notify you in the app before material changes take effect.
`;

const TERMS_EN = `# ${COMPANY} Terms of Service

**Effective:** 4 December 2026 · **Version:** 2026-12-04

By creating an account you agree to these terms.

## 1. Eligibility
You must be at least 18, live in Nepal, and use only **one account per person and device**. Withdrawals require phone verification and, above set limits, identity verification (KYC).

## 2. Coins
- Coins are a loyalty reward with **no cash value until a withdrawal is approved and paid**. They are not money, deposits or e-money, cannot be bought, and cannot be transferred between users.
- Current redemption rate: **100 coins = NPR 1**, with minimum withdrawal tiers shown in the app. We may change rates and tiers with notice; pending withdrawals keep the rate at which they were requested.
- Rewards from partners are credited only after the partner confirms completion. Partners may reverse rewards (for example for fraud or a refunded purchase); we then deduct the coins, which can make your balance negative until future earnings cover it.

## 3. Withdrawals
- Coins are reserved when you request a withdrawal and paid to the eSewa, Khalti or bank account in your verified profile, normally within 3 business days.
- We may hold, review or reject withdrawals that our fraud checks flag; rejected or cancelled withdrawals return the coins to your balance.
- You are responsible for any taxes on your earnings.

## 4. Store
Store purchases are paid in coins and charged immediately. Top-ups and vouchers are delivered manually, normally within 24 hours. If we cannot deliver, your coins are refunded in full. Check player IDs and phone numbers carefully; delivered items cannot be returned.

## 5. Leaderboards, quests and prizes
Prizes are credited automatically when a board closes. Accounts under fraud review are not eligible. We may correct rankings affected by errors or abuse.

## 6. Prohibited conduct
No multiple or shared accounts, emulators, rooted or modified apps, bots, VPN or location spoofing to fake eligibility, fake referrals, payout-account sharing, or exploiting bugs. Violations may lead to reversal of coins, forfeiture of balance and suspension or termination.

## 7. Account closure
You can delete your account at any time (7-day grace period). Remaining coins are forfeited on deletion. We may suspend or close accounts that breach these terms; balances earned through prohibited conduct are void.

## 8. Availability and liability
The service and partner offers are provided "as is" and may change or be withdrawn. To the extent permitted by law, our liability is limited to the NPR value of coins in your balance at the time of the claim.

## 9. Governing law
These terms are governed by the laws of Nepal; disputes are subject to the courts of Kathmandu.

## 10. Contact
${SUPPORT} · Grievances: ${GRIEVANCE}
`;

const PRIVACY_NE = `# ${COMPANY} गोपनीयता नीति (सारांश)

**लागू मिति:** २०२६-१२-०४ · संस्करण 2026-12-04

> यो नेपाली सारांश हो। कुनै भिन्नता भएमा अंग्रेजी संस्करण मान्य हुनेछ।

- **हामी के सङ्कलन गर्छौं:** इमेल, नाम, फोन (OTP बाट प्रमाणित), eSewa/Khalti/बैंक विवरण (बैंक नम्बर इन्क्रिप्टेड), KYC विवरण र परिचयपत्रको फोटो, डिभाइस जानकारी (ह्यास गरिएको), सिक्का कमाइ र खर्चको विवरण। PlayTime का लागि तपाईंले अनुमति दिएमा मात्र एप प्रयोगको मिनेट पढिन्छ।
- **किन:** सिक्का दिन, भुक्तानी गर्न, ठगी रोक्न र कानुनी अभिलेख राख्न। स्वचालित जोखिम स्कोरले ठूलो फिर्ता समीक्षाका लागि रोक्न सक्छ।
- **हामी तपाईंको डाटा बेच्दैनौं।** साझेदारलाई आवश्यक न्यूनतम जानकारी मात्र दिइन्छ।
- **राख्ने अवधि:** खाता मेटाउँदासम्म; आर्थिक अभिलेख कानुनअनुसार (कम्तीमा ५ वर्ष) बेनामी रूपमा; सुरक्षा लग ९० दिन।
- **तपाईंका अधिकार:** आफ्नो डाटा डाउनलोड गर्न, सच्याउन र खाता मेटाउन सक्नुहुन्छ (७ दिनभित्र रद्द गर्न मिल्छ; बाँकी सिक्का जफत हुन्छ)।
- **उमेर:** १८ वर्ष वा माथि।
- **सम्पर्क:** ${SUPPORT} · गुनासो: ${GRIEVANCE}
`;

const TERMS_NE = `# ${COMPANY} सेवा सर्तहरू (सारांश)

**लागू मिति:** २०२६-१२-०४ · संस्करण 2026-12-04

> यो नेपाली सारांश हो। कुनै भिन्नता भएमा अंग्रेजी संस्करण मान्य हुनेछ।

- १८ वर्ष वा माथि, नेपालमा बसोबास, **एक व्यक्ति एक खाता**।
- सिक्का पैसा होइन; फिर्ता स्वीकृत भई भुक्तानी नभएसम्म नगद मूल्य हुँदैन। हालको दर: **१०० सिक्का = रु १**।
- साझेदारले पुरस्कार फिर्ता लिएमा सिक्का कटौती हुन्छ।
- फिर्ता अनुरोध गर्दा सिक्का रोकिन्छ र सामान्यतया ३ कार्य दिनभित्र भुक्तानी हुन्छ; शंकास्पद अनुरोध समीक्षा वा अस्वीकृत हुन सक्छ।
- स्टोर खरिदमा सिक्का तुरुन्त कटौती हुन्छ; पठाउन नसकिएमा पूरा फिर्ता।
- बहु-खाता, इमुलेटर, रुट गरिएको डिभाइस, बोट, नक्कली रेफरल निषेधित छन् — सिक्का जफत र खाता बन्द हुन सक्छ।
- खाता मेटाउँदा बाँकी सिक्का जफत हुन्छ।
- नेपालको कानुन लागू हुन्छ; विवाद काठमाडौंका अदालतमा।
- सम्पर्क: ${SUPPORT}
`;

/**
 * Official Rules: how coins are earned and redeemed, chance-based rewards and prizes.
 * Kept separate from the Terms (Play policy, "Gamified loyalty programs": the fixed
 * ratio and the odds / selection method must be documented in the program's official
 * terms and conspicuously in the app). Bump the version on every change.
 */
const RULES_EN = `# ${COMPANY} Official Rules

**Effective:** 4 December 2026 · **Version:** 2026-12-04

These rules explain how ${COMPANY} rewards work. They are part of the Terms of Service.

## 1. Free to use
${COMPANY} is free. **No purchase, payment or deposit is ever needed** to earn coins or withdraw. Coins cannot be bought. Arcade games (section 5) are played only with coins you have already earned in the app.

## 2. Eligibility
You must be **18 or older** and live in Nepal. One account per person and device.

## 3. Fixed redemption rate
**100 coins = NPR 1.** This rate is shown in the app on the home screen, wallet, withdrawal and store screens. Withdrawal minimums are shown on the withdrawal screen. If the rate changes we announce it in advance; pending withdrawals keep the rate at which they were requested.

## 4. How coins are earned
- **Fixed rewards:** daily check-in (amount per streak day shown in the calendar), missions and quests (reward shown on each card), referrals, and partner offers and surveys (amount shown before you start).
- **Game play:** Fun Zone and PlayTime credit coins per minute of verified play, up to the daily limits shown in the app.
- **Rewarded ads:** watching an optional ad gives you a **streak shield**, never coins. A shield protects your check-in streak for one missed day.
- Partner rewards are credited only after the partner confirms completion, and can be reversed if the partner reverses them.
- Earnings are **not guaranteed income**. How much you can earn depends on the offers available to you and on daily limits.

## 5. Chance-based rewards (Spin & Win)
- You get the number of free spins per day shown in the app. No payment can buy extra spins.
- **Selection method:** each spin draws one prize segment on our server using a cryptographically secure random number. Each segment's chance equals its weight divided by the total weight. The app cannot influence the result.
- **Odds:** the exact odds for every segment are published in the app (Spin & Win → Odds) and at \`GET /v1/spin/odds\`. They are generated from the same configuration the draw uses.

## 5a. Arcade games played with earned coins
- **Scratch Card, Mega Slots, Three Cups and Tic-Tac-Toe Online** cost coins to play: the card price, bet or stake is shown before you play and is taken from your coin balance. Daily play limits are shown in each game.
- **Scratch Card and Mega Slots (chance):** the result is drawn on our server with a cryptographically secure random number, in proportion to the published weights. The odds of every prize and the average return are published in each game (Odds) and at \`GET /v1/scratch/odds\` and \`GET /v1/slots/odds\`.
- **Three Cups (skill):** follow the cup hiding the pearl. Each cleared round multiplies your bet as shown in the game; you can collect after any cleared round, and a wrong pick loses the bet.
- **Tic-Tac-Toe Online (skill, two players):** both players pay the same stake. Three in a row wins the pot shown in the game; a draw refunds both stakes; resigning or running out of turn time loses the match. Unmatched games are cancelled and refunded.

## 6. Leaderboard prizes
- Each leaderboard shows its **period, end time, prize pool and the ranks that win** (for example rank 1, ranks 2–3). The number of winners is fixed by those prize bands.
- Rankings use only server-recorded activity. The entry deadline is the board's end time.
- Prizes are **credited automatically when the board closes**. Accounts under fraud review are not eligible until the review clears.

## 7. Quests and missions
Rewards are fixed and shown on each quest or mission. Quest steps must be completed in order before the reward can be claimed.

## 8. Fair play
No multiple accounts, emulators, rooted or modified devices, bots, VPN or location spoofing, fake referrals, or exploiting bugs. Coins earned this way are reversed, and the account may be suspended. We do **not** reward app-store ratings or reviews.

## 9. Changes and contact
We may update these rules with notice in the app. Questions: ${SUPPORT}.
`;

const RULES_NE = `# ${COMPANY} आधिकारिक नियमहरू (सारांश)

**लागू:** ४ डिसेम्बर २०२६ · **संस्करण:** 2026-12-04

अंग्रेजी संस्करण नै मान्य हुनेछ।

- **निःशुल्क:** कोइन कमाउन वा रकम झिक्न कुनै भुक्तानी वा डिपोजिट लाग्दैन। कोइन किन्न मिल्दैन। आर्केड खेलहरू एपमा कमाएका कोइनले मात्र खेलिन्छन्।
- **योग्यता:** १८ वर्ष वा माथि, नेपालमा बसोबास, एक व्यक्ति एक खाता।
- **निश्चित दर:** **१०० कोइन = रू १**। यो दर होम, वालेट, फिर्ता र स्टोर स्क्रिनमा देखाइन्छ।
- **कमाइ:** चेक-इन, मिसन, क्वेस्ट, रेफरल, अफर र सर्वेक्षणका निश्चित पुरस्कार; खेलमा प्रति मिनेट दैनिक सीमासम्म। विज्ञापन हेर्दा कोइन होइन, **स्ट्रिक सुरक्षा** मात्र पाइन्छ। कमाइ ग्यारेन्टी गरिएको आम्दानी होइन।
- **स्पिन (भाग्यमा आधारित):** सर्भरमा सुरक्षित र्‍यान्डम नम्बरबाट नतिजा निस्कन्छ; प्रत्येक भागको सम्भावना = त्यसको तौल ÷ कुल तौल। सबै सम्भावना एपमा (स्पिन → सम्भावना) प्रकाशित छन्।
- **आर्केड खेल (कमाएका कोइनले):** स्क्र्याच कार्ड, मेगा स्लट, थ्री कप र टिक-ट्याक-टो खेल्न कोइन लाग्छ; मूल्य, बाजी र दैनिक सीमा खेलमै देखाइन्छ। स्क्र्याच र स्लटको नतिजा सर्भरमा सुरक्षित र्‍यान्डम नम्बरबाट निस्कन्छ र सबै सम्भावना खेलमा (सम्भावना) प्रकाशित छन्। थ्री कप र टिक-ट्याक-टो सीपका खेल हुन्; टिक-ट्याक-टोमा जित्नेले पुरस्कार कोष पाउँछ, बराबरीमा दुवैलाई फिर्ता।
- **लिडरबोर्ड:** प्रत्येक बोर्डमा अवधि, अन्त्य समय, पुरस्कार कोष र विजेता स्थानहरू देखाइन्छ; बोर्ड बन्द हुँदा पुरस्कार स्वतः जम्मा हुन्छ।
- **निष्पक्ष खेल:** बहु-खाता, इमुलेटर, रुट, बोट, VPN, नक्कली रेफरल निषेधित। एप स्टोर रेटिङ वा समीक्षाका लागि पुरस्कार दिइँदैन।
- सम्पर्क: ${SUPPORT}
`;

export const LEGAL_DOCUMENTS: Record<LegalDocKey, LegalDoc> = {
  privacy: {
    key: 'privacy',
    version: '2026-12-04',
    effective_date: '2026-12-04',
    title_en: 'Privacy Policy',
    title_ne: 'गोपनीयता नीति',
    content_en: PRIVACY_EN,
    content_ne: PRIVACY_NE,
  },
  terms: {
    key: 'terms',
    version: '2026-12-04',
    effective_date: '2026-12-04',
    title_en: 'Terms of Service',
    title_ne: 'सेवा सर्तहरू',
    content_en: TERMS_EN,
    content_ne: TERMS_NE,
  },
  rules: {
    key: 'rules',
    version: '2026-12-04',
    effective_date: '2026-12-04',
    title_en: 'Official Rules',
    title_ne: 'आधिकारिक नियमहरू',
    content_en: RULES_EN,
    content_ne: RULES_NE,
  },
};

export function legalDocument(key: LegalDocKey, locale: 'en' | 'ne') {
  const doc = LEGAL_DOCUMENTS[key];
  if (!doc) throw new AppException(ErrorCode.NOT_FOUND, 'Unknown legal document.');
  return {
    key: doc.key,
    version: doc.version,
    effective_date: doc.effective_date,
    locale,
    title: locale === 'ne' ? doc.title_ne : doc.title_en,
    format: 'markdown',
    content: locale === 'ne' ? doc.content_ne : doc.content_en,
    governing_locale: 'en',
  };
}
