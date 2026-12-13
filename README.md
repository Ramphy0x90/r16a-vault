# r16a-vault

A self-hosted, zero-knowledge credential vault. You keep logins (name, website, username, password, optional authenticator secret) in an account. Every entry is encrypted on your device before it is sent, so the server stores your vault contents only as ciphertext it cannot read. The operator of a server can still see account metadata: your username, sign in times, devices and client networks. [docs/OPERATING.md](docs/OPERATING.md) lists exactly what.

| Part | Stack | Path |
|---|---|---|
| Backend | Rust 2024, axum 0.8, sqlx 0.9, PostgreSQL 13 or later (CI tests on 15, the cluster version) | `backend/` |
| Web app | Angular 22 (standalone, signals, zoneless), libsodium | `web/` |
| Mobile app | Flutter 3.44, Riverpod 3, go_router, libsodium | `mobile/` |
| Browser extension | Manifest V3 for Chromium 121+ and Firefox 140+, WXT, libsodium | `extension/` |
| Shared client code (crypto, TOTP, generator, URL matching) and design tokens | TypeScript, npm workspace | `packages/` |
| Shared crypto test vectors and wordlist | | `shared/` |
| Compose and Kubernetes | | `deploy/` |
| Specification and threat model | | `docs/SPEC.md` |
| OpenAPI document | | `docs/openapi.json` |

## How it works

At sign-up the client generates a random 32-byte **vault key**. Your master password goes through Argon2id (64 MiB, 3 passes) on your device to produce a master key. That master key is split with libsodium's KDF into an **auth key** and a **wrap key**.

- The **auth key** is all the server ever sees of your password. The server stores only a peppered Argon2id hash of it.
- The **wrap key** encrypts the vault key. The server keeps that wrapped copy, but can't open it.

Every credential becomes two XChaCha20-Poly1305 blobs. A *meta* blob (name, URL, username) is decrypted for the list. A *secret* blob (password, authenticator secret) is decrypted only when you reveal or copy it, or show a code. Each blob is bound to its row ID and field through the associated data, so the server can't swap blobs undetected. Changing your master password only re-wraps the vault key.

Sessions use opaque random tokens; the server stores only their SHA-256. The web app receives the token as a `__Host-` HttpOnly, `SameSite=Strict` cookie, and mobile keeps it in platform secure storage. A session alone never yields the wrapped vault key, which is only returned after a password proof (login or unlock). Auto-lock drops the vault key from memory.

Optional single sign-on with Authentik (or any OIDC provider) only proves who you are. You still unlock with your master password, because the server can never derive your vault key. Details, the threat model and every deviation from the brief are in [docs/SPEC.md](docs/SPEC.md).

## Run it locally

There are two ways: everything in Docker, or mix and match, where you choose which parts run in Docker and which run natively.

### Everything in Docker (closest to production)

```sh
cd deploy/compose
cp .env.example .env          # fill in every value, e.g. with: openssl rand -base64 48
docker compose up -d --build  # http://localhost:8080
docker compose down           # stop (add -v to also delete the database)
```

> **Upgrading from PostgreSQL 18.** Both compose stacks now run PostgreSQL 15.20, the version production runs. A database volume created by the earlier `postgres:18` image cannot be opened by 15. The `db` container stops with `initdb: error: directory "/var/lib/postgresql/data" exists but is not empty` and leaves the old data alone. Delete the old volume once:
>
> - Dev stack: `docker compose -f docker-compose.dev.yml --profile backend --profile web down -v`. This also empties the dev Garage, so the dev accounts and files are gone.
> - Prod-like stack: if the data matters, export it from the vault apps first, or `pg_dump` it while the old image still runs. A dump made by `pg_dump` 18 can contain settings 15 rejects (such as `SET transaction_timeout`), so check it before restoring. Then `docker compose down`, and `docker volume rm compose_pgdata`, using your project name in place of `compose`. Plain `down -v` also deletes the Garage volumes and every stored file.

### Mix and match for development

`deploy/compose/docker-compose.dev.yml` always starts PostgreSQL. Profiles add the backend and the web app in Docker. Everything uses throwaway dev credentials and binds to 127.0.0.1 only.

**1. Database** (always needed)

```sh
cd deploy/compose
docker compose -f docker-compose.dev.yml up -d
```

This starts PostgreSQL 15.20, the production version, on `127.0.0.1:5432`. The `r16a` database and both roles are created on first start. If you already run a Postgres on 5432, use another port with `R16A_DEV_DB_PORT=5433` and change the URLs in `backend/.env` to match.

**2. Backend.** Pick one of these.

```sh
# Natively
cd backend
cp .env.example .env    # dev values that match the dev database
cargo run               # http://127.0.0.1:8081, runs migrations on start

# Or in Docker
cd deploy/compose
docker compose -f docker-compose.dev.yml --profile backend up -d --build
```

Debug builds read `backend/.env` automatically; release builds and containers only read real environment variables. Queries compile against the committed `.sqlx` cache, so building doesn't need the database.

**3. Web app.** Pick one of these.

```sh
# Natively, with hot reload. Installs run from the repo root, which is an npm workspace.
npm ci
cd web
ng serve                # or: npm start. Opens on http://localhost:4200 and proxies /api to 127.0.0.1:8081

# Or in Docker, the production nginx build with the real CSP headers
cd deploy/compose
docker compose -f docker-compose.dev.yml --profile web up -d --build    # http://localhost:8080
```

The Docker web container uses host networking and proxies `/api` to `127.0.0.1:8081`, so it works with either backend. The dev backend accepts both origins (4200 through `R16A_PUBLIC_URL`, 8080 through `R16A_EXTRA_ORIGINS`). The backend refuses `R16A_EXTRA_ORIGINS` unless the dev cookie mode is on.

Profiles combine, e.g. `--profile backend --profile web`. To stop, run `docker compose -f docker-compose.dev.yml --profile backend --profile web down`, and add `-v` to wipe the dev database.

**4. Mobile**

```sh
cd mobile
flutter run
```

On the sign-in screen, enter the server address:
- Android emulator: `http://10.0.2.2:8080` (or `:4200`)
- iOS simulator: `http://localhost:8080`

Plain HTTP is accepted only for these local addresses, and only in debug builds.

**Backend tests** use the dev database's superuser:

```sh
cd backend
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres cargo test
```

Running the pieces natively needs:
- Rust 1.94 or newer
- Node 24.15 or newer (an Angular 22 requirement)
- Flutter 3.44 with Dart 3.12
- `sqlx-cli`, only if you change queries

Plain HTTP on localhost can't use `__Host-` cookies, so every local setup runs with `R16A_DEV_INSECURE_COOKIE=true`. The backend refuses that flag when `R16A_PUBLIC_URL` uses https.

## Configuration (backend)

All settings are environment variables, validated at startup. Secrets have no defaults, and a missing or invalid one stops the process with a message naming the variable (never its value).

| Variable | Default | Meaning |
|---|---|---|
| `R16A_DATABASE_URL` | required | Runtime role connection. |
| `R16A_MIGRATE_DATABASE_URL` | `R16A_DATABASE_URL` | Owner role connection, used by `migrate`. |
| `R16A_PUBLIC_URL` | required | Exact public origin. Checked against `Origin` for CSRF. |
| `R16A_PRELOGIN_SECRET` | required, at least 32 chars | Keys the fake prelogin salts and the throttle table. |
| `R16A_AUTH_PEPPER` | unset | Argon2 secret for stored auth hashes. Keep it out of database backups, and never change it (existing logins would stop working). |
| `R16A_BIND` | `0.0.0.0:8081` | Listen address. |
| `R16A_SESSION_IDLE_SECS` / `R16A_SESSION_ABSOLUTE_SECS` | `1800` / `43200` | Session idle timeout and absolute lifetime. |
| `R16A_TRUSTED_PROXY_CIDRS` | none | Only peers in these ranges may set `X-Forwarded-For`. |
| `R16A_REGISTRATION_ENABLED` | `true` | Turn off after creating your account. |
| `R16A_PRIVACY_URL` | unset | Your privacy notice. Both apps link to it when set. Start from `docs/PRIVACY_NOTICE_TEMPLATE.md`. |
| `R16A_RATE_LIMIT_BURST` / `R16A_RATE_LIMIT_PERIOD_MS` | `10` / `6000` | Per-IP limit for password proofs. Prelogin gets three times the burst. |
| `R16A_DEV_INSECURE_COOKIE` | `false` | Plain HTTP on localhost only. |
| `R16A_EXTRA_ORIGINS` | none | Further origins allowed by the CSRF check, comma separated. Development only, refused unless `R16A_DEV_INSECURE_COOKIE` is on. |
| `R16A_MIGRATE_ON_START` | `false` | Convenience for local runs. Production uses the `migrate` command. |
| `R16A_LOG_FORMAT` | `json` | `pretty` for development. |
| `R16A_EXPOSE_OPENAPI` | `false` | Serves `/api/v1/openapi.json`. |
| `R16A_OIDC_ENABLED` | `false` | Turns on single sign-on. |
| `R16A_OIDC_ISSUER_URL`, `R16A_OIDC_CLIENT_ID`, `R16A_OIDC_CLIENT_SECRET` | required with OIDC | Provider settings. |
| `R16A_OIDC_DISPLAY_NAME` | `Authentik` | Button label. |
| `R16A_OIDC_SCOPES` | `openid profile` | Extra scopes. |
| `R16A_OIDC_MOBILE_REDIRECT` | `<R16A_PUBLIC_URL>/app/oidc-callback` | Verified https link that hands the mobile sign-in code to the app. Must be https on `R16A_PUBLIC_URL`. |
| `R16A_EXTENSION_ORIGINS` | none | Optional. Restricts which browser extension origins may sign in (`chrome-extension://<id>`, `moz-extension://<uuid>`), comma separated. Empty accepts any well formed extension origin, which store installs need. Extension requests are accepted only without a session cookie. |
| `R16A_OIDC_EXTENSION_REDIRECTS` | none | Exact `identity.getRedirectURL('oidc')` values of the extension, for single sign-on from it. Shown on the extension's settings page. |
| `R16A_S3_ENDPOINT`, `R16A_S3_BUCKET`, `R16A_S3_ACCESS_KEY_ID` | unset | Object storage for encrypted files (Garage v1). Set all of them or none. None disables files while notes keep working. |
| `R16A_S3_SECRET_ACCESS_KEY` | required with the group above | Garage secret key. No default, placeholders and repetitive values are refused. |
| `R16A_S3_REGION` | `garage` | Region sent with S3 requests. |
| `R16A_FILE_MAX_BYTES` | `26214400` (25 MiB) | Largest plaintext file. Raise `R16A_FILE_BODY_LIMIT` on the web image with it. |
| `R16A_STORAGE_QUOTA_BYTES` | `524288000` (500 MiB) | Ciphertext bytes per user, including unfinished uploads. |
| `R16A_MAX_NOTES` / `R16A_MAX_FILES` / `R16A_MAX_PENDING_UPLOADS` | `1000` / `1000` / `4` | Per user caps. |
| `R16A_FILE_TRANSFER_TIMEOUT_SECS` | `300` | Timeout of the file content routes. Every other route keeps 15 s. |
| `R16A_FILE_PENDING_TTL_SECS` | `3600` | Unfinished uploads older than this are removed with their objects. Must exceed the transfer timeout. |
| `R16A_FILE_UPLOAD_CONCURRENCY` | `16` | Uploads streaming through one replica at once. |

**Mobile single sign-on uses verified links.** The callback is `https://zaltys.app/app/oidc-callback`, and Android and iOS give it only to the app the domain vouches for. To make it work:

- Set `R16A_ANDROID_CERT_FINGERPRINTS` (SHA-256 of the release signing key, from Play Console under App signing) and `R16A_APPLE_APP_IDS` (`"<TeamID>.dev.r16a.r16aVault"`) on the web container, which then serves `/.well-known/assetlinks.json` and `/.well-known/apple-app-site-association`.
- In Apple Developer, enable Associated Domains for the app ID.
- The host is fixed at build time and is `zaltys.app` by default. To build for another server, set `--dart-define=ZALTYS_SSO_HOST=…`, `-PssoHost=…` for Android and `SSO_HOST` in the iOS build settings, all to the same host.
- Requires iOS 17.4 or later. Older iOS and other servers show a message and fall back to username sign-in.
- Debug builds signed with the debug key are not in `assetlinks.json` unless you add that key's fingerprint too.

Commands: `r16a-vault-backend serve` (the default), `migrate`, and `healthcheck`, which the distroless image uses because it has no shell or curl.

### Authentik

Create an OAuth2/OpenID provider with:
- Client type **confidential**
- Redirect URI `https://<your host>/api/v1/auth/oidc/callback`
- Scopes `openid profile`
- Signing key RS256

Set the issuer URL to the provider's `/application/o/<slug>/` URL. Accounts link on issuer plus subject, never on email. On first sign-in the user picks a username and master password; later sign-ins land on the unlock screen.

## Tests and checks

```sh
# Backend: sqlx::test integration tests for every endpoint, cross-user isolation,
# throttling, expiry, CSRF (also for extension origins), OIDC against a mock provider, and
# notes and files against a real Garage. The file tests need the dev compose Garage
# (docker compose -f deploy/compose/docker-compose.dev.yml up -d), or R16A_TEST_S3_* set.
cd backend
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check
cargo deny check
cargo audit --ignore RUSTSEC-2023-0071

# After changing a query, refresh the offline cache used by Docker builds
cargo sqlx prepare -- --all-targets

# After changing the API, refresh docs/openapi.json
R16A_WRITE_OPENAPI=1 cargo test --test openapi

# Shared client code, including the shared crypto vectors (notes, file keys and file content), TOTP, generator
# statistics and URL matching with Public Suffix List cases
npm test --workspace @zaltys/vault-core

# Web: guards, clipboard, auto-lock, the reveal/copy components, documents and file crypto
cd web && npm test && npm run lint && npm run format:check

# Browser extension: unit tests, Chromium end to end tests, live flow (see extension/README.md)
cd extension && npm test && npm run test:e2e

# Mobile: 53 tests, including the shared vectors, TOTP, generator, and credential tile widgets
cd mobile && flutter test && flutter analyze

# Mobile flows against a running server
R16A_LIVE_URL=http://localhost:8080 flutter test test/live_api_test.dart

# Interop guard: recompute every libsodium vector with RustCrypto
cd shared/tools/vector-verify && cargo run --release

# Regenerate the vectors (only when the protocol changes, on both clients)
cd shared/scripts && npm ci && npm run generate

# Kubernetes manifests
docker run --rm -v "$PWD/deploy/k8s":/m:ro ghcr.io/yannh/kubeconform -strict -summary \
  -ignore-filename-pattern 'kustomization|sops' /m

# Image scan
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy image \
  --severity HIGH,CRITICAL r16a-vault-web:local
```

### Manual end-to-end checklist

Against `docker compose up`, with the browser's network tab open:

1. Open <http://localhost:8080>; you land on **Sign in**. Create an account and read the warning that the master password can't be recovered.
2. The empty vault shows **Add credential**. Add one with a website such as `example.com` (it becomes `https://example.com/`) and authenticator secret `JBSWY3DPEHPK3PXP`. The dialog previews the current code.
3. Expand the row. Reveal the password (the eye button reads as pressed); it hides again after 30 seconds. Copy the username, password and code. The toast says the clipboard will be cleared in 30 seconds.
4. **Show code** shows a grouped live code with a countdown.
5. In **Generator**, try password and passphrase modes, check the entropy label, and use **Use in a new credential**.
6. In **Settings**, switch the theme and reload; the choice is kept. Reloading also locks the vault: unlock with your password.
7. Press **Lock**, then unlock. Change the master password; signing in with the old one now fails and the new one works, and your entries are still there.
8. Delete the credential (the confirmation names it). Delete the account by typing the username and password; signing in now fails.
9. In the network tab, check that no request or response contains a credential field, the master password, or the session token. Bodies hold only base64 ciphertext, key proofs and salts.

## Browser extension

`extension/` holds a Manifest V3 extension for Chromium browsers and Firefox. It unlocks the vault from the toolbar, fills logins on https pages when you click Fill, copies passwords and one-time codes, and generates passwords. The server accepts it without configuration. Build, load and test instructions are in [extension/README.md](extension/README.md), and the design is in [docs/EXTENSION_SPEC.md](docs/EXTENSION_SPEC.md).

## Running it for other people

If you host accounts for anyone beyond your household you are responsible for their personal data. Read [docs/OPERATING.md](docs/OPERATING.md) for what the server stores, retention, backups, answering user requests, incident handling and the steps before publishing the mobile apps, and publish a privacy notice based on [docs/PRIVACY_NOTICE_TEMPLATE.md](docs/PRIVACY_NOTICE_TEMPLATE.md).

## Deploy to Kubernetes

`deploy/k8s` follows the same layout as the other r16a apps: a Deployment and Service per image, one Ingress on `zaltys.app` (`/api` to the backend, everything else to the web app) with cert-manager and Traefik, and the shared PostgreSQL in `r16a-databases`.

```sh
# 1. Database and roles on the shared PostgreSQL (once)
kubectl -n r16a-databases exec -i deploy/postgres -- psql -U postgres \
  -v owner_pw='...' -v app_pw='...' < deploy/k8s/provision.sql

# 2. Namespace, registry pull secret and app secret (once)
kubectl create namespace r16a-vault
kubectl -n r16a-vault create secret docker-registry registry-r16a-vault \
  --docker-server=registry.r16a.cloud --docker-username=... --docker-password=...
cp deploy/k8s/secret.example.yaml deploy/k8s/secret.yaml   # fill in, it is git ignored
kubectl apply -f deploy/k8s/secret.yaml

# 3. Build, push, deploy
docker build -t registry.r16a.cloud/r16a-vault-backend:latest backend
docker build -t registry.r16a.cloud/r16a-vault-web:latest -f web/Dockerfile .
docker push registry.r16a.cloud/r16a-vault-backend:latest
docker push registry.r16a.cloud/r16a-vault-web:latest
kubectl apply -f deploy/k8s/networkpolicy.yaml -f deploy/k8s/backend.yaml -f deploy/k8s/web.yaml -f deploy/k8s/ingress.yaml
kubectl -n r16a-vault rollout restart deploy   # on later releases
```

Files are off until object storage is set up, and notes work without it. To turn files on, create the Garage bucket and key ([docs/OPERATING.md](docs/OPERATING.md) section 9), then add all four keys to `deploy/k8s/secret.yaml` and restart the backend:

```sh
# S3_ENDPOINT           http://192.168.1.111:3900 (or 192.168.1.112, both allowed by networkpolicy.yaml)
# S3_BUCKET             zaltys
# S3_ACCESS_KEY_ID      GK followed by 24 hex characters
# S3_SECRET_ACCESS_KEY  64 hex characters
kubectl apply -f deploy/k8s/secret.yaml
kubectl -n r16a-vault rollout restart deployment/r16a-vault-backend
```

All four are optional in `backend.yaml`, so a Secret without them starts the backend with files off. Setting only some of them stops the backend at startup with an error naming the missing ones.

Migrations run in an init container of the backend pod with the schema owner credentials; the server container itself only gets the runtime role. Both containers run as non root with a read only filesystem and no capabilities.

`R16A_TRUSTED_PROXY_CIDRS` in `backend.yaml` trusts the private ranges (Traefik pods) and Cloudflare's published ranges, so the per IP rate limit sees real client addresses. That assumes Traefik is configured to trust Cloudflare's forwarded headers (`forwardedHeaders.trustedIPs`); otherwise all clients share Cloudflare's addresses for rate limiting. Keep the Cloudflare list in sync with https://www.cloudflare.com/ips.

## Known limitations

- **Web delivery trust.** Whoever controls the server can serve modified JavaScript that captures your master password. That's true of every browser-based end-to-end encrypted app. The strict CSP, Trusted Types and SRI make injection harder, not impossible; the mobile app isn't exposed this way.
- **No rollback protection.** A malicious server can't read or swap entries, but it can delete them or replay an older version of the same entry.
- **Metadata.** The server sees how many entries, notes and files you have, rough blob sizes, each file's size to 64 KiB, which credential a file is attached to, timestamps, IP addresses and user agents (DOCUMENTS_SPEC 2.3).
- **Files on mobile.** Opening a file in another app needs a plaintext copy in the app's private temporary folder. It is deleted when you leave the file, on lock and at the next start, but the other app keeps its own copy, and flash storage does not erase deleted data securely. Previews of images and PDFs stay in memory.
- **Backups.** Database backups no longer hold everything. Encrypted file content lives in the Garage bucket, which needs its own backup taken with the database (docs/OPERATING.md).
- **Memory.** JavaScript and Dart strings can't be wiped. Byte buffers and libsodium keys are wiped and plaintext is dropped quickly, but this is best effort.
- **Clipboard on web.** If the browser blocks reading the clipboard, it's cleared after 30 seconds regardless, which can erase something you copied later. OS clipboard managers may keep copies.
- **Username enumeration** is possible through registration (the "taken" message). It's rate limited; turn off registration after setup.
- **Rate limits are per replica.** The per-account backoff is global (stored in the database). Under a distributed guessing attack, anonymous sign in to one account can be slowed to about one attempt a minute; unlocking an existing session is never affected.
- **Ingress is open inside the cluster.** The only NetworkPolicy limits the backend's egress (DNS, PostgreSQL, Garage). Anything that can reach the backend Service from inside the cluster or LAN can also set `X-Forwarded-For`. Per account throttling still applies.
- **No project licence or security contact yet.** Add a `LICENSE` and `SECURITY.md` before sharing the code.
- **No account recovery**, by design. A forgotten master password means a lost vault.
- **Not yet done:** editing a credential, linking an existing local account to OIDC, export, QR import of authenticator secrets, biometric unlock, a browser extension.
- **Mobile** was tested with unit, widget and live API tests and a debug APK build. It hasn't been run on a device or emulator, and the iOS build hasn't been tried.
- **OIDC** was tested against a mock provider that signs real RS256 tokens, not against a live Authentik instance.
