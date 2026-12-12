#!/usr/bin/env bash
# Daily logical backup → encrypted → private Supabase Storage bucket, 30-day retention.
# Complements (does not replace) Supabase's managed daily backups + PITR.
#
# Required env:
#   DATABASE_URL            Postgres connection string (Session pooler, port 5432) — Dashboard → Connect
#   SUPABASE_URL            https://<ref>.supabase.co
#   SUPABASE_SERVICE_ROLE_KEY
#   BACKUP_ENCRYPTION_KEY   long random passphrase (store in a password manager; needed to restore)
# Optional: BACKUP_BUCKET (default db-backups), BACKUP_RETENTION_DAYS (default 30)
#
# Restore (see RUNBOOK.md §Restore):
#   openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_ENCRYPTION_KEY -in X.dump.enc -out X.dump
#   pg_restore --clean --if-exists --no-owner --no-privileges -d "$TARGET_DATABASE_URL" X.dump
set -euo pipefail

: "${DATABASE_URL:?}"; : "${SUPABASE_URL:?}"; : "${SUPABASE_SERVICE_ROLE_KEY:?}"; : "${BACKUP_ENCRYPTION_KEY:?}"
BUCKET="${BACKUP_BUCKET:-db-backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
STAMP="$(date -u +%Y-%m-%dT%H%M%SZ)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
FILE="jeetyo-${STAMP}.dump.enc"
AUTH=(-H "Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}" -H "apikey: ${SUPABASE_SERVICE_ROLE_KEY}")

echo "▶ pg_dump (custom format: public, auth, storage metadata)"
pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges \
  --schema=public --schema=auth --schema=storage \
  --file="$WORK/db.dump"

echo "▶ encrypt"
openssl enc -aes-256-cbc -salt -pbkdf2 -iter 200000 -pass env:BACKUP_ENCRYPTION_KEY \
  -in "$WORK/db.dump" -out "$WORK/$FILE"
SIZE=$(wc -c < "$WORK/$FILE")

echo "▶ ensure private bucket ${BUCKET}"
curl -sf "${AUTH[@]}" -H 'content-type: application/json' -X POST "$SUPABASE_URL/storage/v1/bucket" \
  -d "{\"id\":\"${BUCKET}\",\"name\":\"${BUCKET}\",\"public\":false}" >/dev/null 2>&1 || true

echo "▶ upload ${FILE} (${SIZE} bytes)"
curl -sf "${AUTH[@]}" -H 'content-type: application/octet-stream' -H 'x-upsert: false' \
  --data-binary "@$WORK/$FILE" "$SUPABASE_URL/storage/v1/object/${BUCKET}/${FILE}" >/dev/null

echo "▶ retention: delete backups older than ${RETENTION_DAYS} days"
CUTOFF=$(date -u -d "-${RETENTION_DAYS} days" +%Y-%m-%d 2>/dev/null || date -u -v-"${RETENTION_DAYS}"d +%Y-%m-%d)
OLD=$(curl -sf "${AUTH[@]}" -H 'content-type: application/json' -X POST "$SUPABASE_URL/storage/v1/object/list/${BUCKET}" \
  -d '{"prefix":"","limit":1000,"sortBy":{"column":"name","order":"asc"}}' \
  | python3 -c "import json,sys; c=sys.argv[1]; print(json.dumps([o['name'] for o in json.load(sys.stdin) if o['name'].startswith('jeetyo-') and o['name'][7:17] < c]))" "$CUTOFF")
if [ "$OLD" != "[]" ]; then
  curl -sf "${AUTH[@]}" -H 'content-type: application/json' -X DELETE "$SUPABASE_URL/storage/v1/object/${BUCKET}" \
    -d "{\"prefixes\":${OLD}}" >/dev/null
  echo "  removed: ${OLD}"
fi
echo "✔ backup complete: ${BUCKET}/${FILE}"
