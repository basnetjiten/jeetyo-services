// k6 launch load test — 1000 concurrent users: check-in + spin + offer click + withdrawal.
//   k6 run -e BASE_URL=https://api-staging.jeetyo.app -e USERS=500 -e PASSWORD=... loadtest/k6-launch.js
// Seed users first: node loadtest/seed-loadtest-users.mjs (STAGING ONLY — never Prod).
//
// Pass criteria (launch gate): p95 < 500 ms and unexpected error rate < 1 %.
// Daily caps make repeat check-ins/spins/withdrawals return 409/422/429 by design — those are
// counted as `expected_rejections`, not errors. Errors = 5xx, timeouts, network failures, or
// any 4xx that is not a known business code.
import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import exec from 'k6/execution';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const USERS = Number(__ENV.USERS || 500);
const PASSWORD = __ENV.PASSWORD || 'LoadTest!2026';
const PEAK_VUS = Number(__ENV.PEAK_VUS || 1000);

const unexpected = new Rate('unexpected_errors');
const expectedRejections = new Counter('expected_rejections');
const flowTime = new Trend('flow_duration', true);

const BUSINESS_CODES = new Set([
  'ALREADY_CLAIMED', 'DAILY_CAP_REACHED', 'RATE_LIMITED', 'INSUFFICIENT_BALANCE', 'KYC_REQUIRED',
  'WITHDRAWAL_IN_PROGRESS', 'INVALID_AMOUNT', 'INVALID_STATE_TRANSITION', 'NOT_FOUND',
]);

export const options = {
  scenarios: {
    launch: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '2m', target: PEAK_VUS },
        { duration: '5m', target: PEAK_VUS },
        { duration: '1m', target: 0 },
      ],
      gracefulRampDown: '30s',
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<500'],
    unexpected_errors: ['rate<0.01'],
    'http_req_duration{endpoint:checkin}': ['p(95)<500'],
    'http_req_duration{endpoint:spin}': ['p(95)<500'],
    'http_req_duration{endpoint:offer_click}': ['p(95)<500'],
    'http_req_duration{endpoint:withdrawal}': ['p(95)<500'],
  },
};

function body(res) {
  try { return res.json(); } catch { return {}; }
}

function classify(res) {
  const ok = res.status >= 200 && res.status < 300;
  if (ok) { unexpected.add(false); return; }
  const b = body(res);
  const code = b?.error?.code || b?.code;
  if (res.status >= 400 && res.status < 500 && BUSINESS_CODES.has(code)) {
    expectedRejections.add(1);
    unexpected.add(false);
  } else {
    unexpected.add(true);
  }
}

const tokens = {};
function token() {
  const vu = exec.vu.idInTest;
  if (tokens[vu]) return tokens[vu];
  const i = vu % USERS;
  const res = http.post(`${BASE}/v1/auth/login`, JSON.stringify({ email: `loadtest+${i}@jeetyo.test`, password: PASSWORD }),
    { headers: { 'content-type': 'application/json' }, tags: { endpoint: 'login' } });
  classify(res);
  const b = body(res);
  tokens[vu] = b?.data?.access_token || b?.access_token || b?.data?.tokens?.access_token;
  return tokens[vu];
}

export function setup() {
  const res = http.get(`${BASE}/health/live`);
  if (res.status !== 200) throw new Error(`API not reachable at ${BASE}`);
}

export default function () {
  const t = token();
  if (!t) { unexpected.add(true); sleep(1); return; }
  const h = { headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' } };
  const started = Date.now();

  group('check-in', () => {
    classify(http.get(`${BASE}/v1/checkin`, { ...h, tags: { endpoint: 'checkin' } }));
    classify(http.post(`${BASE}/v1/checkin/claim`, null, { ...h, tags: { endpoint: 'checkin' } }));
  });
  sleep(Math.random() * 2);

  group('spin', () => {
    classify(http.post(`${BASE}/v1/spin/claim`, null, { ...h, tags: { endpoint: 'spin' } }));
  });
  sleep(Math.random() * 2);

  group('offer click', () => {
    const offers = http.get(`${BASE}/v1/offers?limit=10`, { ...h, tags: { endpoint: 'offers' } });
    classify(offers);
    const list = body(offers)?.data?.data || body(offers)?.data || [];
    const offer = Array.isArray(list) && list.length ? list[Math.floor(Math.random() * list.length)] : null;
    if (offer?.id) {
      classify(http.post(`${BASE}/v1/offers/${offer.id}/click`, null, { ...h, tags: { endpoint: 'offer_click' } }));
    }
  });
  sleep(Math.random() * 2);

  group('withdrawal', () => {
    classify(http.get(`${BASE}/v1/withdrawals/options`, { ...h, tags: { endpoint: 'withdrawal' } }));
    const req = http.post(`${BASE}/v1/withdrawals`, JSON.stringify({ method: 'esewa', coins_amount: 5000 }), {
      headers: { ...h.headers, 'idempotency-key': `lt-${exec.vu.idInTest}-${exec.vu.iterationInScenario}` },
      tags: { endpoint: 'withdrawal' },
    });
    classify(req);
    const id = body(req)?.data?.withdrawal?.id || body(req)?.data?.id;
    if (id) {
      // cancel so the seeded balance is reusable (exercises lock → unlock)
      classify(http.post(`${BASE}/v1/withdrawals/${id}/cancel`, JSON.stringify({ reason: 'load test' }),
        { ...h, tags: { endpoint: 'withdrawal' } }));
    }
  });

  flowTime.add(Date.now() - started);
  check(null, { 'iteration done': () => true });
  sleep(1 + Math.random() * 3);
}
