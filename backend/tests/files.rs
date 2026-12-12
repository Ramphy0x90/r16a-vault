//! File routes against a real Garage (the dev compose file, or R16A_TEST_S3_*). Every test
//! writes below its own object prefix, so tests sharing the bucket never see each other.

mod common;

use std::time::Duration;

use axum::{
    body::Body,
    http::{Request, StatusCode, header},
};
use bytes::Bytes;
use common::{Auth, COOKIE, ORIGIN, Resp, TestApp, User, blob};
use r16a_vault_backend::files::{service::ciphertext_len, tasks};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

/// One chunk, the smallest valid file.
const ONE: u64 = 65_578;

fn content(size: u64, seed: u8) -> Vec<u8> {
    let mut v = vec![0x01u8];
    v.extend((1..size).map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed)));
    v
}

fn new_file(size: u64, credential: Option<&str>) -> Value {
    json!({
        "id": Uuid::new_v4(),
        "meta": blob(120),
        "wrappedKey": blob(73),
        "size": size,
        "credentialId": credential,
    })
}

fn fid(v: &Value) -> String {
    v["id"].as_str().unwrap().to_owned()
}

fn cookie(auth: &Auth) -> String {
    match auth {
        Auth::Cookie(t) => format!("{COOKIE}={t}"),
        _ => panic!("tests use cookies"),
    }
}

async fn put_content(app: &TestApp, auth: &Auth, id: &str, body: Body, length: Option<u64>) -> Resp {
    let mut b = Request::builder()
        .method("PUT")
        .uri(format!("/api/v1/files/{id}/content"))
        .header(header::ORIGIN, ORIGIN)
        .header("x-r16a-request", "1")
        .header(header::COOKIE, cookie(auth))
        .header(header::CONTENT_TYPE, "application/octet-stream");
    if let Some(n) = length {
        b = b.header(header::CONTENT_LENGTH, n);
    }
    app.send(b.body(body).unwrap()).await
}

async fn download(app: &TestApp, auth: &Auth, id: &str) -> (StatusCode, Vec<u8>) {
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let req = Request::builder()
        .uri(format!("/api/v1/files/{id}/content"))
        .header(header::COOKIE, cookie(auth))
        .body(Body::empty())
        .unwrap();
    let res = app.router.clone().oneshot(req).await.unwrap();
    let status = res.status();
    (status, res.into_body().collect().await.unwrap().to_bytes().to_vec())
}

/// Creates, uploads and completes a file, returning its JSON.
async fn stored_file(app: &TestApp, auth: &Auth, size: u64, credential: Option<&str>) -> Value {
    let f = new_file(size, credential);
    let r = app.call("POST", "/api/v1/files", auth, Some(f.clone())).await;
    assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.body);
    let r = put_content(app, auth, &fid(&f), Body::from(content(size, 3)), Some(size)).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT, "{:?}", r.body);
    let r = app
        .call("POST", &format!("/api/v1/files/{}/complete", fid(&f)), auth, None)
        .await;
    assert_eq!(r.status, StatusCode::OK, "{:?}", r.body);
    r.body
}

async fn object_key(db: &PgPool, id: &str) -> String {
    sqlx::query_scalar("select object_key from files where id = $1::uuid")
        .bind(id)
        .fetch_one(db)
        .await
        .unwrap()
}

async fn used(app: &TestApp, auth: &Auth) -> i64 {
    app.call("GET", "/api/v1/me/storage", auth, None).await.body["bytesUsed"]
        .as_i64()
        .unwrap()
}

async fn queue_len(db: &PgPool) -> i64 {
    sqlx::query_scalar("select count(*) from object_deletions")
        .fetch_one(db)
        .await
        .unwrap()
}

#[sqlx::test]
async fn upload_complete_list_download_delete(db: PgPool) {
    let app = TestApp::with_files(db.clone(), &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let store = app.state.store.clone().unwrap();

    let size = ciphertext_len(150_000);
    let f = new_file(size, None);
    let r = app.call("POST", "/api/v1/files", &t, Some(f.clone())).await;
    assert_eq!(r.status, StatusCode::CREATED);
    assert_eq!(r.body["state"], "pending");
    let path = format!("/api/v1/files/{}", fid(&f));

    // A pending file is invisible to reads.
    assert_eq!(app.call("GET", "/api/v1/files", &t, None).await.body, json!([]));
    assert_eq!(app.call("GET", &path, &t, None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(download(&app, &t, &fid(&f)).await.0, StatusCode::NOT_FOUND);
    let early = app.call("POST", &format!("{path}/complete"), &t, None).await;
    assert_eq!(early.status, StatusCode::CONFLICT);

    let bytes = content(size, 9);
    // Uneven frames, as a real network delivers them.
    let frames: Vec<Result<Bytes, std::io::Error>> =
        bytes.chunks(10_007).map(|c| Ok(Bytes::copy_from_slice(c))).collect();
    let r = put_content(
        &app,
        &t,
        &fid(&f),
        Body::from_stream(futures_util::stream::iter(frames)),
        Some(size),
    )
    .await;
    assert_eq!(r.status, StatusCode::NO_CONTENT, "{:?}", r.body);

    // Only one upload per file.
    let again = put_content(&app, &t, &fid(&f), Body::from(bytes.clone()), Some(size)).await;
    assert_eq!(again.status, StatusCode::CONFLICT);

    let done = app.call("POST", &format!("{path}/complete"), &t, None).await;
    assert_eq!(done.status, StatusCode::OK);
    assert_eq!(done.body["state"], "complete");
    assert_eq!(done.body["size"], size);
    assert_eq!(done.body["wrappedKey"], f["wrappedKey"]);
    // Completing twice is harmless.
    assert_eq!(
        app.call("POST", &format!("{path}/complete"), &t, None).await.status,
        StatusCode::OK
    );

    let list = app.call("GET", "/api/v1/files", &t, None).await.body;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(used(&app, &t).await, i64::try_from(size).unwrap());

    let (status, got) = download(&app, &t, &fid(&f)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(got, bytes);

    let key = object_key(&db, &fid(&f)).await;
    assert!(key.starts_with(store.prefix()));
    assert_eq!(store.head(&key).await.unwrap(), Some(size));
    assert_eq!(app.call("DELETE", &path, &t, None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(store.head(&key).await.unwrap(), None);
    assert_eq!(queue_len(&db).await, 0);
    assert_eq!(app.call("DELETE", &path, &t, None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(used(&app, &t).await, 0);
}

#[sqlx::test]
async fn download_has_safe_headers(db: PgPool) {
    use tower::ServiceExt;
    let app = TestApp::with_files(db, &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let f = stored_file(&app, &t, ONE, None).await;
    let req = Request::builder()
        .uri(format!("/api/v1/files/{}/content", fid(&f)))
        .header(header::COOKIE, cookie(&t))
        .body(Body::empty())
        .unwrap();
    let res = app.router.clone().oneshot(req).await.unwrap();
    let h = res.headers();
    assert_eq!(h[header::CONTENT_TYPE], "application/octet-stream");
    assert_eq!(h[header::CONTENT_DISPOSITION], "attachment");
    assert_eq!(h[header::CONTENT_LENGTH], ONE.to_string().as_str());
    assert_eq!(h[header::CACHE_CONTROL], "no-store");
    assert_eq!(h[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
}

#[sqlx::test]
async fn quota_is_reserved_and_released(db: PgPool) {
    // Room for three one chunk files.
    let quota = (3 * ONE + 10).to_string();
    let app = TestApp::with_files(db.clone(), &[("R16A_STORAGE_QUOTA_BYTES", quota.as_str())]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);

    stored_file(&app, &t, ONE, None).await;
    // Pending files hold their reservation before any byte arrives.
    let p1 = new_file(ONE, None);
    let p2 = new_file(ONE, None);
    assert_eq!(
        app.call("POST", "/api/v1/files", &t, Some(p1.clone())).await.status,
        StatusCode::CREATED
    );
    assert_eq!(
        app.call("POST", "/api/v1/files", &t, Some(p2.clone())).await.status,
        StatusCode::CREATED
    );
    assert_eq!(used(&app, &t).await, i64::try_from(3 * ONE).unwrap());
    let over = app.call("POST", "/api/v1/files", &t, Some(new_file(ONE, None))).await;
    assert_eq!(over.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(over.problem_type(), "urn:r16a:problem:storage-quota-exceeded");

    // Cancelling releases the reservation.
    let r = app
        .call("DELETE", &format!("/api/v1/files/{}", fid(&p1)), &t, None)
        .await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert_eq!(used(&app, &t).await, i64::try_from(2 * ONE).unwrap());
    let p3 = new_file(ONE, None);
    assert_eq!(
        app.call("POST", "/api/v1/files", &t, Some(p3)).await.status,
        StatusCode::CREATED
    );

    // Expiry releases it too. Both unfinished rows are aged past the TTL.
    sqlx::query("update files set updated_at = now() - interval '2 hours' where state <> 'complete'")
        .execute(&db)
        .await
        .unwrap();
    tasks::expire_unfinished(&app.state).await;
    assert_eq!(used(&app, &t).await, i64::try_from(ONE).unwrap());
    assert_eq!(
        app.call("POST", "/api/v1/files", &t, Some(new_file(ONE, None)))
            .await
            .status,
        StatusCode::CREATED
    );
    // The expired rows queued their (never written) objects, and draining forgets them.
    tasks::drain_deletions(&app.state, app.state.store.as_ref().unwrap()).await;
    assert_eq!(queue_len(&db).await, 0);
}

#[sqlx::test]
async fn parallel_creates_cannot_overshoot_quota(db: PgPool) {
    let quota = (2 * ONE).to_string();
    let app = TestApp::with_files(
        db,
        &[
            ("R16A_STORAGE_QUOTA_BYTES", quota.as_str()),
            ("R16A_MAX_PENDING_UPLOADS", "10"),
        ],
    );
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let calls = (0..6).map(|_| app.call("POST", "/api/v1/files", &t, Some(new_file(ONE, None))));
    let results = futures_util::future::join_all(calls).await;
    let created = results.iter().filter(|r| r.status == StatusCode::CREATED).count();
    assert_eq!(created, 2);
}

#[sqlx::test]
async fn sizes_and_caps_are_enforced(db: PgPool) {
    let app = TestApp::with_files(
        db,
        &[
            ("R16A_FILE_MAX_BYTES", "100000"),
            ("R16A_MAX_FILES", "3"),
            ("R16A_MAX_PENDING_UPLOADS", "2"),
        ],
    );
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);

    let r = app
        .call(
            "POST",
            "/api/v1/files",
            &t,
            Some(new_file(ciphertext_len(200_000), None)),
        )
        .await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(r.problem_type(), "urn:r16a:problem:file-too-large");
    for bad in [0, 41, ONE - 1, ONE + 1] {
        let r = app.call("POST", "/api/v1/files", &t, Some(new_file(bad, None))).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "size {bad}");
    }
    let mut key = new_file(ONE, None);
    key["wrappedKey"] = json!(blob(72));
    assert_eq!(
        app.call("POST", "/api/v1/files", &t, Some(key)).await.status,
        StatusCode::BAD_REQUEST
    );

    // Two unfinished uploads are the most one account may have open.
    app.call("POST", "/api/v1/files", &t, Some(new_file(ONE, None))).await;
    app.call("POST", "/api/v1/files", &t, Some(new_file(ONE, None))).await;
    let r = app.call("POST", "/api/v1/files", &t, Some(new_file(ONE, None))).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(r.problem_type(), "urn:r16a:problem:too-many-pending-uploads");

    sqlx::query("update files set state = 'complete'")
        .execute(&app.db)
        .await
        .unwrap();
    app.call("POST", "/api/v1/files", &t, Some(new_file(ONE, None))).await;
    let r = app.call("POST", "/api/v1/files", &t, Some(new_file(ONE, None))).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(r.problem_type(), "urn:r16a:problem:file-limit");
}

#[sqlx::test]
async fn bad_uploads_leave_nothing_stored(db: PgPool) {
    let app = TestApp::with_files(db.clone(), &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let store = app.state.store.clone().unwrap();
    let f = new_file(ONE, None);
    app.call("POST", "/api/v1/files", &t, Some(f.clone())).await;
    let id = fid(&f);
    let key = object_key(&db, &id).await;
    let bytes = content(ONE, 1);

    let r = put_content(&app, &t, &id, Body::from(bytes.clone()), None).await;
    assert_eq!(r.status, StatusCode::LENGTH_REQUIRED);

    let r = put_content(&app, &t, &id, Body::from(bytes.clone()), Some(ONE + 1)).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.problem_type(), "urn:r16a:problem:upload-size-mismatch");

    // Truncated. The header promises the full size but the body stops early.
    let short = Body::from(bytes[..1000].to_vec());
    let r = put_content(&app, &t, &id, short, Some(ONE)).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.problem_type(), "urn:r16a:problem:upload-size-mismatch");

    // Longer than declared.
    let mut long = bytes.clone();
    long.push(0);
    let r = put_content(&app, &t, &id, Body::from(long), Some(ONE)).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    // A body that breaks off with an error, as a dropped connection does.
    let frames: Vec<Result<Bytes, std::io::Error>> = vec![
        Ok(Bytes::copy_from_slice(&bytes[..5000])),
        Err(std::io::Error::other("reset")),
    ];
    let r = put_content(
        &app,
        &t,
        &id,
        Body::from_stream(futures_util::stream::iter(frames)),
        Some(ONE),
    )
    .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    let mut wrong_version = bytes.clone();
    wrong_version[0] = 0x02;
    let r = put_content(&app, &t, &id, Body::from(wrong_version), Some(ONE)).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.problem_type(), "urn:r16a:problem:invalid-file-content");

    // Every failure left the row pending and the bucket empty, so a retry works.
    assert_eq!(store.head(&key).await.unwrap(), None);
    let state: String = sqlx::query_scalar("select state from files")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(state, "pending");
    let r = put_content(&app, &t, &id, Body::from(bytes), Some(ONE)).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);

    // A body above the route's own limit is cut off before any handler logic.
    let small = TestApp::with_files(db, &[("R16A_FILE_MAX_BYTES", "10")]);
    let t2 = Auth::Cookie(small.register(&User::new("bob", 2)).await);
    let r = put_content(&small, &t2, &id, Body::from(content(3 * ONE, 0)), Some(3 * ONE)).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[sqlx::test]
async fn json_routes_keep_the_global_body_limit(db: PgPool) {
    let app = TestApp::with_files(db, &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let mut big = new_file(ONE, None);
    big["meta"] = json!("A".repeat(70 * 1024));
    let r = app.call("POST", "/api/v1/files", &t, Some(big)).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[sqlx::test]
async fn other_users_files_are_invisible(db: PgPool) {
    let app = TestApp::with_files(db, &[]);
    let a = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let b = Auth::Cookie(app.register(&User::new("bob", 2)).await);
    let f = stored_file(&app, &a, ONE, None).await;
    let pending = new_file(ONE, None);
    app.call("POST", "/api/v1/files", &a, Some(pending.clone())).await;
    let path = format!("/api/v1/files/{}", fid(&f));

    assert_eq!(app.call("GET", "/api/v1/files", &b, None).await.body, json!([]));
    assert_eq!(app.call("GET", &path, &b, None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(download(&app, &b, &fid(&f)).await.0, StatusCode::NOT_FOUND);
    assert_eq!(
        app.call("POST", &format!("{path}/complete"), &b, None).await.status,
        StatusCode::NOT_FOUND
    );
    let attach = json!({"credentialId": null});
    assert_eq!(
        app.call("PUT", &format!("{path}/credential"), &b, Some(attach))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(app.call("DELETE", &path, &b, None).await.status, StatusCode::NOT_FOUND);
    let r = put_content(&app, &b, &fid(&pending), Body::from(content(ONE, 0)), Some(ONE)).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(used(&app, &b).await, 0);
    // Still there for its owner.
    assert_eq!(download(&app, &a, &fid(&f)).await.0, StatusCode::OK);
    assert_eq!(
        app.call("GET", "/api/v1/files", &Auth::None, None).await.status,
        StatusCode::UNAUTHORIZED
    );
}

#[sqlx::test]
async fn attachments_follow_their_credential(db: PgPool) {
    let app = TestApp::with_files(db.clone(), &[]);
    let a = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let b = Auth::Cookie(app.register(&User::new("bob", 2)).await);
    let store = app.state.store.clone().unwrap();
    let cred = json!({"id": Uuid::new_v4(), "meta": blob(80), "secret": blob(80)});
    app.call("POST", "/api/v1/credentials", &a, Some(cred.clone())).await;
    let foreign = json!({"id": Uuid::new_v4(), "meta": blob(80), "secret": blob(80)});
    app.call("POST", "/api/v1/credentials", &b, Some(foreign.clone())).await;
    let cid = cred["id"].as_str().unwrap();
    let files_of = format!("/api/v1/credentials/{cid}/files");

    let attached = stored_file(&app, &a, ONE, Some(cid)).await;
    assert_eq!(attached["credentialId"], cred["id"]);
    let loose = stored_file(&app, &a, ONE, None).await;
    let r = app.call("GET", &files_of, &a, None).await;
    assert_eq!(r.body.as_array().unwrap().len(), 1);
    assert_eq!(app.call("GET", &files_of, &b, None).await.status, StatusCode::NOT_FOUND);

    // Attaching to someone else's credential looks like attaching to a missing one.
    let fcid = foreign["id"].as_str().unwrap();
    let r = app
        .call("POST", "/api/v1/files", &a, Some(new_file(ONE, Some(fcid))))
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let attach = format!("/api/v1/files/{}/credential", fid(&loose));
    let r = app.call("PUT", &attach, &a, Some(json!({"credentialId": fcid}))).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let r = app.call("PUT", &attach, &a, Some(json!({"credentialId": cid}))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(
        app.call("GET", &files_of, &a, None)
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let r = app.call("PUT", &attach, &a, Some(json!({"credentialId": null}))).await;
    assert_eq!(r.body["credentialId"], Value::Null);

    // Deleting the credential deletes its attachments and queues their objects.
    let key = object_key(&db, &fid(&attached)).await;
    let r = app
        .call("DELETE", &format!("/api/v1/credentials/{cid}"), &a, None)
        .await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert_eq!(
        app.call("GET", &format!("/api/v1/files/{}", fid(&attached)), &a, None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.call("GET", "/api/v1/files", &a, None)
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(queue_len(&db).await, 1);
    tasks::drain_deletions(&app.state, &store).await;
    assert_eq!(store.head(&key).await.unwrap(), None);
    assert_eq!(queue_len(&db).await, 0);
}

#[sqlx::test]
async fn account_deletion_removes_every_object(db: PgPool) {
    let app = TestApp::with_files(db.clone(), &[]);
    let u = User::new("alice", 1);
    let t = Auth::Cookie(app.register(&u).await);
    let store = app.state.store.clone().unwrap();
    let f1 = stored_file(&app, &t, ONE, None).await;
    let f2 = stored_file(&app, &t, ciphertext_len(70_000), None).await;
    let keys = [object_key(&db, &fid(&f1)).await, object_key(&db, &fid(&f2)).await];

    let r = app
        .call(
            "DELETE",
            "/api/v1/me",
            &t,
            Some(json!({"authKey": common::b64(&u.auth_key)})),
        )
        .await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    // The rows are gone with the account, the queue still knows both objects.
    assert_eq!(queue_len(&db).await, 2);
    tasks::drain_deletions(&app.state, &store).await;
    for k in &keys {
        assert_eq!(store.head(k).await.unwrap(), None);
    }
    assert_eq!(queue_len(&db).await, 0);
    assert!(store.list().await.unwrap().is_empty());
}

#[sqlx::test]
async fn deletion_queue_retries_until_the_store_answers(db: PgPool) {
    let app = TestApp::with_files(db.clone(), &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let store = app.state.store.clone().unwrap();
    let f = stored_file(&app, &t, ONE, None).await;
    let key = object_key(&db, &fid(&f)).await;
    // Remove the row directly, as an operator's SQL would. The trigger still queues the object.
    sqlx::query("delete from files").execute(&db).await.unwrap();
    assert_eq!(queue_len(&db).await, 1);

    let broken = store.clone().with_bucket(format!("missing-{}", Uuid::new_v4()));
    tasks::drain_deletions(&app.state, &broken).await;
    let (attempts, later): (i32, bool) =
        sqlx::query_as("select attempts, next_attempt_at > now() from object_deletions")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!((attempts, later), (1, true));
    assert_eq!(store.head(&key).await.unwrap(), Some(ONE));

    // Not due yet, so a working store leaves it alone until the backoff ends.
    tasks::drain_deletions(&app.state, &store).await;
    assert_eq!(queue_len(&db).await, 1);
    sqlx::query("update object_deletions set next_attempt_at = now()")
        .execute(&db)
        .await
        .unwrap();
    tasks::drain_deletions(&app.state, &store).await;
    assert_eq!(queue_len(&db).await, 0);
    assert_eq!(store.head(&key).await.unwrap(), None);
}

#[sqlx::test]
async fn orphan_sweep_queues_unknown_objects(db: PgPool) {
    let app = TestApp::with_files(
        db.clone(),
        &[
            ("R16A_FILE_TRANSFER_TIMEOUT_SECS", "1"),
            ("R16A_FILE_PENDING_TTL_SECS", "2"),
        ],
    );
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let store = app.state.store.clone().unwrap();
    let kept = stored_file(&app, &t, ONE, None).await;
    let kept_key = object_key(&db, &fid(&kept)).await;

    // An object no row knows about, as left by an upload that finished after its row went.
    let orphan = format!("{}orphan", store.prefix());
    let (tx, body) = r16a_vault_backend::storage::ChannelBody::new(ONE);
    let send = async move {
        tx.send(Ok(Bytes::from(content(ONE, 5)))).await.unwrap();
    };
    let (_, put) = tokio::join!(send, store.put_stream(&orphan, ONE, body));
    put.unwrap();

    // Fresh objects are left alone, an upload may still be completing.
    tasks::sweep_orphans(&app.state, &store).await;
    assert_eq!(queue_len(&db).await, 0);

    tokio::time::sleep(Duration::from_secs(3)).await;
    tasks::sweep_orphans(&app.state, &store).await;
    assert_eq!(queue_len(&db).await, 1);
    tasks::drain_deletions(&app.state, &store).await;
    assert_eq!(store.head(&orphan).await.unwrap(), None);
    assert_eq!(store.head(&kept_key).await.unwrap(), Some(ONE));
}

#[sqlx::test]
async fn files_disabled_without_storage(db: PgPool) {
    let app = TestApp::new(db, &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let r = app.call("POST", "/api/v1/files", &t, Some(new_file(ONE, None))).await;
    assert_eq!(r.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(r.problem_type(), "urn:r16a:problem:files-disabled");
    assert_eq!(
        app.call("GET", "/api/v1/auth/config", &Auth::None, None).await.body["filesEnabled"],
        false
    );
    let usage = app.call("GET", "/api/v1/me/storage", &t, None).await.body;
    assert_eq!(usage["filesEnabled"], false);
    assert_eq!(usage["maxNotes"], 1000);
    // Notes need no storage.
    let note = json!({"id": Uuid::new_v4(), "meta": blob(80), "secret": blob(80)});
    assert_eq!(
        app.call("POST", "/api/v1/notes", &t, Some(note)).await.status,
        StatusCode::CREATED
    );
    assert_eq!(
        app.call("GET", "/readyz", &Auth::None, None).await.status,
        StatusCode::OK
    );
}

#[sqlx::test]
async fn readiness_follows_the_bucket(db: PgPool) {
    let app = TestApp::with_files(db.clone(), &[]);
    assert_eq!(
        app.call("GET", "/readyz", &Auth::None, None).await.status,
        StatusCode::OK
    );
    assert_eq!(
        app.call("GET", "/api/v1/auth/config", &Auth::None, None).await.body["filesEnabled"],
        true
    );
    let down = TestApp::with_files(db, &[("R16A_S3_ENDPOINT", "http://127.0.0.1:9")]);
    assert_eq!(
        down.call("GET", "/readyz", &Auth::None, None).await.status,
        StatusCode::SERVICE_UNAVAILABLE
    );
}
