#!/bin/sh
# Prepares the single Garage node for Zaltys through the v1 admin API. Every step is
# idempotent, so the one-shot service can run on every `docker compose up`.
#   1. assign the node a role and apply the first layout, once
#   2. import the access key from .env
#   3. create the bucket and allow only that key on it, without owner rights
# Secrets arrive in the environment and are never printed. Paths and parameters follow the
# v1.0.1 router source, which differs from its OpenAPI file (globalAlias, not alias).
set -eu

: "${GARAGE_ADMIN_TOKEN:?}" "${S3_ACCESS_KEY_ID:?}" "${S3_SECRET_ACCESS_KEY:?}" "${S3_BUCKET:?}"
admin="${GARAGE_ADMIN_URL:-http://garage:3903}"
capacity="${GARAGE_CAPACITY_BYTES:-10000000000}"

api() {
  method="$1" path="$2"
  shift 2
  curl -sS -o /tmp/body -w '%{http_code}' -X "$method" \
    -H "Authorization: Bearer $GARAGE_ADMIN_TOKEN" -H 'Content-Type: application/json' \
    "$admin/v1$path" "$@"
}

# Garage pretty prints its JSON. Collapsing whitespace lets sed read single fields.
body() { tr -d ' \n\r\t' </tmp/body; }

i=0
until [ "$(curl -s -o /dev/null -w '%{http_code}' "$admin/health")" = "200" ] || \
      [ "$(api GET /status)" = "200" ]; do
  i=$((i + 1))
  [ "$i" -gt 60 ] && { echo "garage admin API did not come up"; exit 1; }
  sleep 1
done

[ "$(api GET /status)" = "200" ] || { echo "status request refused"; exit 1; }
node=$(body | sed -n 's/.*"node":"\([0-9a-f]*\)".*/\1/p')
layout=$(body | sed -n 's/.*"layoutVersion":\([0-9]*\).*/\1/p')
[ -n "$node" ] || { echo "could not read the node id"; exit 1; }

if [ "${layout:-0}" = "0" ]; then
  code=$(api POST /layout --data "[{\"id\":\"$node\",\"zone\":\"dc1\",\"capacity\":$capacity,\"tags\":[]}]")
  [ "$code" = "200" ] || { echo "layout staging failed ($code)"; exit 1; }
  code=$(api POST /layout/apply --data '{"version":1}')
  [ "$code" = "200" ] || { echo "layout apply failed ($code)"; exit 1; }
  echo "layout applied"
fi

# An existing key answers with an error, which is fine as long as the key is there afterwards.
api POST /key/import --data "{\"name\":\"zaltys\",\"accessKeyId\":\"$S3_ACCESS_KEY_ID\",\"secretAccessKey\":\"$S3_SECRET_ACCESS_KEY\"}" >/dev/null
[ "$(api GET "/key?id=$S3_ACCESS_KEY_ID")" = "200" ] || { echo "access key missing after import"; exit 1; }

if [ "$(api GET "/bucket?globalAlias=$S3_BUCKET")" != "200" ]; then
  code=$(api POST /bucket --data "{\"globalAlias\":\"$S3_BUCKET\"}")
  [ "$code" = "200" ] || { echo "bucket creation failed ($code)"; exit 1; }
fi
bucket=$(body | sed -n 's/^{"id":"\([0-9a-f]*\)".*/\1/p')
[ -n "$bucket" ] || { echo "could not read the bucket id"; exit 1; }

code=$(api POST /bucket/allow --data "{\"bucketId\":\"$bucket\",\"accessKeyId\":\"$S3_ACCESS_KEY_ID\",\"permissions\":{\"read\":true,\"write\":true,\"owner\":false}}")
[ "$code" = "200" ] || { echo "granting the key failed ($code)"; exit 1; }
echo "garage ready"
