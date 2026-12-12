# Zaltys document vault specification

Status: **APPROVED 2026-12-12** with amendments M1 to M11 (section 13). Kept in sync with the implementation.

This document adds encrypted secure notes and encrypted files to Zaltys on the backend, web and mobile. It extends `docs/SPEC.md`. Every rule and security invariant there still applies, and this document only states what is new or different. The browser extension is out of scope. It must keep building, passing its tests and working unchanged against the new backend.

---

## 1. Goals and non-goals

**Goals.**

1. **Secure notes.** An item with a title and a free text body, for recovery codes, SSH keys, PINs and similar.
2. **Files.** Encrypted files, either standalone in a Documents section or attached to one credential (a bank login with its contract PDF). A file belongs to at most one credential.
3. **UI on web and mobile.** A Documents section listing notes and files together, an attachments area on the credential detail, upload, download, delete, and in-app preview of images and PDFs. Storage used against quota in Settings.

**Non-goals.** Sharing, versioning, folders inside documents, full-text search over file contents, the browser extension, resumable uploads, thumbnails, editing files in place.

**Compatibility.** Credentials, their blob format, AAD and every existing route are unchanged. The only behaviour change visible to an old client is that deleting a credential also deletes its attachments (section 6.6), which an old client cannot know exist.

---

## 2. Threat model additions

### 2.1 New assets

| Asset | Where it lives |
|---|---|
| Note title and body | Client memory only, while unlocked. Body decrypted only when the note is opened |
| File name, MIME type, description, plaintext size | Client memory only, inside the sealed file meta blob |
| File content (plaintext) | Client memory while previewing. On mobile, briefly in the app's private temp directory when handed to another app (section 9.4) |
| `file_key` (32 B, one per file) | Generated on the client. Stored on the server only wrapped by `vault_key`. Unwrapped in client memory for one upload, download or preview, then zeroed |
| File ciphertext | Object storage (Garage), under a random object key |
| S3 access key and secret | Backend environment or Kubernetes Secret, never in a client |

### 2.2 Adversaries, revisited

| Adversary | What changes |
|---|---|
| **A1. Database thief** | Also gets note blobs, file meta blobs and wrapped file keys. All sealed with `vault_key`, so the offline cost is unchanged (one client Argon2id per guess). |
| **A1b. Bucket thief** (new: Garage disk, bucket backup, leaked S3 key) | Gets ciphertext objects under random keys. Without the database they cannot even tell which user owns an object. With the database they are A1 plus file ciphertext, still bounded by the master password. |
| **A2. Malicious operator** | Cannot read notes or files, cannot move a blob, wrapped key or content stream to another row or file undetected (AAD and per-chunk additional data, section 3). **Can** delete files and notes, withhold or truncate a download (detected, the whole download fails), replay an older note row (as for credentials), move an attachment to another credential of the same user or detach it (the link is plaintext, like the folder link in decision 031), and see the metadata in 2.3. |
| **A3. Modified web bundle** | Unchanged, wins as before. |
| **A6. XSS** | New risk. A user may upload a hostile file (an HTML page or SVG received by mail). A `blob:` URL inherits the app's origin, so rendering such a file as a document in the page would run its script as the app. Mitigation in section 8.4. Files are never rendered as documents, previews use a fixed allowlist chosen by magic bytes, and downloads are always `application/octet-stream`. |
| **A8. Stolen unlocked device** | Previews close and object URLs are revoked on lock. On mobile, plaintext temp files are deleted on lock and on the next start (section 9.4). Screenshot blocking covers the document screens. |
| **A9. Stolen locked session** | Can list and download ciphertext and delete notes and files, as for credentials. Cannot unwrap anything without `wrappedVaultKey`. Can fill the quota up to its limit. |

### 2.3 What the server still learns

Stated plainly, because these are not hidden:

- **Ciphertext size of every file**, which gives the plaintext size to 64 KiB granularity. The last chunk is padded with `sodium_pad` (M11), so `size = 25 + 65553 × (floor(p / 65536) + 1)`.
- **Chunk count**, which is the same information as the size.
- **Upload time** (`created_at`, `completed_at`) and download times (access logs, timing).
- **Which credential a file is attached to**, and so how many attachments each credential has. Never the credential's name.
- **How many notes and files a user has**, and approximate note title and body lengths from blob sizes.
- **Usage against quota.**
- **Download patterns.** Which file id is fetched and how often.

The server never learns a note title or body, a file name, MIME type, description, or any byte of file content.

### 2.4 Accepted residual risks

- No rollback protection for notes and no deletion protection for anything, as SPEC 2.4.
- Padding is to 64 KiB only. Plaintext sizes leak to that granularity, which still tells a 30 KiB note scan from a 20 MiB PDF.
- The attachment link is not authenticated. A malicious server can move a file between credentials of the same user. The file still decrypts, so the user sees it under the wrong credential. Binding the link into the meta blob was rejected for the same reason as decision 031 (every move would re-seal, and an old client would drop the field).
- Mobile hand-off to another app needs a plaintext file on disk (section 9.4).
- On web, a decrypted file being previewed or saved exists as a `Blob`, which the browser may page to disk for large blobs. This is outside the app's control.

---

## 3. Cryptographic design

All new crypto runs on the client with libsodium. No primitive is implemented anywhere. The server stores and moves ciphertext only.

### 3.1 Libraries (verified 2026-12-12)

| Client | Library | Version | API used |
|---|---|---|---|
| Web and `vault-core` | `libsodium-wrappers-sumo` (already a dependency) | 0.8.4 | `crypto_secretstream_xchacha20poly1305_init_push(key)`, `_push(state, chunk, ad, tag)`, `_init_pull(header, key)`, `_pull(state, cipher, ad)`, `_TAG_MESSAGE`, `_TAG_FINAL`, `_ABYTES` (17), `_HEADERBYTES` (24), `_KEYBYTES` (32). Confirmed in the installed `.d.mts` |
| Flutter | `sodium` (already a dependency) | 4.0.4 | `crypto.secretStream.pushEx` / `pullEx` with `SecretStreamPlainMessage(message, additionalData:, tag:)`. `pullEx` raises when the stream closes before a FINAL message. Confirmed in the pub cache source |
| `vector-verify` | `dryoc` (independent pure Rust libsodium-compatible implementation, MIT) | 2.1.1 | secretstream pull, to check the file vectors without libsodium |
| `vector-verify` | `chacha20poly1305` (already used) | 0.11.0 | XChaCha20-Poly1305 for the note, file meta and file key vectors |

Exact function shapes are rechecked against docs.rs and the package sources during implementation.

### 3.2 Notes

Notes follow the credential pattern exactly (SPEC 3.4 to 3.6).

- Client-generated UUIDv4 `noteId`.
- Two blobs sealed with `vault_key`, XChaCha20-Poly1305, fresh random 24 B nonce, blob format `0x01 || nonce || ciphertext || tag`.
- AAD `r16a-vault:note:v1:{noteId}:meta` and `r16a-vault:note:v1:{noteId}:secret`.

```jsonc
// meta, decrypted for the list and search
{ "title": "string (1..200)" }
// secret, decrypted only when the note is opened
{ "body": "string (0..30000 UTF-8 bytes)" }
```

Unknown keys are ignored on read and preserved on edit, as for credentials. The body cap of 30 000 bytes holds a 4096-bit RSA private key in PEM (about 3.3 KB) many times over, plus any realistic set of recovery codes, and keeps a note request under the global 64 KiB body limit (section 5.3).

### 3.3 Per-file key

```
file_key         = randombytes_buf(32)                       (client, once per file)
wrapped_file_key = seal(vault_key, file_key, aad="r16a-vault:filekey:v1:{fileId}")
```

- Same envelope as the wrapped vault key, so exactly 73 B (`0x01 || nonce 24 || ct 32 || tag 16`).
- `fileId` is a client-generated UUIDv4, lowercase hyphenated, as for credentials.
- Losing one `file_key` exposes one file. Sharing a single file later means re-wrapping one key for the recipient, with no change to the content.
- `file_key` is never reused across files. Re-uploading creates a new file with a new id and key.

### 3.4 File meta

Sealed with `vault_key` (not `file_key`), so the list decrypts without unwrapping any file key. AAD `r16a-vault:file:v1:{fileId}:meta`. Blob format and size range as credential meta (41 to 8192 B).

```jsonc
{
  "name": "string (1..255)",          // original file name, without any path
  "type": "string (<= 255)",          // MIME type as reported by the picker, informational only
  "size": "integer (plaintext bytes)",
  "description": "string (<= 1000), optional"
}
```

`type` is never trusted for rendering (section 8.4). It is a display hint and a fallback icon only.

### 3.5 File content format

```
content = version (1 B, 0x01)
       || secretstream header (24 B)
       || chunk_0 || chunk_1 || ... || chunk_{n-1}

chunk_i = crypto_secretstream_xchacha20poly1305_push(state, plaintext_i, ad, tag_i)
        = 17 B overhead (1 B encrypted tag + 16 B MAC) + len(plaintext_i)

ad      = UTF-8 "r16a-vault:file:v1:{fileId}:content"   (same for every chunk)
key     = file_key
```

- **Chunk size and padding (M11).** Every plaintext chunk is exactly 65 536 B (64 KiB). The plaintext is cut into full 64 KiB pieces, and the remainder `r` (0 to 65 535 B, possibly empty) is padded with `sodium_pad(r, 65536)` into the last chunk. `sodium_pad` always adds at least one byte (ISO/IEC 7816-4, `0x80` then zeros), so a remainder never fills a block by itself, and a file whose size is an exact multiple of 64 KiB gets one extra chunk that is padding only. Every ciphertext chunk is therefore 65 553 B.
- **Tags.** Every chunk but the last uses `TAG_MESSAGE`. The last, padded chunk uses `TAG_FINAL`. An empty file is one FINAL chunk holding only padding.
- **Sizes.** For plaintext length `p`, `chunks = floor(p / 65536) + 1` and `content_length = 25 + 65553 × chunks`. Both clients compute this before uploading, and it is the declared size (section 5.4). The server learns the plaintext size only to 64 KiB granularity.
- **Decryption rules.** The reader splits the ciphertext at 65 553 B boundaries after the 25 B prefix and pulls each chunk with the same `ad`. The download fails as a whole, and no plaintext is released to the user, if any of these hold:
  - the version byte is not `0x01`, or the prefix is shorter than 25 B,
  - any chunk fails to authenticate (wrong key, wrong file id in `ad`, modified bytes, reordered chunks, a chunk from another stream),
  - a chunk before the last carries any tag other than `TAG_MESSAGE` (so `PUSH` and `REKEY` are refused),
  - the last chunk does not carry `TAG_FINAL` (truncation at a chunk boundary),
  - bytes remain after the FINAL chunk, or the stream ends inside a chunk (truncation mid-chunk, appended data),
  - any chunk is not exactly 65 553 B, or `sodium_unpad` of the FINAL chunk fails.
- **Why the file id is in `ad`.** `file_key` is already unique per file, so moving a stream to another file fails on the key alone. The `ad` adds a second, independent binding that still holds if a future feature (sharing) ever lets two files share a key, and makes a confused-file bug in a client fail loudly.
- **Why 64 KiB.** Overhead is 17 B per 64 KiB (0.026 %), plus padding of at most one chunk, so a small file costs 64 KiB of quota. Chunks are small enough that the worker and isolate hold only a few at once, and large enough that a 25 MiB file is 400 libsodium calls. It is fixed by version `0x01`. A different size would be a new version byte.
- **Why secretstream.** It is libsodium's construction for exactly this case. Ordering, truncation and end-of-stream are part of it, nonces are managed internally, and both clients already ship it. One AEAD blob per chunk with a counter nonce was rejected because it re-creates that construction by hand.

### 3.6 Placement next to the existing formats (goes into SPEC 3.4 and 3.5)

| Item | Key | AAD or additional data | Format |
|---|---|---|---|
| Wrapped vault key | `wrap_key` | `r16a-vault:vk:v1` | sealed blob, 73 B |
| Credential meta and secret | `vault_key` | `r16a-vault:cred:v1:{id}:meta` / `:secret` | sealed blob, 41 to 8192 B |
| Folder name | `vault_key` | `r16a-vault:folder:v1:{id}:name` | sealed blob, 41 to 2048 B |
| **Note meta** | `vault_key` | `r16a-vault:note:v1:{id}:meta` | sealed blob, 41 to 8192 B |
| **Note secret** | `vault_key` | `r16a-vault:note:v1:{id}:secret` | sealed blob, 41 to 32 768 B |
| **Wrapped file key** | `vault_key` | `r16a-vault:filekey:v1:{id}` | sealed blob, exactly 73 B |
| **File meta** | `vault_key` | `r16a-vault:file:v1:{id}:meta` | sealed blob, 41 to 8192 B |
| **File content** | `file_key` | `r16a-vault:file:v1:{id}:content` per chunk | `0x01 ‖ header 24 ‖ n × 65 553 B secretstream chunks`, last one `sodium_pad`ded and FINAL, section 3.5 |

The prefixes `note`, `filekey` and `file` are distinct from `cred`, `folder` and `vk`, so no blob of one kind opens as another kind even for an equal id. Negative vectors check this.

### 3.7 Where crypto runs

- **Web.** Notes and file meta use the existing `VaultCryptoService` path on the main thread (small blobs). File content runs in a new dedicated worker, `file-crypto.worker.ts`, bundled as `worker-*.js` so the Trusted Types policy accepts it unchanged. The main thread unwraps `file_key` with `withKey`, transfers a copy of its bytes to the worker and zeroes its own copy. The worker zeroes the key when the job ends, fails or is cancelled. `vault_key` never enters the file worker.
- **Mobile.** File content runs in an isolate through `sodium.runIsolated`, with `file_key` passed as a transferable `SecureKey` and disposed at the end. The isolate reads and writes files chunk by chunk (section 9.3).
- **`vault-core`.** Holds the format as framework-free code shared by web and (later) the extension: AAD builders, `contentLength(p)`, a chunk-at-a-time `FileStreamSealer` and `FileStreamOpener` that enforce every rule in 3.5, note and file meta codecs, and file key wrap and unwrap. The extension does not import any of it, and the package stays side-effect free so its bundles do not grow.

### 3.8 Test vectors

Added to `shared/crypto-test-vectors.json` (and bumped `version`), generated by `shared/scripts/generate-vectors.mjs` with libsodium, and checked independently by `shared/tools/vector-verify`.

1. **Note.** Fixed `vault_key`, note id, nonces and JSON plaintexts, giving meta and secret blobs.
2. **File key wrap.** Fixed `vault_key`, file id, `file_key` and nonce, giving the 73 B wrapped key.
3. **File meta.** Fixed `vault_key`, file id, nonce and JSON plaintext.
4. **File content, multi-chunk.** Fixed `file_key` and file id. The plaintext is 2 × 65 536 + 1000 B (three chunks) generated by a stated rule (`byte[i] = (i × 31 + 7) mod 256`), so it is not stored. The vector records the secretstream header and the plaintext's SHA-256, and the full ciphertext lives in `shared/vectors/file-content-v1.bin` (196 684 B) with its SHA-256 in the JSON.
5. **File content, empty.** Fixed key and id, ciphertext in `shared/vectors/file-content-empty-v1.bin` (65 578 B, one FINAL chunk holding only padding).
6. **Negative cases.** For notes and file meta, swapped AAD and cross-kind AAD (note as credential, file meta as note, file key wrap as vault key wrap). For content, transformations each implementation applies to vector 4 and must reject: drop the last chunk, drop the last byte, append one byte, swap chunks 0 and 1, wrong file id in `ad`, version byte `0x02`. Plus a stream whose last chunk carries `TAG_MESSAGE` instead of FINAL (`shared/vectors/file-content-nofinal-v1.bin`, because only a libsodium writer can make it).

**Fixed header.** libsodium draws the header inside `init_push`, and neither client API accepts a chosen header. The generator records the header it got, so the vector is fixed, but implementations can only assert byte equality on decryption. Each client additionally asserts its own encryption round-trips and has the exact length from 3.5.

`vault-core` (Vitest), Flutter (`flutter test`) and `vector-verify` (dryoc and RustCrypto) must all pass every new vector.

---

## 4. Data model

One new migration, `backend/migrations/20261212000006_documents.sql`. No existing migration is touched. Written for PostgreSQL 13 and later, verified against `postgres:13` and `postgres:15`.

```sql
-- Secure notes. Two sealed blobs per row, the same pattern as credentials.
create table notes (
  id          uuid not null,
  user_id     uuid not null references users(id) on delete cascade,
  meta_ct     bytea not null check (octet_length(meta_ct) between 41 and 8192),
  secret_ct   bytea not null check (octet_length(secret_ct) between 41 and 32768),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (user_id, id)
);

create table files (
  id             uuid not null,
  user_id        uuid not null references users(id) on delete cascade,
  credential_id  uuid,                 -- null for a standalone file
  meta_ct        bytea not null check (octet_length(meta_ct) between 41 and 8192),
  wrapped_key    bytea not null check (octet_length(wrapped_key) = 73),
  object_key     text not null unique, -- random, see 6.1
  size_bytes     bigint not null check (size_bytes >= 65578),  -- declared ciphertext length, exact once complete
  state          text not null check (state in ('pending', 'uploading', 'uploaded', 'complete')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  completed_at   timestamptz,
  primary key (user_id, id),
  foreign key (user_id, credential_id) references credentials (user_id, id) on delete cascade
);
create index files_credential_idx on files (user_id, credential_id) where credential_id is not null;
create index files_unfinished_idx on files (updated_at) where state <> 'complete';

-- Objects waiting to be removed from the bucket. No foreign key to users or files on purpose
-- (M1), so rows outlive account deletion until the object is really gone.
create table object_deletions (
  object_key       text primary key,
  enqueued_at      timestamptz not null default now(),
  attempts         integer not null default 0,
  next_attempt_at  timestamptz not null default now()
);

-- Every way a files row disappears (direct delete, credential cascade, account cascade,
-- an operator's manual delete) queues its object in the same transaction.
create function files_enqueue_object_deletion() returns trigger language plpgsql as $$
begin
  insert into object_deletions (object_key) values (old.object_key) on conflict do nothing;
  return old;
end $$;

create trigger files_enqueue_object_deletion after delete on files
  for each row execute function files_enqueue_object_deletion();
```

Notes on the schema:

- The composite foreign key on `(user_id, credential_id)` means a file can only point at its owner's credential, and a foreign credential id fails the key and maps to 404, as for folders. `on delete cascade` deletes the whole file row, so the PostgreSQL 15 `set null (column)` restriction from decision 031 does not apply.
- `size_bytes` is set from the client's declaration at creation so the quota can be reserved before any byte arrives (5.4). Once `complete`, the server has verified it equals the bytes received and the stored object's length.
- `notes` also carries `version integer not null default 1`, bumped on every edit, for optimistic concurrency (M7).
- `TRUNCATE` bypasses row triggers, so `files` must never be truncated. OPERATING.md says so (M1).
- The trigger runs with the privileges of whoever deletes, so the runtime role needs `insert` on `object_deletions`, which it gets through the existing default privileges. `on conflict do nothing` keeps a repeated delete idempotent.
- The migration states no extra grants. The function is owned by the schema owner and needs no `security definer`.

---

## 5. API contract

Base path `/api/v1`, same conventions as SPEC 5 (camelCase JSON, base64 binary fields, problem+json errors, `Cache-Control: no-store`, every query scoped by the session's `user_id`, a foreign id answers 404 like a missing one). All routes need a **full** session. Cookie requests that change state go through the CSRF layer as today.

### 5.1 Routes

| Method | Path | Request | Response |
|---|---|---|---|
| GET | `/notes` | none | 200 `[{id, meta, createdAt, updatedAt}]` ordered by `createdAt`. Meta only |
| POST | `/notes` | `{id, meta, secret}` | 201 `Note`, 409 `note-exists`, 413 `note-limit` |
| GET | `/notes/{id}` | none | 200 `Note = {id, meta, secret, version, createdAt, updatedAt}` |
| PUT | `/notes/{id}` | `{meta, secret, version}` | 200 `Note` with `version + 1`, 409 `note-version-mismatch` when `version` is not the current one (M7) |
| DELETE | `/notes/{id}` | none | 204 |
| GET | `/files` | none | 200 `[File]` for every **complete** file, standalone and attached, ordered by `createdAt` |
| POST | `/files` | `{id, meta, wrappedKey, size, credentialId?}` | 201 `File` with `state: "pending"`. 404 unknown or foreign credential, 409 `file-exists`, 413 `file-too-large`, `storage-quota-exceeded` or `file-limit`, 429 `too-many-pending-uploads` |
| PUT | `/files/{id}/content` | raw body, `Content-Type: application/octet-stream`, `Content-Length` equal to the declared `size` | 204. 411 `length-required`, 400 `upload-size-mismatch` or `invalid-file-content`, 409 `upload-not-allowed` (not `pending`) |
| POST | `/files/{id}/complete` | none | 200 `File` with `state: "complete"`. 409 `upload-incomplete` |
| GET | `/files/{id}` | none | 200 `File`. Pending files answer 404 |
| GET | `/files/{id}/content` | none | 200 `application/octet-stream`, streamed, with `Content-Length` and `Content-Disposition: attachment`. 404 unless complete |
| PUT | `/files/{id}/credential` | `{credentialId}` (null detaches) | 200 `File`, 404 unknown or foreign file or credential |
| DELETE | `/files/{id}` | none | 204, any state (deleting a pending file is how a client cancels) |
| GET | `/credentials/{id}/files` | none | 200 `[File]`, complete only. 404 unknown or foreign credential |
| GET | `/me/storage` | none | 200 `{filesEnabled, bytesUsed, bytesQuota, maxFileBytes, fileCount, maxFiles, noteCount, maxNotes}` |

`File = {id, meta, wrappedKey, size, credentialId, state, createdAt, completedAt}`. `size` is the ciphertext length. `GET /credentials` and every other existing route keep their exact shape.

`bytesUsed` counts every file row of the user in any state, so in-flight uploads hold their reservation. `maxFileBytes` is the plaintext limit, which is what users understand, and clients check it before encrypting.

### 5.2 Upload sequence

```
client                                      backend                           Garage
  | POST /files {id, meta, wrappedKey, size} |                                  |
  |----------------------------------------->| lock user row, check count,      |
  |                                          | size bound and quota, insert     |
  |<------------------------------ 201 pending                                  |
  | PUT /files/{id}/content (Content-Length = size)                             |
  |----------------------------------------->| claim pending -> uploading       |
  |                                          | stream body, count bytes  -----> | PutObject (streamed,
  |                                          | check version byte and length    |  same length)
  |                                          | count == size ? uploaded : fail  |
  |<---------------------------------- 204   |                                  |
  | POST /files/{id}/complete                |                                  |
  |----------------------------------------->| HeadObject length == size ? ---> |
  |<------------------------------ 200 complete                                 |
```

- If the PUT fails for any reason (client disconnect, short body, size mismatch, storage error), the backend deletes the object, sets the row back to `pending`, and the client may retry the PUT or delete the file. A row that never completes is removed by the sweeper (6.4).
- If the row was deleted while its PUT was streaming (account deletion, user cancel), the handler finds no row to update, deletes the object itself, and the orphan sweep is the backstop.
- Only one PUT per file can run, claimed by the atomic `pending -> uploading` update.

### 5.3 Body limits and timeouts

- **Every existing route** keeps the global 64 KiB body limit and the 15 s timeout. The router is split so the limit layers wrap the JSON API and not the upload route, rather than raising the global limit.
- **Note requests** fit the 64 KiB limit. A maximum note (`meta` 8192 B and `secret` 32 768 B in base64 plus JSON) is about 55 KB.
- **`PUT /files/{id}/content`** gets its own body limit equal to the ciphertext length of `R16A_FILE_MAX_BYTES` (3.5), and its own timeout `R16A_FILE_TRANSFER_TIMEOUT_SECS` (default 300 s). The body is never collected. It flows as a stream from axum into the S3 request, so memory per upload is a few frames, never the file.
- **`GET /files/{id}/content`** streams the S3 body into the response. The timeout layer bounds only the time to the first byte, and an idle read timeout on the S3 client bounds a stalled transfer.
- Chunked uploads without `Content-Length` are refused with 411. Browsers (XHR with a `Blob`) and dio (with an explicit header) both send it.

### 5.4 Quota and size enforcement

Enforced on the server, on ciphertext bytes actually received.

1. At `POST /files`, inside a transaction that locks the user row (the existing `lock_user_quota` pattern): `size` must be at most the ciphertext bound of `R16A_FILE_MAX_BYTES` and must have the shape of the format (`size = 25 + 65553 × n` with `n >= 1`). The sum of `size_bytes` over the user's rows plus `size` must not exceed `R16A_STORAGE_QUOTA_BYTES`. The file count must be under the cap, and pending rows (any state but `complete`) under 4.
2. At `PUT`, `Content-Length` must equal the declared `size`. The handler counts bytes as they arrive, checks the first byte is `0x01`, and fails the upload as soon as the count would exceed `size`, or if the body ends short of it. The S3 request is sent with the same length, so Garage also refuses a short body.
3. At `complete`, `HeadObject` must report exactly `size`.

So the quota counts what is stored, and a client cannot store more than it reserved. A reservation is released when its row goes, by cancel (`DELETE`) or by the expiry task, and both are tested (M2). Parallel creates cannot overshoot the quota, because the reservation is taken under the per-user lock.

### 5.5 Rate limits and caps

| Limit | Default | Where |
|---|---|---|
| Notes per user | 1000 (413 `note-limit`) | DB count under the user lock |
| Files per user | 1000 (413 `file-limit`) | DB count under the user lock |
| Unfinished uploads per user | 4 (429 `too-many-pending-uploads`) | DB count under the user lock |
| Upload creation per user | burst 20, 1 every 3 s | in-memory `governor` keyed limiter per replica, keyed by user id, applied to `POST /files` and `PUT .../content` |
| Concurrent uploads per replica | 16 | semaphore. A request that cannot get a permit within 2 s gets 429, as for server Argon2 |
| Per-IP | unchanged | the existing limiter, not applied to these routes |

### 5.6 Feature switch (M8)

If no `R16A_S3_*` variable is set, the server starts with files disabled. Notes still work, file routes answer 503 `files-disabled`, and both `GET /auth/config` (new field `filesEnabled`) and `GET /me/storage` report it, so clients hide the file UI. Setting some but not all of them fails startup with a message naming the missing variable. When the settings are present, `/readyz` also checks the bucket (`HeadBucket` within 2 s), so an unreachable Garage takes the pod out of service.

---

## 6. Storage design

### 6.1 Object storage and keys

- File bytes go to S3-compatible storage (Garage). PostgreSQL never holds file content.
- Object key `f/{32 random bytes, base64url without padding}`, generated by the server from the OS CSPRNG at `POST /files`. It contains no user id, file id or name. The one-letter prefix keeps the orphan sweep to our own objects if the bucket is ever shared.
- One object per file, written once and never modified.

### 6.2 Through the backend, not presigned URLs

Uploads and downloads stream **through the backend**. Chosen because:

- One origin, one auth model, the existing CSRF layer and session checks apply, and no CORS (decision 017 stands).
- Garage is never exposed to the internet or to clients, and its credentials never leave the backend.
- The backend sees every byte, so it enforces size and quota on what is received (5.4). A presigned PUT would need a second verification pass, and a presigned GET would make the object fetchable by anyone holding the URL for its lifetime.
- The cost is bandwidth through the backend pod and a longer-lived request. With a 25 MiB limit and a 16-upload semaphore this is acceptable for a homelab and small teams. Presigned URLs remain possible later without changing the client crypto.

### 6.3 S3 client

Production Garage is **v1.0.1** (M4). `aws-sdk-s3` 1.165.0 (verified on crates.io 2026-12-12), with default features off and only `rt-tokio` and `http-1x`, using `aws-smithy-http-client` 1.6.1 with `rustls-ring` so the backend stays on `ring` like the rest of its TLS and the musl static build needs no extra C toolchain. It streams a request body of known length, which is what the upload path needs. Configuration for Garage: custom endpoint, path-style addressing, region from config, payload signing disabled for the streamed body (the content is already authenticated end to end), and request checksum calculation set to when-required, because Garage v1 does not accept the SDK's default flexible checksums. Uploads are verified against Garage v1.0.1. If `cargo deny` or the musl build fails with `aws-sdk-s3`, the backend uses `object_store` 0.14.2 instead (M4), which buffers one multipart part (5 MiB) per upload.

### 6.4 Background tasks

Run by every replica, each idempotent, using `for update skip locked` so replicas do not collide. Every run logs counts only, never keys.

| Task | Interval | Action |
|---|---|---|
| Deletion queue | 30 s | Take up to 100 due rows from `object_deletions`, `DeleteObject` each (S3 treats a missing key as success), delete the row on success, otherwise bump `attempts` and set `next_attempt_at` with exponential backoff capped at 1 h. Rows are never dropped. Retries continue until the object is gone |
| Unfinished uploads | 10 min | Delete `files` rows not `complete` whose `updated_at` is older than `R16A_FILE_PENDING_TTL_SECS` (default 3600, must exceed the transfer timeout). The trigger queues their objects |
| Orphan sweep | 6 h | List objects under `f/` older than the pending TTL, and queue any whose key is in neither `files` nor `object_deletions` |

### 6.5 Deletion

- **File.** `DELETE /files/{id}` deletes the row, and the trigger queues the object in the same transaction. The handler then tries the object delete immediately, and the queue retries on failure. The file disappears from the user's view at once, and the object cannot be forgotten because its key is committed to the queue before the row is gone. This deliberately replaces "delete the object, then the row" (deviation X1).
- **Note.** A plain row delete.
- **Account.** `DELETE /me` is unchanged. The `users` cascade deletes notes and files, and the trigger queues every object in the same transaction. The deletion queue then removes them with retry until each succeeds. An operator's `delete from users where username = ...` (OPERATING.md 5) behaves the same.

### 6.6 Deleting a credential deletes its attachments

Chosen: **cascade**, as you leaned. The foreign key's `on delete cascade` removes the attached file rows, and the trigger queues their objects, so the existing credential delete code needs no change. New clients say "This also deletes 2 attachments" in the confirmation. An old client (or the extension, if it ever deletes) cannot warn, and the attachments go with the credential. Detach was rejected because it leaves files the user may not remember, labelled only by a file name, which is worse for a password manager whose user just asked to remove an account's traces.

### 6.7 Backups

PostgreSQL backups no longer cover all user data. The bucket needs its own backup, and the two must be taken close together. A database restored without the matching objects shows files that fail to download. Objects restored without rows are removed by the orphan sweep. Stated in OPERATING.md.

---

## 7. Backend

### 7.1 Layout

New modules following `handlers.rs` / `service.rs` / `repository.rs`:

- `notes/` (dto, handlers, service, repository).
- `files/` (dto, handlers, service, repository, `tasks.rs` for the three background jobs).
- `storage/` (the S3 client wrapper `ObjectStore` with `put_stream`, `get_stream`, `head`, `delete`, `list` and `ready`, plus `ChannelBody`). Handlers never touch the SDK directly.
- `http/wire.rs` gains `decode_blob_max(s, max, slug)` and `decode_wrapped_file_key`. `decode_blob` keeps its current behaviour for credentials and folders.
- `account/` gets the `GET /me/storage` handler.

### 7.2 Configuration

| Variable | Default | Notes |
|---|---|---|
| `R16A_S3_ENDPOINT` | none | `http(s)://host:port`. Plain http allowed, for in-cluster and compose |
| `R16A_S3_REGION` | `garage` | Not a secret |
| `R16A_S3_BUCKET` | none | |
| `R16A_S3_ACCESS_KEY_ID` | none | |
| `R16A_S3_SECRET_ACCESS_KEY` | none | **Secret.** Goes through the existing checks: no default, length, placeholder and repetition refusal. Held as `SecretString`, never logged |
| `R16A_FILE_MAX_BYTES` | 26 214 400 (25 MiB) | Plaintext bytes |
| `R16A_STORAGE_QUOTA_BYTES` | 524 288 000 (500 MiB) | Ciphertext bytes per user. Lowering it never deletes anything, it only blocks new uploads |
| `R16A_FILE_PENDING_TTL_SECS` | 3600 | Must exceed the transfer timeout, checked at startup |
| `R16A_FILE_TRANSFER_TIMEOUT_SECS` | 300 | Upload and download routes only |
| `R16A_FILE_UPLOAD_CONCURRENCY` | 16 | Per replica |
| `R16A_MAX_NOTES` | 1000 | Per user |
| `R16A_MAX_FILES` | 1000 | Per user |
| `R16A_MAX_PENDING_UPLOADS` | 4 | Per user |

The note body cap (30 000 bytes) is a client rule. The server enforces the secret blob range, 41 to 32 768 B, which is also a database check, so raising it needs a migration.

The S3 group is all-or-nothing (5.6). Errors name the variable, never the value.

### 7.3 Logging

Request spans keep method and path. File ids in paths are random, as credential ids are already logged. Object keys, sizes per user and S3 error bodies are not logged. S3 errors become `AppError::Internal` with a fixed message, plus the SDK error kind.

### 7.4 Tests

Integration tests in `tests/notes.rs`, `tests/files.rs` and additions to `tests/account.rs` and `tests/credentials.rs`, with `#[sqlx::test]` and a real Garage from the dev compose (`R16A_TEST_S3_*`, with a fresh bucket prefix per test). Every route is covered for auth failure, invalid input and cross-user 404, plus:

- note limit, note body limit, note blob AAD-agnostic validation (the server only checks the envelope),
- quota exceeded at creation, quota held by pending reservations, parallel creates not overshooting,
- oversized declaration (413), oversized body against a correct declaration, short body (truncated upload), missing `Content-Length` (411), wrong version byte,
- a second concurrent PUT refused, `complete` before upload refused, download of a pending file 404,
- attach and detach, attach to a foreign credential 404, credential delete removing attachment rows and queuing objects,
- the deletion queue removing objects and retrying after an injected store failure,
- pending cleanup and the orphan sweep, by moving timestamps in the database as the session tests do,
- account deletion leaving no object in the bucket after the queue runs,
- every existing test unchanged and passing, including the extension flow,
- `docs/openapi.json` regenerated, with the drift test passing.

CI's `test-backend` job gets a Garage service container started with `--single-node --default-bucket`.

---

## 8. Web (Angular)

### 8.1 Structure

- `documents/` feature folder, lazy loaded at `/documents` under `unlockedGuard`, title "Documents · Zaltys", with a sidebar entry. Container `documents.page.ts`, presentational rows for notes and files, note editor dialog, upload dialog, preview dialog.
- `core/files/` for `FileTransferService` (upload and download orchestration, cancel, lock handling) and `core/crypto/file-crypto.worker.ts`.
- Credential detail gains an attachments panel (presentational, fed by the container) with upload, download, preview and delete.
- Settings gains a storage panel with a meter (`role="meter"`, used and quota in words).

### 8.2 Behaviour

- One list of notes and files, sorted by title or name, with client-side search over decrypted note titles and file names, and a type filter (all, notes, files). Attached files show "Attached to {credential name}" resolved locally.
- Empty, loading and error states with readable messages, as elsewhere. Rows that fail to decrypt show "This item could not be decrypted" and never break the list.
- Selection lives in the `item` query parameter (a random id), keyboard rules from SPEC 10.2.1 apply (`/` and Ctrl/⌘K search, arrow keys, Home and End).
- Delete confirmations name the item. A credential delete mentions its attachment count.
- On lock, `lockEpoch` closes previews and editors, aborts transfers, terminates the file worker (which zeroes its key) and revokes every object URL.

### 8.3 Transfers

- **Upload.** The worker reads the `File` in 64 KiB slices (`File.slice`), encrypts each, and collects ciphertext chunks into a `Blob`. Plaintext is never loaded whole. The ciphertext `Blob` is then sent with an `XMLHttpRequest` (with `X-R16a-Request: 1`), because the app's `HttpClient` uses the fetch backend, which reports no upload progress, and streaming request bodies with fetch work neither in Firefox and Safari nor over HTTP/1.1 in Chrome. The dialog shows encryption and upload progress and has a Cancel button that aborts the XHR and deletes the pending file.
- **Download.** `fetch` with the response body as a `ReadableStream`, piped to the worker, which decrypts chunk by chunk and returns plaintext chunks that become the parts of a `Blob`. The ciphertext is never held whole. The `Blob` type is always `application/octet-stream`, saved through a temporary `<a download="{name}">` with an object URL revoked right after the click.

### 8.4 Preview and CSP

Preview is chosen by **magic bytes of the decrypted content**, never by the name or the `type` in meta:

| Kind | Magic | Rendered as |
|---|---|---|
| PNG, JPEG, GIF, WebP | standard signatures | `<img>` from a `blob:` URL created with the sniffed image type |
| PDF | `%PDF-` | pages drawn on `<canvas>` by `pdfjs-dist` 6.5.438 (verified on npm 2026-12-12, includes the CVE-2024-4367 fix from 4.2.67), lazy loaded only when a preview opens, worker self-hosted and bundled as `worker-*.js` under `worker-src 'self'`, `isEvalSupported: false` set explicitly, core renderer only with no annotation, form or scripting layer (M3) |
| anything else, including SVG and HTML | | no preview, download only |

Why pdf.js and not the browser's PDF viewer in an `<iframe>`. A `blob:` document inherits the page's CSP, and Chrome's built-in viewer is blocked by the inherited `object-src 'none'`. Making it work would mean loosening `object-src` and adding `frame-src blob:`, which lets same-origin documents built from user content into the app. Drawing on a canvas needs no frame, no plugin and no CSP change beyond images.

**CSP change.** One directive. `img-src 'self' data:` becomes `img-src 'self' data: blob:`. Recorded in DECISIONS. No `frame-src`, `object-src` or `script-src` change. If pdf.js needs anything beyond `worker-src 'self'` and the existing `'wasm-unsafe-eval'`, it is checked in the Docker build with the real CSP and comes back to you before the CSP is widened further.

### 8.5 Accessibility and style

Same design tokens, no raw colours, 36 and 44 px controls, labels on every input, `aria-describedby` errors, focus rings, `aria-live` progress for uploads, and alt text on previews ("Preview of {name}"). Icons only where they are the whole control. Any new token gets light and dark values and a contrast row in SPEC 10.2.

---

## 9. Mobile (Flutter)

### 9.1 Packages (verified on pub.dev 2026-12-12 against Flutter 3.44.6, Dart 3.12)

| Package | Version | Use | Notes |
|---|---|---|---|
| `file_picker` | 13.6.1 | pick any file | needs Flutter 3.41+, fine |
| `pdfrx` | 2.4.8 | in-app PDF preview from memory (`PdfDocument.openData`) | the newest release that supports Flutter 3.44. 3.x needs Flutter 3.50. Uses the pdfium engine. Its native binary download at build time is checked during implementation |
| `share_plus` | 13.3.1 | hand a file to another app, or "Save to Files" | Flutter Favorite |
| `path_provider` | 2.1.6 | the app's private temporary directory | Flutter Favorite |

### 9.2 Structure

`lib/features/documents/` with a `DocumentsController` (Riverpod notifier) and providers for the list, search, and storage usage. Screens: documents list, note view and edit, file detail with preview. The credential detail gains an attachments section. go_router gains a fourth shell branch `/documents` (plus `/documents/note/:id` and `/documents/file/:id`) and `/vault/credential/:id/attachments` reuses the file detail. Everything sits inside the shell, so `SecureScreen` already covers it. Any full-screen preview route outside the shell wraps itself in `SecureScreen`.

### 9.3 Transfers

- **Upload.** The isolate reads the picked file in 64 KiB chunks, encrypts, and writes ciphertext to `<temp>/zaltys-docs/{random}.enc`. dio streams that file with an explicit `Content-Length` and reports progress. Cancel aborts with a `CancelToken` and deletes the pending file. The ciphertext temp file is deleted afterwards (it is encrypted, but leaves nothing behind).
- **Download.** dio streams the response (`ResponseType.stream`) into a ciphertext temp file, then the isolate decrypts. For preview it decrypts into memory, with no plaintext on disk. For "Open in another app" it decrypts into a plaintext temp file (9.4).
- `file_picker` copies the picked file into the app's cache on Android and iOS in many cases, which is a plaintext copy we did not choose. `FilePicker.clearTemporaryFiles()` runs right after encryption, on lock and on start.

### 9.4 Plaintext temp files, honestly

Handing a file to another app or the share sheet requires a plaintext file on disk. Rules:

- Written only to `<getTemporaryDirectory()>/zaltys-docs/`, which is private to the app (Android `cacheDir`, iOS `tmp`, excluded from backups on both, and Android backups are already off).
- Deleted when the user leaves the file screen, on lock, and at the next app start (in case of a crash).
- Images and PDFs are previewed in memory, so most users never create one.

Limits that cannot be fixed from the app, and that the spec, OPERATING.md and the UI copy state:

- Once handed to another app, that app has its own copy, outside Zaltys's control.
- Deleting a file on flash storage does not securely erase it.
- If the app is killed, the file stays until the next start, unless the OS clears the cache first.

### 9.5 Lock

On lock, transfers are cancelled, isolates finish by disposing their `SecureKey`, previews close, decoded image and PDF memory is released, and the temp directory is emptied.

---

## 10. Deployment

### 10.1 Compose

- `docker-compose.dev.yml` and `docker-compose.yml` gain `garage`, image `dxflrs/garage:v1.0.1` pinned by digest to match production (M5). A one-shot `garage-init` (`curlimages/curl` 8.24.0, pinned by digest) runs `deploy/compose/garage-init.sh` against the Garage v1 admin API (`/v1/status`, `/v1/layout`, `/v1/layout/apply`, `/v1/key/import`, `/v1/bucket`, `/v1/bucket/allow`, verified against the v1.0.1 OpenAPI file). It assigns the single node, imports the key from `.env`, creates the bucket and allows only that key on it. Every step is idempotent. Garage's `garage.toml` is a tracked file, and `rpc_secret` and `admin_token` come from the environment. Upgrading production to Garage v2 (where `--single-node --default-bucket` replaces the init step) is a recorded follow-up.
- Data and metadata on named volumes. Read-only root filesystem, all capabilities dropped, non-root user, limits and a healthcheck as for the app containers, if the image allows (it is a scratch image, so the healthcheck uses `/garage status`). Anything it does not allow is stated in deploy/CLAUDE.md, as for `db`.
- Dev exposes S3 on `127.0.0.1:3900` for `cargo run` and the tests. Prod-like compose exposes nothing; only the backend reaches it on the internal network.
- `.env.example` gains `GARAGE_RPC_SECRET`, `GARAGE_ADMIN_TOKEN`, `R16A_S3_ACCESS_KEY_ID` (format `GK` plus 24 hex characters, which Garage requires), `R16A_S3_SECRET_ACCESS_KEY` (64 hex characters), `R16A_FILE_MAX_BYTES` and `R16A_STORAGE_QUOTA_BYTES`, with placeholders the backend refuses and a one-line command to generate each.
- The nginx `client_max_body_size` for `/api/v1/files/*/content` is raised to the ciphertext bound, everywhere else unchanged. Proxy buffering is turned off for that location so uploads and downloads stream through nginx too.

### 10.2 Kubernetes

- `secret.example.yaml` gains `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` as placeholders that can be SOPS-encrypted as they are. No SOPS tooling comes back (decision 015 and deploy/CLAUDE.md).
- `backend.yaml` gains the S3 environment from the Secret and the non-secret settings.
- Ingress: Traefik's default has no body limit, so no change is needed unless a `buffering` middleware is in use (checked during implementation).
- Garage runs outside the cluster on `192.168.1.111` and `192.168.1.112` (M9). `networkpolicy.yaml` selects the backend pods and allows egress to those two `/32` ipBlocks on the S3 port (3900 by default, one value to change). Because a policy with `Egress` in `policyTypes` denies all other egress, it also allows what the backend already uses: DNS, PostgreSQL in `r16a-databases`, and HTTPS for the OIDC provider. Nothing else. It is the first NetworkPolicy since decision 015, so it gets a DECISIONS entry that amends 015.
- Zaltys gets its own bucket and a key allowed only on that bucket, created by the operator with the Garage CLI. The commands are in OPERATING.md.

---

## 11. Documentation changes

- `docs/SPEC.md`. Link to this document from sections 1, 3.5, 5 and 6. Remove "attachments" from the non-goals. Add the new rows to the AAD table, and add section 11.4 listing D-numbered changes for this feature.
- `docs/DECISIONS.md`. New entries for per-file keys, secretstream, 64 KiB chunks, storage through the backend, the deletion queue and trigger, cascade on credential delete, quota and limit defaults, the `img-src blob:` CSP change, pdf.js instead of the browser viewer, mobile temp files, the files feature switch, and the NetworkPolicy amending 015.
- `docs/OPERATING.md`. New rows in the data table (notes, files, object storage, `object_deletions`), backups (the bucket needs its own, taken with the database), erasure (objects are removed asynchronously with retry, and how to check the queue is empty), access requests (file count and total size per user), and incidents (bucket leak, A1b).
- `docs/PRIVACY_NOTICE_TEMPLATE.md`. Mention encrypted files and their sizes.
- `CLAUDE.md` (root, backend, web, mobile, deploy). New invariants (file AAD and content format, per-file keys, no file rendered as a document on web, mobile temp file rules), new commands (Garage for tests), new config, folder map. backend/CLAUDE.md gets the explicit rule **never modify an existing migration, always add a new one**.
- `docs/openapi.json` regenerated.

---

## 12. Deviations from the brief, and risks

### 12.1 Deviations

| # | Change | Reason |
|---|---|---|
| X1 | File deletion is "delete row and queue the object in one transaction, then delete the object", not "delete the object, then the row". | The brief's order leaves a row pointing at nothing if the process dies in between, and gives no place to remember an object whose row is already gone (account deletion). The queue and trigger guarantee no object is forgotten, on every delete path, including operator SQL. |
| X2 | `GET /notes` returns meta only, `GET /notes/{id}` returns the secret. | Credentials ship both blobs in the list, but a note body may be 32 KiB, and 1000 notes would make every list load up to 32 MB. The crypto pattern is unchanged. |
| X3 | The client declares the ciphertext size at creation, and the PUT must match it exactly with `Content-Length`. | Lets the quota be reserved under a lock before any byte arrives, so parallel uploads cannot overshoot. The declaration is a cap, not trust. The server still counts every byte, and the stored length must equal it. |
| X4 | Web PDF preview uses pdf.js on a canvas instead of the browser viewer in a frame. | Avoids `frame-src blob:` and loosening `object-src`, and never loads a same-origin document built from user content (8.4). Costs a lazy loaded dependency. |
| X5 | Web uploads encrypt into a ciphertext `Blob` before sending, rather than streaming to the network. | Streaming request bodies are not available in Firefox and Safari and need HTTP/2 in Chrome, and XHR is needed for upload progress. Plaintext is still read chunk by chunk, and the ciphertext is bounded by the 25 MiB limit. |
| X6 | Files can be disabled when object storage is not configured (Q2). | An existing deployment can upgrade without Garage. Notes keep working. |
| X7 | `PUT /files/{id}/credential` for attaching or detaching an existing file. | The brief requires attaching. Without it, a standalone file could never be attached later. Same pattern as moving a credential to a folder. |
| X8 | Upload and download routes have a separate 300 s timeout. | 25 MiB on a slow mobile link takes longer than 15 s. Every other route keeps 15 s. |
| X9 | The file meta carries the plaintext `size`. | The server can derive it anyway (2.3), and clients need it for progress and display before download. |
| X10 | The orphan sweep lists the bucket. | Needed to catch objects written by a PUT that finished after its row was deleted. The Garage key needs list permission on the bucket, which `--default-bucket` grants. |

### 12.2 Risks to watch during implementation

| # | Risk | Plan |
|---|---|---|
| R-D1 | Exact plaintext sizes leak. | Accepted and documented. Padding (for example Padmé) can be a version `0x02` later. |
| R-D2 | `aws-sdk-s3` is a large dependency tree. | Minimal features, `cargo deny` before any code, fallback in 6.3. |
| R-D3 | pdfium (mobile) and pdf.js (web) parse user-supplied PDFs. | Both are the engines of major browsers. pdf.js runs with eval off and no scripting. pdfrx is pinned to 2.4.8 until the Flutter upgrade allows 3.x. |
| R-D4 | `pdfrx` 2.4.8 is on an older line. | Flagged for the next Flutter upgrade. |
| R-D5 | `file_picker` plaintext cache copies. | Cleared after encryption, on lock and on start (9.3). |
| R-D6 | Tests now need Garage. | Dev compose and the CI service container. The backend README states it. |
| R-D7 | An old client deleting a credential silently deletes its attachments. | Accepted (6.6). |

---

## 13. Open questions for approval

## 13. Approval amendments (2026-12-12)

| # | Amendment |
|---|---|
| M1 | `object_deletions` has no foreign keys (object key, attempts, next attempt only). OPERATING.md says files are never removed with `TRUNCATE`, which bypasses row triggers. |
| M2 | Releasing the quota reservation when a pending upload expires or is cancelled is tested. |
| M3 | pdf.js with the CVE-2024-4367 fix, `isEvalSupported: false` explicitly, core renderer only, self-hosted worker under `worker-src 'self'`, lazy loaded only for preview. |
| M4 | Production Garage is v1.0.1. `aws-sdk-s3` with checksum calculation when-required, verified against v1.0.1. If `cargo deny` or the musl build fails, `object_store`. |
| M5 | Compose runs Garage v1.x with a small init step. The production upgrade to v2 is a follow-up. |
| M6 | `pdfrx` 2.4.8 accepted, with a DECISIONS entry that it is pinned by Flutter 3.44.6 and bundles PDFium, so a Flutter upgrade should lift it. |
| M7 | `PUT /notes/{id}` with optimistic concurrency on a `version` counter, 409 on mismatch. |
| M8 | No Garage settings means files disabled, reported by `/auth/config`. Settings present but Garage unreachable means `/readyz` fails. |
| M9 | Garage is outside the cluster on 192.168.1.111 and .112. Egress NetworkPolicy by ipBlock on the S3 port (3900, configurable). Own bucket and a key restricted to it. |
| M10 | Limits in Q4 accepted, all configurable. |
| M11 | The last plaintext chunk is padded with `sodium_pad`, so sizes leak only to 64 KiB granularity. |

### 13.1 Original questions (answered above)

**Q1. Edit notes.** The brief lists create, read and delete. A note you cannot edit is awkward for recovery codes you rotate. Recommended: include `PUT /notes/{id}`, which replaces both blobs with fresh nonces. It is small and mirrors folder rename.

**Q2. Files without object storage.** Recommended: the S3 settings are an all-or-nothing group, and without them files are disabled while notes work (5.6). The alternative is to make them required, so the backend refuses to start without Garage.

**Q3. NetworkPolicy placement.** Decision 015 removed NetworkPolicies, and the cluster has none. Where does Garage run in the cluster, and which do you want?
- (a) Garage runs in this cluster in its own namespace, used only by Zaltys. An ingress policy in Garage's namespace admits only the Zaltys backend pods on the S3 port. This protects Garage and leaves everything else as it is. **Recommended if that is the setup.**
- (b) Garage is shared with other apps. The same policy also needs their selectors, or the policy should go on the backend's egress instead. But a backend egress policy must also allow DNS, PostgreSQL in `r16a-databases` and the OIDC provider, which is more than "nothing else".
- (c) Garage runs outside the cluster. Then only an egress rule to its address would apply, with the same caveat as (b).
Please give the namespace, pod labels and S3 port if it is (a).

**Q4. Defaults.** 25 MiB per file, 500 MiB quota, 1000 notes, 1000 files, 4 unfinished uploads, 30 000 byte note body, 64 KiB chunks. Confirm or change.

---

## 13.2 Changes made during implementation

| # | Change | Reason |
|---|---|---|
| I1 | `ObjectStore` is a concrete wrapper, not a trait. Tests get a per test object prefix (`with_prefix`) and simulate an unreachable store with a missing bucket (`with_bucket`). | Every file test runs against real Garage v1.0.1, which a trait would only have hidden. |
| I2 | Uploads pass through `ChannelBody`, a bounded channel of four frames between axum's body and `put_object`. | The SDK needs a `Sync` body and axum's is not. Memory per upload stays at a few frames. |
| I3 | nginx gets a location for `/api/v1/files/{uuid}/content` with `client_max_body_size ${R16A_FILE_BODY_LIMIT}` (default `26m`), request buffering off and 310 s timeouts. Every other location keeps 64k. | The compose web container proxies `/api`, and its global limit would refuse uploads. |
| I4 | pdf.js 6.5 no longer has the `isEvalSupported` option or any eval path. It is still passed, as M3 asks. Fonts are drawn as paths (`disableFontFace`), so pdf.js never installs font faces into the page. Cmaps, standard fonts and the jbig2, openjpeg and qcms wasm are copied by `scripts/sync-shared.mjs` into the git ignored `public/assets/pdfjs/`. The QuickJS scripting engine is not shipped. | Angular refuses asset inputs outside the workspace, and the data is 4 MB. |
| I5 | `GET /notes` items also carry `version`. | Clients can show and compare it without opening the body. |
| I6 | The note body cap of 30 000 bytes is enforced by the clients. The server enforces 41 to 32 768 bytes of ciphertext, also a database check. | The server cannot measure plaintext. |
| I7 | The minimum file ciphertext is 65 578 bytes (one padded chunk), a database check. | Follows from M11. |
| I8 | Web dialogs holding plaintext or ids render their form only while open. | The browser run found two note dialogs on one page sharing ids, and closed dialogs should hold no plaintext. |
| I9 | The web transfer service wipes a key only if its buffer is still attached. | Transferring the key to the worker detaches it, and filling a detached view throws, which turned a finished upload into an error. Found by the browser run, covered by a unit test. |
| I10 | The compose init step uses the Garage v1.0.1 admin router's `globalAlias` parameter, and parses its pretty printed JSON after removing whitespace. | The v1.0.1 OpenAPI file documents `alias`, which the router ignores. |
| I11 | CI's `test-backend` starts a throwaway Garage v1.0.1 with per run keys and the compose init script. | The file tests need object storage. |
| I12 | `cargo deny` needed patch updates of serde_json, url, curve25519-dalek, serde and pin-project-lite, and an ignore for the unmaintained chrono advisory (decision 045). MSRV is now 1.94.1. | Advisories published since the last run, unrelated to the S3 crates. |
| I13 | Mobile deletes `file_picker`'s cache copies after every upload, on lock and at start. | The picker copies the chosen file into the app cache as plaintext. |

## 13.3 Implementation status (2026-12-13)

| Item | State |
|---|---|
| Vectors | vault-core (Vitest), Flutter and `vector-verify` (RustCrypto and dryoc) all pass the new note, file key, file meta and content vectors. Existing vectors are byte identical. |
| Backend | Every route has integration tests against Garage v1.0.1, including quota and its release on cancel and expiry, oversized and truncated uploads, cross user access, attachments, the deletion queue retrying a failed store, pending cleanup, the orphan sweep and account deletion removing objects. Migration verified on PostgreSQL 13 and 15. `cargo deny` and the musl image pass. |
| Web | Unit tests pass. A Chromium run against the prod-like compose stack with the real CSP passed every step (note create and edit, PNG and PDF previews, byte exact download, HTML refused, search and filter, an attachment, usage, lock, account deletion), with 48 API calls showing no plaintext in any body, every stored object in the content format with no plaintext, no CSP or Trusted Types violation, and every object of the account removed after deletion. |
| Mobile | Unit tests pass, including the isolate round trip and deletion of partial plaintext. The debug APK builds. Not run on a device or emulator, iOS not built (no macOS). |
| Extension | Unchanged, builds for both browsers, unit and e2e tests pass, and no document code is in its bundles. |
| Kubernetes | kubeconform strict passes. The NetworkPolicy has not been applied to the live cluster. |

## 14. Delivery plan

1. Vectors and `vault-core` codecs, `vector-verify` with dryoc, Flutter codec and vector tests. Nothing else starts until all three agree.
2. Migration, backend notes, storage wrapper (after the `cargo deny` and musl check), files, tasks, storage usage, tests, OpenAPI.
3. Compose with Garage, nginx limits, CI service container.
4. Web documents feature, attachments, transfers, preview, settings usage, CSP change, tests. Browser run against compose with network inspection.
5. Mobile documents feature, attachments, isolate transfers, preview, temp file handling, tests.
6. Kubernetes Secret, backend env, NetworkPolicy per Q3, kubeconform.
7. Docs, CLAUDE.md files, DECISIONS, OPERATING.
8. Full check: every test suite, linters, formatters, `cargo deny`, extension build and tests unchanged, then reviews (security, code quality, design) and the closing summary of changed files, migrations, config, open risks, and what sharing and extension support still need.

Nothing is committed at any step.
