# Decisions

A short log of significant design decisions for Zaltys and why they were made. `docs/SPEC.md` holds the full detail. References like D1, A3 and R7 point to its section 11 tables. Add a new entry for every new decision, and mark replaced entries as superseded instead of deleting them.

### 001 Zero-knowledge key hierarchy
2026-11-08 · accepted
Context: The server must store credentials without being able to read them, even if it is compromised (SPEC 2.2).
Decision: Clients stretch the master password with Argon2id into `master_key`, derive `auth_key` and `wrap_key` from it, and wrap a random `vault_key` that encrypts every credential (SPEC 3.3). Only `auth_key` and ciphertext reach the server.
Consequences: A database or operator compromise yields only ciphertext and an offline guessing target that costs one client Argon2id per guess. Lost master passwords cannot be recovered, and a modified web bundle can still steal the password (accepted, A3 in SPEC 2.2).

### 002 Separate meta and secret blobs per credential
2026-11-08 · accepted
Context: The list needs name, URL and username, while passwords and TOTP secrets should stay sealed until needed.
Decision: Each credential stores a meta blob (name, url, username, optional `hasTotp`) and a secret blob (password, mfaSecret), sealed independently (SPEC 3.6, D24).
Consequences: Listing and search never decrypt passwords, and secrets live in memory only while shown. The server sees two blob sizes per row, which leaks rough lengths (SPEC 2.4).

### 003 AAD binds every blob to its row and field
2026-11-08 · accepted
Context: A malicious server could swap blobs between rows or between the meta and secret fields.
Decision: AAD is `r16a-vault:cred:v1:{id}:meta` or `:secret`, and `r16a-vault:vk:v1` for the wrapped vault key (SPEC 3.5).
Consequences: Swaps and moves fail decryption and show as "could not be decrypted". Rollback of a row to an older version of itself is still possible (SPEC 2.4).

### 004 `/auth/unlock` endpoint
2026-11-08 · accepted (D1)
Context: Unlocking needs `wrappedVaultKey`. Returning it from `/me` would let a stolen locked session run an unlimited offline attack.
Decision: `wrappedVaultKey` is returned only by login and `POST /auth/unlock`, both of which require an `authKey` proof under the same throttle.
Consequences: A stolen session can list ciphertext but cannot attack the master password offline. OIDC gets a single upgrade path from `pre_auth`.

### 005 Client-side KDF floor and ceiling
2026-11-08 · accepted (D5)
Context: KDF parameters come from the server at prelogin, so a hostile server could weaken or inflate them.
Decision: Clients refuse parameters below opslimit 3 and 64 MiB, and above opslimit 10 and 1 GiB.
Consequences: No silent downgrade and no device DoS. Raising the floor later requires migrating accounts through change master password.

### 006 Lighter server-side Argon2
2026-11-08 · accepted (D6)
Context: The server hashes `auth_key`, which is already a uniformly random 256-bit key.
Decision: Server Argon2id uses m 19 MiB, t 2, p 1 with an optional pepper, behind a semaphore that refuses with 429 after a 2 s wait (SPEC 4.3, 4.7, R2).
Consequences: The hash still blocks replay of a stolen `auth_hash` without making login a memory DoS lever. Stored as PHC, so the parameters can be raised with rehash on login.

### 007 `login_throttle` keyed by HMAC
2026-11-08 · accepted (D2, A1, D20, R1)
Context: Per-account backoff must hold across replicas without storing usernames or IPs, and must not let a stranger lock out a known user.
Decision: A database table keyed by labelled HMACs of the server secret, with source, account and session buckets, each claimed atomically before Argon2 (SPEC 4.7).
Consequences: Global, enumeration-safe throttling with no permanent lockout. The cost is one extra upsert per proof and a cleanup task.

### 008 Client-generated UUIDv4 credential ids
2026-11-08 · accepted (D9, R7)
Context: The id must exist before encryption, because it is part of the AAD.
Decision: Clients generate a UUIDv4 with the CSPRNG. The primary key is `(user_id, id)` and creation is serialised per user for the quota.
Consequences: No creation time leaks through the id, and a duplicate id in another account reveals nothing. Ids are unique per owner only.

### 009 Per-request CSP nonce for styles and the import map
2026-11-08 · accepted (D13, A3)
Context: Angular injects component styles at runtime and emits an inline import map, and `'unsafe-inline'` is not acceptable.
Decision: nginx generates a nonce per response, puts it in the CSP header and in `ngCspNonce` through `sub_filter`. `index.html` is `no-store` and critical CSS inlining is off (SPEC 8.3).
Consequences: Strict CSP with Trusted Types works. `index.html` cannot be cached, and any inline-loading feature has to fit the nonce.

### 010 Session token rotation on login and unlock
2026-11-08 · accepted (A4)
Context: A token observed while locked or before login should not survive the next proof.
Decision: A new token is issued on login and on every successful unlock. Logout-all deletes every session including `pre_auth` ones (SPEC 4.6).
Consequences: Fixation and pre-unlock token theft stop working after the next unlock. Clients must accept a token from the unlock response.

### 011 OIDC still requires the master password
2026-11-08 · accepted (D11)
Context: Single sign-on proves identity, but the identity provider never has the key to the vault.
Decision: OIDC sign-in creates only a `pre_auth` session, and the user unlocks with the master password, or registers one on first sign-in. Linking is by issuer and subject, never email (SPEC 4.10).
Consequences: Zero knowledge holds with SSO. Users still need their master password on every unlock, and SSO alone never opens a vault.

### 012 Separate migration role
2026-11-08 · accepted (D10, R4)
Context: The runtime role should not be able to alter or drop the schema.
Decision: A `migrate` subcommand runs as the schema owner. The server connects as an app role that owns nothing. In Kubernetes, only the init container receives the owner URL (SPEC 6.1).
Consequences: A compromised server process cannot change the schema. Deployments need two database roles and two URLs.

### 013 Kubernetes Pod Security Admission restricted
2026-11-08 · superseded by 015 (D29)
Context: Hardening should be enforced by the API server, not only by the manifests.
Decision: The namespace manifest enforced PSA `restricted`.
Consequences: Removed with the namespace manifest when the Kubernetes setup was simplified. The hardening itself stays in each Deployment.

### 014 Verified https links for the mobile OIDC callback
2026-11-09 · accepted (R12)
Context: Any app can register a custom URL scheme, start a flow with its own verifier, and receive the code if the identity provider signs the user in silently.
Decision: The callback is `https://<public host>/app/oidc-callback`, claimed through Android App Links and iOS associated domains. The backend refuses non-https or foreign-origin mobile redirects.
Consequences: Only the genuine app receives codes. SSO needs iOS 17.4 or later, a build-time host, and the signing-key fingerprints served by the web container.

### 015 Minimal Kubernetes manifests in the cluster's house style
2026-11-09 · accepted
Context: The first manifest set (kustomize, SOPS, NetworkPolicy, PSA namespace, migration Job) did not match the other r16a apps and was hard to operate.
Decision: One Deployment and Service per image plus one Ingress, a Secret created by hand on the cluster, migrations in an init container, and no NetworkPolicy (SPEC 13, R5).
Consequences: Simple to operate and consistent with the cluster. In-cluster and LAN peers can spoof `X-Forwarded-For` for the per-IP limiter, while per-account throttling still applies.

### 016 `gen_random_uuid()` instead of `uuidv7()`
2026-11-09 · accepted
Context: The shared production database is PostgreSQL 15, and `uuidv7()` exists only from 18.
Decision: `users.id` and `sessions.id` default to `gen_random_uuid()`, built in since PostgreSQL 13. CI tests run on `postgres:15`.
Consequences: Works on the shared server. Ids lose time ordering, which nothing depended on.

### 017 No CORS, CSRF via header and Origin
2026-11-08 · accepted (D17)
Context: Web and API share one origin, and the web client authenticates with a cookie.
Decision: The API emits no CORS headers. Cookie requests that change state need `X-R16a-Request: 1` and a matching `Origin`. Bearer requests skip both checks (SPEC 4.8).
Consequences: No cross-origin surface. Serving the web app from another origin would need a new decision.

### 018 Web clipboard clears unconditionally when reading is denied
2026-11-08 · accepted (D14, A5, R8)
Context: Browsers often refuse `clipboard.readText()`, so the client cannot tell whether the clipboard still holds its secret.
Decision: After 30 s the clipboard is overwritten anyway, retried on focus, and cleared on lock. The toast says it will be cleared.
Consequences: Secrets do not linger. Something the user copied later may be wiped.

### 019 npm workspace and shared `vault-core` package
2026-11-10 · accepted
Context: The browser extension needs the same client crypto, TOTP, generator and URL rules as the web app. A second copy would drift, and two installs of libsodium would bloat both apps.
Decision: The repo root is an npm workspace (`packages/*`, `web`, `extension`) with one lockfile. `packages/vault-core` holds the framework-free protocol, credential codec, TOTP, generator, URL normalisation and URL matching, tested against `shared/crypto-test-vectors.json`. Web keeps only its Angular wrappers.
Consequences: One implementation for both clients, with web's dependency versions unchanged. Installs run from the root, `web/package-lock.json` is gone, and the web Dockerfile copies every workspace manifest and installs `--workspace web` only. The package is marked side-effect free, so web's initial bundle stays the same.

### 020 Design tokens as a shared package
2026-11-10 · accepted
Context: The extension must look like the web app without copying its colour system.
Decision: The token part of `web/src/styles.css` moved unchanged to `packages/design-tokens/tokens.css`, which both apps load.
Consequences: One place to change colours and contrast. Component styles stay per app.

### 021 WXT for the browser extension
2026-11-10 · accepted
Context: One codebase has to produce correct Manifest V3 builds for Chromium (service worker) and Firefox (event page), plus store zips and the Firefox sources zip.
Decision: WXT 0.21.5 pinned exactly, auto imports off. A unit test asserts the generated permission set and CSP, so an upgrade cannot widen them silently (EXTENSION_SPEC 3.3).
Consequences: Browser differences and packaging come for free. WXT is pre 1.0 and adds about 90 build-time packages. Nothing from it ships except a thin `browser` wrapper.

### 022 Extension trust zones and the two-step fill
2026-11-10 · accepted
Context: Content scripts run inside hostile pages. Validating messages from them would still leave a channel from pages to the vault.
Decision: There are no content scripts and no messages from pages. On a click, one self-contained function is injected into the top frame twice. A probe without secrets comes first. Then the background decides, and a fill function receives one username and password plus the origin the page must still be on. Only https pages are filled, with the localhost exception off by default. Hidden or tiny fields, frames, and changed origins are refused, and cross-site form actions need confirmation (EXTENSION_SPEC 6).
Consequences: A compromised page can at most read what was filled into it. Same-origin iframes and inline field icons are left for later, and the inline icons would need a reviewed content-script channel.

### 023 Vault key in `storage.session`, token in `storage.local`
2026-11-10 · accepted
Context: MV3 backgrounds unload when idle, so module variables cannot hold the key, and users expect a browser restart to ask only for the master password.
Decision: The base64 vault key and its lock deadline live in `storage.session`, in memory and restricted to trusted contexts. The bearer token lives in `storage.local`, or in session storage when the user turns on "forget on close" (EXTENSION_SPEC 5).
Consequences: Restart lands on Unlock. A copied browser profile yields a locked session token (the A9 position), which is revocable from the sessions list and expires with the server's session lifetime.

### 024 CSRF accepts listed extension origins on cookie-less requests
2026-11-10 · superseded by 029
Context: Extension POSTs carry `chrome-extension://<id>` or `moz-extension://<per-install uuid>` as their Origin, which the CSRF layer rejected. The extension needs prelogin, login and register before it holds a token.
Decision: `R16A_EXTENSION_ORIGINS` lists exact extension origins, for both browsers. A request passes the CSRF layer this way only if its origin is listed, it carries `X-R16a-Request: 1`, and it has no session cookie. No CORS headers are added.
Consequences: Web cookie sessions keep their full protection. Each Firefox install must be listed by the operator, because the Firefox origin is random per install.

### 025 Extension single sign-on through the identity API
2026-11-10 · accepted
Context: The extension cannot receive an App Link or a verified https link, but browsers offer a redirect URL that only the launching extension can receive.
Decision: `client=extension` on `/auth/oidc/start` requires a PKCE challenge and a `redirect` equal to an entry of `R16A_OIDC_EXTENSION_REDIRECTS`. The redirect is stored with the flow and checked again at the callback. The one-time code exchange is the same as mobile's.
Consequences: No website can capture the code, and an operator can revoke a redirect even while flows are running. Extension SSO is off until a redirect is configured.

### 026 Sessions record their client kind
2026-11-10 · accepted
Context: Extension fetches cannot set their own User-Agent, so the session list could not name them.
Decision: Migration `0004` adds `sessions.client` (`web`, `mobile`, `extension`, null for older rows). The session list API returns it, and web and mobile show "Zaltys extension on <browser>".
Consequences: Users can recognise and revoke extension sessions. Older sessions still fall back to user agent parsing.

### 027 No `clipboardRead`, unconditional clear after 30 seconds
2026-11-10 · accepted (EXTENSION_SPEC Q4 option a)
Context: Clearing only when the clipboard still holds our value needs `clipboardRead`, which shows a warning that the extension can read clipboard data.
Decision: The extension doesn't request `clipboardRead`. The popup copies, and the background clears unconditionally 30 seconds later, through an offscreen document on Chromium and directly on Firefox.
Consequences: Same trade-off as the web fallback (SPEC D14). Clearing is verified in Chromium; on Firefox it may be refused and is then retried on lock.

### 028 Firefox minimum 140 instead of 128
2026-11-10 · accepted, amends EXTENSION_SPEC Q5
Context: New Firefox add-ons must declare `data_collection_permissions`, a key Firefox supports only from 140 (142 on Android). `web-ext lint` flags any lower minimum.
Decision: `strict_min_version` 140.0, `gecko_android` 142.0. Chromium stays at 121.
Consequences: Covers the current Firefox ESR. Firefox 128 to 139 users cannot install it.

### 029 CSRF accepts any extension origin on cookie-less requests
2026-11-10 · accepted, supersedes 024
Context: Publishing the extension to the stores made the explicit list unworkable. Firefox gives every install a random origin, so each store user would need adding by hand. A secret built into the extension was considered and rejected, because store packages are public and anyone can read it.
Decision: Without a bearer token, a request passes the CSRF layer by the extension path when its Origin is a well formed `chrome-extension://<32 a-p>` or `moz-extension://<uuid>`, it carries `X-R16a-Request: 1`, and it has no session cookie. `R16A_EXTENSION_ORIGINS` becomes an optional restriction; when set, only listed origins pass.
Consequences: Store installs work on both browsers with no server change. The origin never proved which extension was calling, and a web page still cannot claim an extension origin or send the custom header, so the CSRF guarantee is unchanged. Any installed extension or native script can reach the sign-in API, as any native client already could, and the auth key proof and per-account throttle remain the real gate. Web cookie sessions keep their full protection.

### 030 Email addresses are valid usernames
2026-11-10 · accepted
Context: People expect to sign in with their email address. The old rule allowed only letters, digits, `.`, `_` and `-`, up to 64 characters.
Decision: Usernames may also contain `+` and `@`, up to 254 characters, the SMTP path limit. Normalisation is unchanged (trim, NFC, lowercase), so `Alice@Example.com` and `alice@example.com` are one account. The server never sends mail and does not validate the address format.
Consequences: Existing usernames stay valid. Lowercasing the whole address merges local parts that a mail server might treat as distinct, which is harmless because the address is only an identifier. A username that is an email address is personal data like any other username (OPERATING.md section 2).

### 031 Folders with an encrypted name and a plaintext link
2026-11-14 · accepted
Context: Users want to group credentials. Existing credentials must keep working untouched, and web, mobile and older clients must agree.
Decision: A `folders` table holds one sealed name blob per folder, AAD `r16a-vault:folder:v1:{folderId}:name` (SPEC 3.5, 3.6.1). Credentials gain a nullable `folder_id` column, and null means no folder, which is where every existing credential stays. The link is a composite foreign key on `(user_id, folder_id)`, so a credential can only point at its owner's folder, and deleting a folder sets `folder_id` to null instead of deleting credentials. The server does that in the delete transaction after locking the folder row, because `on delete set null (folder_id)` needs PostgreSQL 15 and the schema must keep running on 13. Verified against `postgres:13` on 2026-11-14. Folders do not nest. Putting the folder id inside the encrypted meta blob was considered and rejected, because every move would re-seal the blob and an older client editing a credential would silently drop the field.
Consequences: The server learns which credentials share a folder and how many folders exist, never their names (SPEC 2.4). Moving is a cheap update with no crypto. Clients without folder support, such as the browser extension, ignore `folderId` and still see every credential. New vectors cover the folder AAD in both clients and the RustCrypto checker. Once every deployment runs PostgreSQL 15, the foreign key can take over with `on delete set null (folder_id)` in a new migration.

### 032 Secure notes as two sealed blobs with a version counter
2026-12-12 · accepted (DOCUMENTS_SPEC 3.2, M7)
Context: Recovery codes, keys and PINs need a home that is not a login, and two devices can edit one note.
Decision: A note is a title blob and a body blob sealed with `vault_key` under AAD `r16a-vault:note:v1:{id}:{meta|secret}`, the credential pattern exactly. The list returns titles only and `GET /notes/{id}` returns the body. `PUT /notes/{id}` carries the version the client read and is refused with 409 when it changed. The body is capped at 30 000 bytes by the clients and 32 KiB of ciphertext by the server.
Consequences: Bodies are decrypted only when a note is opened, and a stale device cannot silently overwrite a newer edit. Lists stay small. Notes have no rollback protection, like credentials.

### 033 One random key per file, wrapped by the vault key
2026-12-12 · accepted (DOCUMENTS_SPEC 3.3)
Context: Encrypting every file directly with `vault_key` would tie all files to one key and make sharing one file impossible later.
Decision: Each file gets a 32 byte key from the client CSPRNG. It is sealed with `vault_key` under AAD `r16a-vault:filekey:v1:{fileId}` (73 bytes, the wrapped vault key format) and stored with the row. File meta (name, type, size, description) is sealed with `vault_key` under `r16a-vault:file:v1:{fileId}:meta`, so the list needs no file key.
Consequences: Losing one file key exposes one file. Sharing a file later means wrapping one key for the recipient. Change master password still re-wraps only the vault key.

### 034 File content as libsodium secretstream in padded 64 KiB chunks
2026-12-12 · accepted (DOCUMENTS_SPEC 3.5, M11)
Context: Files are too large for one AEAD blob, and truncation, reordering and moving a stream between files must all fail.
Decision: Content is `0x01 ‖ secretstream header ‖ chunks`, using `crypto_secretstream_xchacha20poly1305` with the file key. Every plaintext chunk is 64 KiB. The remainder is padded with `sodium_pad` into the last chunk, which carries `TAG_FINAL`, and every chunk carries the additional data `r16a-vault:file:v1:{fileId}:content`. Readers refuse a wrong version, any failed chunk, a non-message tag before the end, a missing FINAL, a short last chunk and trailing bytes. Vectors cover a three chunk file, an empty file, a stream without FINAL and six tamper cases, checked by vault-core, Flutter and `vector-verify` (dryoc, a pure Rust secretstream independent of libsodium).
Consequences: Overhead is 17 bytes per chunk plus at most one chunk of padding, so a small file costs 64 KiB of quota. The server learns sizes only to 64 KiB. libsodium draws the header itself, so vectors are fixed by keeping the generated streams in `shared/vectors/` and implementations can only assert decryption byte for byte.

### 035 File content streams through the backend
2026-12-12 · accepted (DOCUMENTS_SPEC 6.2, 5.4)
Context: Presigned URLs would expose Garage, need CORS, and let a client store more than it reserved.
Decision: `PUT /files/{id}/content` and `GET /files/{id}/content` stream between the client and Garage through the backend, never collected in memory. The client declares the ciphertext size at creation, which reserves quota under the per user lock. The upload must send exactly that many bytes with `Content-Length`, the server counts them, and `complete` checks the stored length. Only these two routes get a larger body limit and a 300 s timeout.
Consequences: One origin and one auth model, no CORS, Garage never reachable from outside. The backend carries the bandwidth, bounded by a per replica upload semaphore. Web uploads are encrypted into a ciphertext Blob first, because streaming request bodies do not work in Firefox and Safari and XHR is needed for progress.

### 036 Object deletion through a queue fed by a row trigger
2026-12-12 · accepted, deviates from the brief (DOCUMENTS_SPEC 6.5, X1, M1)
Context: "Delete the object, then the row" leaves a row pointing at nothing if the process dies between the two, and has nowhere to remember objects of an account whose rows are already gone.
Decision: An `after delete` trigger on `files` inserts the object key into `object_deletions` in the same transaction, on every path including credential and account cascades and an operator's SQL. The table has no foreign keys. A task deletes due objects every 30 seconds with exponential backoff up to an hour and never drops a row, and the request that deleted the file tries at once. An orphan sweep queues objects no row knows about.
Consequences: No object can be forgotten, which matters for erasure under GDPR. Deletion is asynchronous by up to a minute when Garage is healthy. `TRUNCATE` bypasses row triggers, so `files` must never be truncated (OPERATING.md).

### 037 Deleting a credential deletes its attachments
2026-12-12 · accepted (DOCUMENTS_SPEC 6.6)
Context: A file attached to a credential could be detached or deleted when the credential goes.
Decision: The composite foreign key `(user_id, credential_id)` cascades, and the trigger queues the objects. New clients name the attachment count in the confirmation.
Consequences: Removing an account's traces removes its contracts and scans too. An old client, or the extension, deletes attachments without being able to warn.

### 038 Document limits, feature switch and readiness
2026-12-12 · accepted (DOCUMENTS_SPEC 5.5, 5.6, M8, M10)
Context: Storage abuse must be bounded per account, and an existing deployment must be able to upgrade before it has Garage.
Decision: Defaults are 25 MiB per file (plaintext), 500 MiB of ciphertext per user, 1000 notes, 1000 files and 4 unfinished uploads per user, upload creation limited to a burst of 20 then one every 3 seconds per user, all configurable. Without any `R16A_S3_*` setting files are off, notes work, and `/auth/config` and `/me/storage` say so. A partial S3 group fails startup. With S3 configured, `/readyz` also needs the bucket to answer.
Consequences: A replica that cannot reach Garage leaves the load balancer instead of failing uploads. Lowering the quota blocks new uploads and deletes nothing.

### 039 aws-sdk-s3 on ring against Garage v1.0.1
2026-12-12 · accepted (DOCUMENTS_SPEC 6.3, M4, M5)
Context: The backend needs a streaming S3 client that keeps the static musl build and the single TLS stack.
Decision: `aws-sdk-s3` 1.165.0 with default features off and `aws-smithy-http-client` with `rustls-ring`, so no `aws-lc-rs`. Path style addressing, payload signing off for the streamed body, request and response checksums only when required, because Garage v1 does not accept the SDK's default flexible checksums. Production runs Garage v1.0.1, outside the cluster. Compose runs the same version and a small idempotent init step (`deploy/compose/garage/garage-init.sh`) on the v1 admin API creates the layout, key and bucket.
Consequences: `cargo deny` and the musl image build pass, and every file test runs against v1.0.1. The dependency tree is large. Follow-up: move production to Garage v2, where `garage server --single-node --default-bucket` replaces the init step. The v1.0.1 admin router takes `globalAlias`, not the `alias` its OpenAPI file documents.

### 040 Previews by magic bytes, one CSP change
2026-12-12 · accepted (DOCUMENTS_SPEC 8.4, X4)
Context: A `blob:` document runs with the app's origin, so rendering a hostile HTML or SVG file in a frame would be cross site scripting into the vault. Chrome's own PDF viewer in a `blob:` frame is blocked by the inherited `object-src 'none'`.
Decision: Only PNG, JPEG, GIF, WebP and PDF are previewed, decided from the decrypted bytes and never from the name or type in meta. Images use `<img>` with a `blob:` URL typed from the sniffed format, PDFs are drawn on canvas by pdf.js, everything else is download only, and downloads are always `application/octet-stream`. The CSP changes in one directive, `img-src 'self' data:` becomes `img-src 'self' data: blob:`. No `frame-src`, `object-src` or `script-src` change.
Consequences: No document built from user content is ever loaded into the app. Verified in Chromium with the nginx CSP and Trusted Types, with no violation.

### 041 pdf.js self-hosted, lazy and core only
2026-12-12 · accepted (M3)
Context: The PDF preview parses untrusted files inside the vault's origin.
Decision: `pdfjs-dist` 6.5.438, which includes the CVE-2024-4367 fix from 4.2.67 and has no eval path left. It loads only when a preview opens, its worker is a bundled same origin `worker-*.js` passed to pdf.js as an explicit port so it never falls back to loading a script, and `isEvalSupported: false` is set explicitly in case a later build brings the option back. Only the canvas renderer runs, with `AnnotationMode.DISABLE`, `enableXfa: false` and fonts drawn as paths. Cmaps, standard fonts and the image decoder wasm are copied to `/assets/pdfjs/` at build time. The QuickJS scripting engine is not shipped.
Consequences: About 450 kB of main thread code and 1.2 MB of worker load only for previews. PDF forms and scripts never run. The pdf.js copy in `public/assets/pdfjs/` is generated and git ignored.

### 042 Mobile plaintext only in a private temp folder
2026-12-12 · accepted (DOCUMENTS_SPEC 9.4)
Context: Handing a file to another app or the share sheet requires a plaintext file on disk.
Decision: Images and PDFs preview from memory. Exports go only to `<temporary directory>/zaltys-docs/`, private to the app and excluded from backups, and are deleted when the file screen closes, on every lock and at the next start. Ciphertext also passes through that folder during transfers. `file_picker`'s own cache copies are cleared after each upload, on lock and at start.
Consequences: Plaintext stays on disk only while it is being handed over. The receiving app keeps its own copy, flash storage does not erase deleted data securely, and a killed app leaves the file until the next start or until the OS clears the cache. The UI says so.

### 043 Egress NetworkPolicy for the backend
2026-12-12 · accepted, amends 015 (M9)
Context: Garage runs outside the cluster on 192.168.1.111 and 192.168.1.112 and should be reachable from the backend only through a narrow path.
Decision: `deploy/k8s/networkpolicy.yaml` selects the backend pods and allows egress to cluster DNS, PostgreSQL in `r16a-databases` on 5432, and the two Garage addresses on the S3 port (3900 by default). Ingress stays open as before. Zaltys gets its own bucket and a key allowed only on it, created by the operator (OPERATING.md 9). CI applies the policy with the other manifests.
Consequences: A compromised backend cannot reach other hosts. Turning on OIDC in Kubernetes needs a rule for the provider. The DNS rule assumes the standard `k8s-app: kube-dns` label in `kube-system`.

### 044 pdfrx pinned to 2.4.8 by Flutter 3.44.6
2026-12-12 · accepted (M6)
Context: Mobile previews PDFs in memory with pdfrx, whose 3.x line needs Flutter 3.50 and Dart 3.14.
Decision: Pin `pdfrx` 2.4.8, the newest release that supports Flutter 3.44.6. It bundles PDFium through `pdfium_dart`, whose build hook downloads the binary `chromium/7811` from `bblanchon/pdfium-binaries` on GitHub at build time without a pinned hash.
Consequences: PDFium parses untrusted PDFs natively. The pin should be lifted with the next Flutter upgrade to pick up PDFium fixes. Release builds should vendor or hash check the PDFium download.

### 045 Dependency hygiene found while adding files
2026-12-12 · accepted
Context: `cargo deny` failed on the committed lockfile with today's advisory database (serde_json, url, curve25519-dalek, and yanked serde and pin-project-lite), independent of the new crates.
Decision: Patch updates of those crates, and `deny.toml` ignores RUSTSEC-2026-0543 (chrono is unmaintained, with no vulnerability) because `openidconnect` and `oauth2` still require it. The backend MSRV moves to 1.94.1, which the AWS crates need.
Consequences: `cargo deny check` passes. Revisit the chrono entry when `openidconnect` drops it.

### 046 One CI script for local runs and the workflow
2026-12-13 · accepted
Context: Commit 5fc4eda failed in CI on two timeouts that passed locally. Postgres on the runner's disk made `sqlx::test` inserts take seconds, so registrations hit the 15 s request timeout, and Chromium's cold first launch used up the first end to end test's 30 s. The workflow and local commands had also drifted (Rust was floating stable, fmt and the sqlx cache check ran nowhere).
Decision: `scripts/ci.sh` holds every check and pinned version of the test-backend, test-web, test-extension and security jobs, and the workflow only calls it. The throwaway PostgreSQL 15 and Garage keep their data in tmpfs, PostgreSQL without fsync. Readiness is probed over TCP. The test PostgreSQL image is pinned by digest to 15.20, the version production runs. On 2026-12-13 the dev and prod-like compose stacks moved from `postgres:18` to the same pinned image, so every environment runs one PostgreSQL. Their volumes made by 18 must be deleted once (README). Playwright warms Chromium once in a global setup. Test assertions and timeouts are unchanged.
Consequences: A local pass of the script is the CI pass. Tool bumps happen in the script. OWASP Dependency-Check and Trivy stay workflow actions because they need the NVD key and their own databases.

### 047 Official nginx image run unprivileged
2026-12-13 · accepted
Context: Trivy failed the web image on six nginx CVEs (four CRITICAL) in `nginxinc/nginx-unprivileged` 1.30.6, all fixed in 1.30.7. That image has published nothing since 2026-10-19, while nginx shipped 1.30.7, 1.30.8 and 1.30.9 with security fixes. Its newest mainline tag, 1.31.7, passed Trivy but is listed as vulnerable to all six by nginx.org, because Trivy only knew the stable fix version and treated any higher version number as fixed.
Decision: The web image builds on the official `nginx:1.30.9-alpine`, pinned by digest, on the stable branch. The Dockerfile runs it as the image's `nginx` user (uid and gid 101, checked in the image) with `USER 101:101`. The pid file and temp paths were already in `/tmp`, and the entrypoint now renders the site config to `/tmp/conf.d` through `NGINX_ENVSUBST_OUTPUT_DIR`, so the separate `/etc/nginx/conf.d` emptyDir and tmpfs are gone. The `apk upgrade` layer and the removal of curl stay, since the official image ships curl too.
Consequences: Security releases arrive with the official image, usually the same day. Every nginx bump is checked against nginx.org's security advisories for the exact version, not only against Trivy, whose data can misjudge a version on another branch. 1.30.9 is checked against every advisory listed on 2026-12-13.
