mod common;

use axum::http::StatusCode;
use common::{Auth, TestApp, User, blob};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

fn new_note() -> Value {
    json!({"id": Uuid::new_v4(), "meta": blob(80), "secret": blob(400)})
}

fn path(n: &Value) -> String {
    format!("/api/v1/notes/{}", n["id"].as_str().unwrap())
}

#[sqlx::test]
async fn create_list_get_update_delete(db: PgPool) {
    let app = TestApp::new(db, &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    assert_eq!(app.call("GET", "/api/v1/notes", &t, None).await.body, json!([]));

    let n = new_note();
    let r = app.call("POST", "/api/v1/notes", &t, Some(n.clone())).await;
    assert_eq!(r.status, StatusCode::CREATED);
    assert_eq!(r.body["secret"], n["secret"]);
    assert_eq!(r.body["version"], 1);

    let dup = app.call("POST", "/api/v1/notes", &t, Some(n.clone())).await;
    assert_eq!(dup.status, StatusCode::CONFLICT);
    assert_eq!(dup.problem_type(), "urn:r16a:problem:note-exists");

    // The list carries the title blob only, the body stays behind until the note is opened.
    let list = app.call("GET", "/api/v1/notes", &t, None).await.body;
    assert_eq!(list[0]["meta"], n["meta"]);
    assert!(list[0].get("secret").is_none());

    let got = app.call("GET", &path(&n), &t, None).await;
    assert_eq!(got.status, StatusCode::OK);
    assert_eq!(got.body["secret"], n["secret"]);

    let edit = json!({"meta": blob(90), "secret": blob(500), "version": 1});
    let r = app.call("PUT", &path(&n), &t, Some(edit.clone())).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.body["version"], 2);
    assert_eq!(r.body["secret"], edit["secret"]);

    // A device that read version 1 cannot overwrite the newer edit.
    let stale = app.call("PUT", &path(&n), &t, Some(edit)).await;
    assert_eq!(stale.status, StatusCode::CONFLICT);
    assert_eq!(stale.problem_type(), "urn:r16a:problem:note-version-mismatch");

    assert_eq!(
        app.call("DELETE", &path(&n), &t, None).await.status,
        StatusCode::NO_CONTENT
    );
    assert_eq!(app.call("GET", &path(&n), &t, None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        app.call("DELETE", &path(&n), &t, None).await.status,
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test]
async fn other_users_notes_are_invisible(db: PgPool) {
    let app = TestApp::new(db, &[]);
    let a = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let b = Auth::Cookie(app.register(&User::new("bob", 2)).await);
    let n = new_note();
    assert_eq!(
        app.call("POST", "/api/v1/notes", &a, Some(n.clone())).await.status,
        StatusCode::CREATED
    );

    assert_eq!(app.call("GET", "/api/v1/notes", &b, None).await.body, json!([]));
    assert_eq!(app.call("GET", &path(&n), &b, None).await.status, StatusCode::NOT_FOUND);
    let edit = json!({"meta": blob(90), "secret": blob(90), "version": 1});
    assert_eq!(
        app.call("PUT", &path(&n), &b, Some(edit)).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.call("DELETE", &path(&n), &b, None).await.status,
        StatusCode::NOT_FOUND
    );
    // The same id in another account is unrelated and reveals nothing.
    assert_eq!(
        app.call("POST", "/api/v1/notes", &b, Some(n.clone())).await.status,
        StatusCode::CREATED
    );
    assert_eq!(app.call("GET", &path(&n), &a, None).await.status, StatusCode::OK);
}

#[sqlx::test]
async fn rejects_bad_input_and_limits(db: PgPool) {
    let app = TestApp::new(db, &[("R16A_MAX_NOTES", "2")]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);

    let mut bad = new_note();
    bad["meta"] = json!("not base64!!");
    assert_eq!(
        app.call("POST", "/api/v1/notes", &t, Some(bad)).await.status,
        StatusCode::BAD_REQUEST
    );

    let mut too_big = new_note();
    too_big["secret"] = json!(blob(32 * 1024 + 1));
    let r = app.call("POST", "/api/v1/notes", &t, Some(too_big)).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);

    let mut largest = new_note();
    largest["meta"] = json!(blob(8192));
    largest["secret"] = json!(blob(32 * 1024));
    assert_eq!(
        app.call("POST", "/api/v1/notes", &t, Some(largest)).await.status,
        StatusCode::CREATED
    );

    let mut unknown = new_note();
    unknown["extra"] = json!(1);
    assert_eq!(
        app.call("POST", "/api/v1/notes", &t, Some(unknown)).await.status,
        StatusCode::BAD_REQUEST
    );

    assert_eq!(
        app.call("POST", "/api/v1/notes", &t, Some(new_note())).await.status,
        StatusCode::CREATED
    );
    let r = app.call("POST", "/api/v1/notes", &t, Some(new_note())).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(r.problem_type(), "urn:r16a:problem:note-limit");

    assert_eq!(
        app.call("GET", "/api/v1/notes/not-a-uuid", &t, None).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.call("GET", "/api/v1/notes", &Auth::None, None).await.status,
        StatusCode::UNAUTHORIZED
    );
}

#[sqlx::test]
async fn account_deletion_removes_notes(db: PgPool) {
    let app = TestApp::new(db.clone(), &[]);
    let u = User::new("alice", 1);
    let t = Auth::Cookie(app.register(&u).await);
    app.call("POST", "/api/v1/notes", &t, Some(new_note())).await;
    let r = app
        .call(
            "DELETE",
            "/api/v1/me",
            &t,
            Some(json!({"authKey": common::b64(&u.auth_key)})),
        )
        .await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    let left: i64 = sqlx::query_scalar("select count(*) from notes")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(left, 0);
}
