# backend

The Zaltys API server. Rust 2024 (MSRV 1.94.1), axum 0.8, sqlx 0.9 on PostgreSQL 13 or later, crate `r16a-vault-backend`. API contract and data model are in `docs/SPEC.md` sections 4 to 7.

## Rules specific to this folder

- `#![forbid(unsafe_code)]`. Clippy runs with `-D warnings`, rustfmt `max_width = 120`, `cargo deny check` must pass (`deny.toml` ignores RUSTSEC-2023-0071 and RUSTSEC-2026-0543 with stated reasons). MSRV is 1.94.1, which the AWS crates need.
- Handlers do HTTP only, `service.rs` holds the rules, repositories hold SQL only. In `auth/` the users SQL lives in `users.rs`.
- SQL goes through `sqlx::query!` macros so it is checked at compile time. The offline cache in `.sqlx/` is committed and must be refreshed after any query change.
- Request bodies use `ApiJson<T>` (`http/json.rs`), never axum's `Json` extractor, so framework errors that may echo input never reach the client. DTOs carry `#[serde(deny_unknown_fields)]`.
- Binary fields arrive as base64 and are checked by `http/wire.rs` (length, version byte). The server never inspects ciphertext beyond the envelope.
- Errors are `AppError` (`error/mod.rs`), rendered as RFC 9457 problem+json with `type` `urn:r16a:problem:<slug>` and a `requestId`. `Internal(String)` is logged, never shown. Never put secrets or input values into an error.
- Proof endpoints (anything that verifies an `authKey`) must call `state.ip_limiter.check(ip)` and go through `auth::service::verify_proof`, which claims throttle buckets before Argon2 runs. Prelogin and OIDC redirects use `state.prelogin_limiter`.
- **Never modify a migration that already exists. Every schema change is a new migration file.**
- Credential, folder, note and file queries always filter on the session's `user_id`. Not found and not owned both return 404. A credential's `folder_id` is a composite foreign key with `user_id`, so a foreign folder fails the key and is mapped to 404. Deleting a folder clears `folder_id` in the service first, because `on delete set null (column)` needs PostgreSQL 15.

## Module layout

`main.rs` (subcommands `serve`, `migrate`, `healthcheck`), `app.rs` (router and middleware order), `config/` (env parsing, fail fast), `error/`, `http/` (CSRF, client IP, rate limiter, request id, JSON and base64 wire helpers), `auth/` (prelogin, register, login, unlock, logout, throttle, username normalisation), `sessions/` (token issue and rotation, `AnySession` and `FullSession` extractors, cleanup task), `account/` (`/me`, sessions list, change password, delete), `credentials/`, `folders/` (encrypted folder names, decision 031), `notes/` (secure notes with a version counter), `files/` (file rows, streamed upload and download, quota, and `tasks.rs` with the deletion queue, unfinished upload expiry and orphan sweep), `storage/` (the only code that talks to S3, `ObjectStore` and the `ChannelBody` that streams uploads), `oidc/`, `crypto/` (server hashing and HMAC only, no vault crypto), `openapi.rs`, `state.rs`.

## How to do common tasks

**Add an endpoint end to end**
1. DTOs in the module's `dto.rs` with `deny_unknown_fields`, `utoipa::ToSchema`, and a redacting `Debug` for any key material.
2. Handler in `handlers.rs` with a `#[utoipa::path(...)]` annotation. Take `FullSession` (unlocked only) or `AnySession` (also `pre_auth`), `State<AppState>` and `ApiJson<T>`.
3. Rules in `service.rs`, SQL in `repository.rs` with `sqlx::query!`.
4. Route it in `app.rs` under the `api` router. Cookie requests that change state pass the CSRF layer automatically.
5. Register the handler in `openapi.rs` `paths(...)`, then refresh `docs/openapi.json` with `R16A_WRITE_OPENAPI=1 cargo test --test openapi`.
6. Integration tests in `tests/<feature>.rs` with `#[sqlx::test]`, covering auth failure, invalid input and cross-user access.

**Add a migration.** Create `migrations/<timestamp>_<name>.sql`. Never edit an existing migration, applied or not, always add a new one (see Gotchas). Write SQL that runs on PostgreSQL 15, the production version. Migrations run as the schema owner. The runtime role only gets `select, insert, update, delete` through default privileges, so a migration needing other grants must state them.

**Refresh the sqlx cache.** `SQLX_OFFLINE=false DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/r16a cargo sqlx prepare -- --all-targets`. Check with `cargo sqlx prepare --check -- --all-targets`.

**Client kinds.** `ClientKind` is `web` (cookie), or `mobile` and `extension` (bearer token in the body, one time OIDC codes). Use `ClientKind::uses_bearer` rather than matching on mobile. Sessions record their client in `sessions.client` (migration 0004).

**Add a config value.** Parse it in `config/mod.rs` with a clear error naming the variable, never its value. Secrets go through `secret_bytes` (no default, length, placeholder and repetition checks). Document it in the README config table.

## Files and object storage

DOCUMENTS_SPEC 5 to 7. The S3 group `R16A_S3_ENDPOINT`, `R16A_S3_BUCKET`, `R16A_S3_ACCESS_KEY_ID`, `R16A_S3_SECRET_ACCESS_KEY` is all or nothing, and none means files are off (`state.store` is `None`, routes answer 503). Empty values count as unset. A partial set fails startup with `ConfigError::Incomplete`, which names every missing variable. Uploads reserve quota at `POST /files` under `lock_user_quota`, then `PUT .../content` must send exactly the declared length, which `files::service::stream_to_store` counts while it pumps axum frames through `ChannelBody` into `put_object`. `/files/{id}/content` lives in its own router with its own body limit and timeout, every other route keeps `with_json_limits`. Deleting a `files` row in any way queues its object through the `files_enqueue_object_deletion` trigger, and `files::tasks` drains the queue.

## Config

Env vars are `R16A_*`. Required are `R16A_DATABASE_URL`, `R16A_PUBLIC_URL` and `R16A_PRELOGIN_SECRET`. `R16A_EXTENSION_ORIGINS` optionally restricts which extension origins may sign in (empty accepts any well formed one, decision 029). `R16A_OIDC_EXTENSION_REDIRECTS` is an exact allowlist, empty by default. `R16A_AUTH_PEPPER` is optional but must never change once accounts exist. The full table is in the README. `R16A_DEV_INSECURE_COOKIE=true` enables plain HTTP and the dev cookie name, and startup fails if it is set with an https public URL. Debug builds load `backend/.env` through dotenvy; release builds and containers read only the real environment.

## Database roles and migrations

Two roles, see SPEC 6.1. The owner runs `r16a-vault-backend migrate` (env `R16A_MIGRATE_DATABASE_URL`), the server connects as the app role, which owns nothing. Compose names them `r16a_owner` and `r16a_app`, Kubernetes uses `r16a_vault_owner` and `r16a_vault_app`. `R16A_MIGRATE_ON_START=true` lets `cargo run` migrate itself, for local use only.

## Rate limiting and throttling

Two layers, SPEC 4.7. `http/rate_limit.rs` is an in-memory per-IP GCRA limiter per replica. `auth/throttle.rs` is the global per-account backoff in `login_throttle`, keyed by labelled HMACs so the table holds no usernames, IPs or session ids. Each attempt is claimed by one atomic upsert before Argon2. Server Argon2 runs in `spawn_blocking` behind a semaphore and refuses with 429 after a 2 s wait.

## Tests

`#[sqlx::test]` gives each test a fresh database with migrations applied, so `DATABASE_URL` must point at a server where that user can create databases. `tests/files.rs` and `TestApp::with_files` need Garage, from the dev compose file by default or `R16A_TEST_S3_*`. Each test writes below its own object prefix, so parallel tests never see each other's objects. `tests/common/mod.rs` builds a test `Config` and app. The OIDC tests run against an in-process provider with the key in `tests/fixtures/`.

## Gotchas

- Garage v1 refuses the AWS SDK's default flexible checksums. `storage::ObjectStore::new` sets request and response checksums to when-required, keep it that way until production runs Garage v2.
- The S3 client stays on `ring` through `aws-smithy-http-client` with `rustls-ring`. A feature that pulls `aws-lc-rs` breaks the musl image, check `cargo tree -i aws-lc-rs` after dependency changes.
- Never `TRUNCATE files`. It skips the trigger that queues objects for deletion.

- Editing an applied migration changes its checksum, and every database that already ran it refuses to start. Production had not applied `0001` when `uuidv7()` was replaced, and the dev DB checksum was patched by hand. Add a new migration instead.
- `uuidv7()` exists only from PostgreSQL 18. The shared cluster runs 15.20 and `scripts/ci.sh` tests on `postgres:15.20`, pinned by digest. Both compose stacks run the same 15.20, so dev catches newer features too.
- `backend/.env.example` sets `SQLX_OFFLINE=true`, which the query macros also read. Override with `SQLX_OFFLINE=false` when running `cargo sqlx prepare`.
- A test that expects a throttle refusal (429) must call `app.hold_backoff()` after its failed attempts. The first backoff windows last one or two seconds, and a loaded CI runner can spend that long on one attempt's Argon2 check, so the window reopens before the next request.
- `scripts/ci.sh` keeps the test PostgreSQL in tmpfs with fsync off. On the runner's disk every `sqlx::test` database creation and migration was slow enough that registrations hit the 15 s request timeout (408).
- `parallel_attempts_cannot_share_one_window` is timing sensitive. It allows one extra pass per elapsed backoff window, because slow CI runners let a window expire mid-burst.
- The `migrate` command does not load the full server config, so it fails only on the database URL. Its errors carry no URL or password.
