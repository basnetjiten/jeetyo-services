#!/usr/bin/env node
// Scans a directory (Flutter repo, built web bundle, or an unpacked APK/IPA) for server secrets
// that must never ship to clients. Exit 1 on any finding.
//   node scripts/security/scan-client-secrets.mjs ../jeetyo            # Flutter source
//   unzip -q app-release.apk -d /tmp/apk && node scripts/security/scan-client-secrets.mjs /tmp/apk
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = process.argv[2];
if (!root) { console.error('usage: scan-client-secrets.mjs <dir> [--allow-server-env]'); process.exit(2); }
const allowServerEnv = process.argv.includes('--allow-server-env');
const SKIP_DIRS = new Set(['node_modules', '.git', '.dart_tool', 'build', '.gradle', 'Pods', 'dist', '.temp']);
const MAX_BYTES = 5 * 1024 * 1024;

const findings = [];
const JWT = /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const RULES = [
  [/sb_secret_[A-Za-z0-9_-]{20,}/g, 'Supabase secret key (sb_secret_)'],
  [/SUPABASE_SERVICE_ROLE_KEY\s*[=:]\s*['"]?(?!\s*$)(?!your)[A-Za-z0-9._-]{20,}/g, 'service role key assignment'],
  [/-----BEGIN (RSA |EC |)PRIVATE KEY-----(?!\\n\.\.\.)\s*[A-Za-z0-9+/]{40,}/g, 'private key'],
  [/(KYC_ENCRYPTION_KEY|KYC_HASH_KEY|JWT_(ACCESS|REFRESH|BIOMETRIC)_TOKEN_SECRET)\s*[=:]\s*['"]?(?!replace|change|your|xxx|example)[A-Za-z0-9+/=_-]{16,}/gi, 'server secret assignment'],
];

function decodeRole(jwt) {
  try { return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).role; } catch { return null; }
}

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) { walk(p); continue; }
    if (st.size > MAX_BYTES) continue;
    const rel = relative(root, p);
    if (/\.(spec|test)\.[jt]s$|_test\.(ts|dart)$/.test(rel)) continue; // fixtures
    if (allowServerEnv && /(^|\/)\.env(\.|$)/.test(rel) && !rel.endsWith('.example')) continue;
    const text = readFileSync(p).toString('latin1');
    for (const m of text.matchAll(JWT)) {
      const role = decodeRole(m[0]);
      if (role === 'service_role' || role === 'supabase_admin') findings.push([rel, `JWT with role=${role}`]);
    }
    for (const [re, label] of RULES) if (re.test(text)) { findings.push([rel, label]); re.lastIndex = 0; }
  }
}

walk(root);
if (findings.length) {
  console.log(`FAIL  ${findings.length} secret(s) found:`);
  for (const [f, l] of findings) console.log(`  ${l}: ${f}`);
  process.exit(1);
}
console.log(`PASS  no server secrets found under ${root}`);
