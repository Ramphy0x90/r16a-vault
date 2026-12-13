#!/usr/bin/env bash
# Every check of the test-backend, test-web, test-extension and security jobs, in the order CI
# runs them. The workflow calls this script, so a pass here is a pass there.
#
#   scripts/ci.sh                 all sections
#   scripts/ci.sh backend web     only those sections, in that order
#
# Sections are backend, web, extension and security. The first failing command stops the run
# with a non-zero exit. Containers it starts are removed on exit, whatever the outcome.
#
# Needs docker, rustup, openssl and Node. Missing pinned tools (Rust toolchain, sqlx-cli,
# cargo-deny) are installed on first use.
set -euo pipefail

# Pinned versions. A bump happens here and only here.
RUST_TOOLCHAIN=1.100.1
NODE_VERSION=24.22.2
SQLX_CLI_VERSION=0.9.0
CARGO_DENY_VERSION=0.20.2
WEB_EXT_VERSION=10.8.0
# The minor version production runs.
POSTGRES_IMAGE=postgres:15.20@sha256:868b5ee219026c0f34c99d696d4494ccb3705cf1a18bed1e0b9de64d9c011ccd
GARAGE_IMAGE=dxflrs/garage:v1.0.1@sha256:a5706cf1f3d7b349ac5133ec59ad8181b709270b75e5f2fa7b3e1a5c07d67137
CURL_IMAGE=curlimages/curl:8.24.0@sha256:7e4453d5b75226300a567e6b7b865d8c0da503d1550bbf5cd57849d69c8d9d4c
# The tag must match @playwright/test in extension/package.json.
PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.65.0-noble@sha256:6e3fb709361521eb27161606e6da6d2674e5e89fa16516cb37d6fdd91372273d

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
RUN_ID="${GITHUB_RUN_ID:-local}-$$"
PG_NAME="zaltys-ci-pg-$RUN_ID"
GARAGE_NAME="zaltys-ci-garage-$RUN_ID"
NPM_READY=0

step() { printf '\n=== %s\n' "$*"; }

cleanup() {
  docker rm -f "$PG_NAME" "$GARAGE_NAME" >/dev/null 2>&1 || true
  docker network rm "$GARAGE_NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT
# A cancelled CI job sends TERM. Turning it into a normal exit runs the cleanup above, which
# the workflow's former always() steps used to guarantee.
trap 'exit 143' TERM
trap 'exit 130' INT

mask() {
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then echo "::add-mask::$1"; fi
}

use_node() {
  if [ "$(node -v 2>/dev/null)" != "v$NODE_VERSION" ] && [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    # nvm.sh is not written for nounset.
    set +u
    # shellcheck disable=SC1091
    . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use "$NODE_VERSION" >/dev/null
    set -u
  fi
  [ "$(node -v 2>/dev/null)" = "v$NODE_VERSION" ] || { echo "Node $NODE_VERSION is required, found $(node -v 2>/dev/null || echo none)"; exit 1; }
}

# One npm ci per run, from the lockfile, as every Node job of the workflow does first.
npm_ci() {
  use_node
  if [ "$NPM_READY" = 0 ]; then
    step "npm ci"
    (cd "$ROOT" && npm ci --no-audit --no-fund)
    NPM_READY=1
  fi
}

use_rust() {
  # Toolchain names look like 1.100.1-x86_64-unknown-linux-gnu. Comparing the part before the
  # first dash as a whole string keeps the dots from matching any character.
  grep -qxF "$RUST_TOOLCHAIN" <<<"$(rustup toolchain list | cut -d- -f1)" ||
    rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal -c clippy -c rustfmt
  rustup component add --toolchain "$RUST_TOOLCHAIN" clippy rustfmt >/dev/null
}

cargo_tool() {
  local crate="$1" version="$2" bin="$3"
  shift 3
  # The last word of --version is the version, compared as a string, not a pattern.
  if [ "$("$bin" --version 2>/dev/null | awk '{print $NF}')" != "$version" ]; then
    cargo "+$RUST_TOOLCHAIN" install --locked "$crate" --version "$version" "$@"
  fi
}

# Throwaway PostgreSQL in the production major version. Its data lives in memory without
# fsync, because sqlx::test creates and migrates a database per test and on the runner's disk
# that made plain inserts take seconds, pushing requests past the server's 15 s timeout. Only
# durability changes, the SQL features under test are the server's own.
start_postgres() {
  step "start $POSTGRES_IMAGE"
  docker run -d --rm --name "$PG_NAME" -e POSTGRES_PASSWORD=postgres -p 127.0.0.1::5432 \
    --tmpfs /var/lib/postgresql/data:rw,size=2g \
    "$POSTGRES_IMAGE" -c fsync=off -c synchronous_commit=off -c full_page_writes=off >/dev/null
  # Probing over TCP matters. The image's init server already answers on the Unix socket and
  # is then stopped, so a socket probe can report ready before the real server listens.
  local ok=0
  for _ in $(seq 60); do
    if docker exec "$PG_NAME" pg_isready -q -h 127.0.0.1 -U postgres; then ok=1; break; fi
    sleep 1
  done
  [ "$ok" = 1 ] || { echo "PostgreSQL did not become ready"; exit 1; }
  local port
  port=$(docker port "$PG_NAME" 5432/tcp | head -1 | cut -d: -f2)
  PG_BASE="postgres://postgres:postgres@127.0.0.1:$port"
  export DATABASE_URL="$PG_BASE/postgres"
}

# Throwaway Garage in the production version, prepared by the same init script as compose.
# Keys are generated per run and never printed.
start_garage() {
  step "start Garage"
  local rpc admin key secret port
  rpc=$(openssl rand -hex 32)
  admin=$(openssl rand -hex 24)
  key="GK$(openssl rand -hex 12)"
  secret=$(openssl rand -hex 32)
  mask "$secret"
  mask "$admin"
  docker network create "$GARAGE_NAME" >/dev/null
  docker run -d --rm --name "$GARAGE_NAME" --network "$GARAGE_NAME" -p 127.0.0.1::3900 \
    --tmpfs /var/lib/garage:rw,size=2g \
    -e GARAGE_RPC_SECRET="$rpc" -e GARAGE_ADMIN_TOKEN="$admin" \
    -v "$ROOT/deploy/compose/garage/garage.toml:/etc/garage.toml:ro" \
    "$GARAGE_IMAGE" >/dev/null
  docker run --rm --network "$GARAGE_NAME" -e GARAGE_ADMIN_URL="http://$GARAGE_NAME:3903" \
    -e GARAGE_ADMIN_TOKEN="$admin" -e S3_ACCESS_KEY_ID="$key" \
    -e S3_SECRET_ACCESS_KEY="$secret" -e S3_BUCKET=zaltys \
    -v "$ROOT/deploy/compose/garage/garage-init.sh:/garage-init.sh:ro" \
    --entrypoint /bin/sh "$CURL_IMAGE" /garage-init.sh
  port=$(docker port "$GARAGE_NAME" 3900/tcp | head -1 | cut -d: -f2)
  export R16A_TEST_S3_ENDPOINT="http://127.0.0.1:$port"
  export R16A_TEST_S3_BUCKET=zaltys
  export R16A_TEST_S3_ACCESS_KEY_ID="$key"
  export R16A_TEST_S3_SECRET_ACCESS_KEY="$secret"
}

section_backend() {
  use_rust
  cargo_tool sqlx-cli "$SQLX_CLI_VERSION" sqlx --no-default-features --features postgres,rustls
  cd "$ROOT/backend"
  export SQLX_OFFLINE=true
  step "backend cargo fmt --check"
  cargo "+$RUST_TOOLCHAIN" fmt --check
  start_postgres
  start_garage
  step "backend clippy"
  cargo "+$RUST_TOOLCHAIN" clippy --all-targets --locked -- -D warnings
  step "backend tests"
  cargo "+$RUST_TOOLCHAIN" test --locked
  step "backend sqlx offline cache matches the queries"
  DATABASE_URL="$PG_BASE/sqlx_prepare" cargo "+$RUST_TOOLCHAIN" sqlx database setup
  DATABASE_URL="$PG_BASE/sqlx_prepare" SQLX_OFFLINE=false \
    cargo "+$RUST_TOOLCHAIN" sqlx prepare --check -- --all-targets --locked
  cleanup
}

section_web() {
  npm_ci
  cd "$ROOT"
  step "vault-core format, types, tests"
  npm run format:check --workspace @zaltys/vault-core
  npm run typecheck --workspace @zaltys/vault-core
  npm test --workspace @zaltys/vault-core
  cd "$ROOT/web"
  step "web sync-shared, lint, tests"
  npm run sync-shared
  npm run lint
  npm test
}

section_extension() {
  npm_ci
  cd "$ROOT/extension"
  step "extension typecheck, format, unit tests"
  npm run typecheck
  npm run format:check
  npm test
  step "extension Firefox build and web-ext lint"
  npm run build:firefox
  npx --yes "web-ext@$WEB_EXT_VERSION" lint --source-dir .output/firefox-mv3
  # Chromium needs system libraries the self-hosted runner lacks, so it runs in Playwright's
  # image instead of installing packages on the runner host.
  step "extension Chromium end to end tests"
  npx wxt build -b chrome
  docker run --rm --ipc=host --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI=1 \
    -v "$ROOT:/work" -w /work/extension \
    "$PLAYWRIGHT_IMAGE" npx playwright test extension.spec.ts
}

# OWASP Dependency Check and Trivy stay as workflow actions, they need the NVD key and their
# own vulnerability databases.
section_security() {
  use_rust
  cargo_tool cargo-deny "$CARGO_DENY_VERSION" cargo-deny
  step "cargo deny"
  (cd "$ROOT/backend" && cargo deny check)
  use_node
  step "npm audit"
  # The workspace root lockfile covers web, the extension and the shared packages.
  (cd "$ROOT" && npm audit --omit=dev --audit-level=high)
}

sections=("$@")
[ "${#sections[@]}" -gt 0 ] || sections=(backend web extension security)
for s in "${sections[@]}"; do
  case "$s" in
    backend | web | extension | security) "section_$s" ;;
    *) echo "unknown section: $s (expected backend, web, extension or security)"; exit 2 ;;
  esac
done
step "ci.sh passed: ${sections[*]}"
