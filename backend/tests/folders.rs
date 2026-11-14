mod common;

use axum::http::StatusCode;
use common::{Auth, TestApp, User, blob};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

fn new_folder() -> Value {
    json!({"id": Uuid::new_v4(), "name": blob(60)})
}

fn new_cred(folder: Option<&Value>) -> Value {
    let mut c = json!({"id": Uuid::new_v4(), "meta": blob(80), "secret": blob(120)});
    if let Some(f) = folder {
        c["folderId"] = f["id"].clone();
    }
    c
}

fn id(v: &Value) -> &str {
    v["id"].as_str().unwrap()
}

#[sqlx::test]
async fn create_list_rename_delete(db: PgPool) {
    let app = TestApp::new(db, &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);

    assert_eq!(app.call("GET", "/api/v1/folders", &t, None).await.body, json!([]));

    let f = new_folder();
    let r = app.call("POST", "/api/v1/folders", &t, Some(f.clone())).await;
    assert_eq!(r.status, StatusCode::CREATED);
    assert_eq!(r.body["id"], f["id"]);
    assert_eq!(r.body["name"], f["name"]);

    let dup = app.call("POST", "/api/v1/folders", &t, Some(f.clone())).await;
    assert_eq!(dup.status, StatusCode::CONFLICT);
    assert_eq!(dup.problem_type(), "urn:r16a:problem:folder-exists");

    let renamed = blob(70);
    let path = format!("/api/v1/folders/{}", id(&f));
    let r = app.call("PUT", &path, &t, Some(json!({"name": renamed}))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.body["name"], json!(renamed));

    let list = app.call("GET", "/api/v1/folders", &t, None).await;
    assert_eq!(list.body.as_array().unwrap().len(), 1);
    assert_eq!(list.body[0]["name"], json!(renamed));

    assert_eq!(app.call("DELETE", &path, &t, None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(app.call("DELETE", &path, &t, None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        app.call("DELETE", "/api/v1/folders/not-a-uuid", &t, None).await.status,
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test]
async fn credentials_file_into_folders_and_survive_folder_deletion(db: PgPool) {
    let app = TestApp::new(db, &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let f = new_folder();
    app.call("POST", "/api/v1/folders", &t, Some(f.clone())).await;

    let inside = new_cred(Some(&f));
    let r = app.call("POST", "/api/v1/credentials", &t, Some(inside.clone())).await;
    assert_eq!(r.status, StatusCode::CREATED);
    assert_eq!(r.body["folderId"], f["id"]);

    // Clients that predate folders send no folderId and get a credential in no folder.
    let loose = new_cred(None);
    let r = app.call("POST", "/api/v1/credentials", &t, Some(loose.clone())).await;
    assert_eq!(r.body["folderId"], Value::Null);

    let move_path = format!("/api/v1/credentials/{}/folder", id(&loose));
    let r = app
        .call("PUT", &move_path, &t, Some(json!({"folderId": f["id"]})))
        .await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.body["folderId"], f["id"]);
    assert_eq!(r.body["meta"], loose["meta"], "moving leaves the sealed blobs alone");

    let r = app.call("PUT", &move_path, &t, Some(json!({"folderId": null}))).await;
    assert_eq!(r.body["folderId"], Value::Null);
    app.call("PUT", &move_path, &t, Some(json!({"folderId": f["id"]})))
        .await;

    app.call("DELETE", &format!("/api/v1/folders/{}", id(&f)), &t, None)
        .await;
    let list = app.call("GET", "/api/v1/credentials", &t, None).await;
    let rows = list.body.as_array().unwrap();
    assert_eq!(rows.len(), 2, "deleting a folder keeps its credentials");
    assert!(rows.iter().all(|c| c["folderId"].is_null()));
}

#[sqlx::test]
async fn unknown_folders_and_credentials_are_not_found(db: PgPool) {
    let app = TestApp::new(db, &[]);
    let t = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let ghost = new_folder();

    let r = app
        .call("POST", "/api/v1/credentials", &t, Some(new_cred(Some(&ghost))))
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);

    let c = new_cred(None);
    app.call("POST", "/api/v1/credentials", &t, Some(c.clone())).await;
    let r = app
        .call(
            "PUT",
            &format!("/api/v1/credentials/{}/folder", id(&c)),
            &t,
            Some(json!({"folderId": ghost["id"]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);

    let r = app
        .call(
            "PUT",
            &format!("/api/v1/credentials/{}/folder", Uuid::new_v4()),
            &t,
            Some(json!({"folderId": null})),
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);

    let r = app
        .call(
            "PUT",
            &format!("/api/v1/folders/{}", id(&ghost)),
            &t,
            Some(json!({"name": blob(60)})),
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
}

#[sqlx::test]
async fn rejects_malformed_names(db: PgPool) {
    let app = TestApp::new(db, &[]);
    let t = Auth::Cookie(app.register(&User::new("bob", 2)).await);
    for name in [json!(common::b64(&[2u8; 60])), json!(blob(40)), json!("%%%")] {
        let r = app
            .call(
                "POST",
                "/api/v1/folders",
                &t,
                Some(json!({"id": Uuid::new_v4(), "name": name})),
            )
            .await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST);
    }
    let r = app
        .call(
            "POST",
            "/api/v1/folders",
            &t,
            Some(json!({"id": Uuid::new_v4(), "name": blob(2049)})),
        )
        .await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
    let r = app
        .call(
            "POST",
            "/api/v1/folders",
            &t,
            Some(json!({"id": Uuid::new_v4(), "name": blob(2048)})),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED);
    let mut extra = new_folder();
    extra["parentId"] = json!(Uuid::new_v4());
    assert_eq!(
        app.call("POST", "/api/v1/folders", &t, Some(extra)).await.status,
        StatusCode::BAD_REQUEST
    );
}

#[sqlx::test]
async fn requires_authentication(db: PgPool) {
    let app = TestApp::new(db, &[]);
    for (method, path, body) in [
        ("GET", "/api/v1/folders".to_owned(), None),
        ("POST", "/api/v1/folders".to_owned(), Some(new_folder())),
        (
            "PUT",
            format!("/api/v1/folders/{}", Uuid::new_v4()),
            Some(json!({"name": blob(60)})),
        ),
        ("DELETE", format!("/api/v1/folders/{}", Uuid::new_v4()), None),
        (
            "PUT",
            format!("/api/v1/credentials/{}/folder", Uuid::new_v4()),
            Some(json!({"folderId": null})),
        ),
    ] {
        assert_eq!(
            app.call(method, &path, &Auth::None, body).await.status,
            StatusCode::UNAUTHORIZED,
            "{method} {path}"
        );
    }
}

#[sqlx::test]
async fn cross_user_isolation(db: PgPool) {
    let app = TestApp::new(db, &[]);
    let a = Auth::Cookie(app.register(&User::new("alice", 1)).await);
    let b = Auth::Cookie(app.register(&User::new("bob", 2)).await);

    let fa = new_folder();
    app.call("POST", "/api/v1/folders", &a, Some(fa.clone())).await;
    let ca = new_cred(Some(&fa));
    app.call("POST", "/api/v1/credentials", &a, Some(ca.clone())).await;

    assert_eq!(app.call("GET", "/api/v1/folders", &b, None).await.body, json!([]));
    let fa_path = format!("/api/v1/folders/{}", id(&fa));
    assert_eq!(
        app.call("PUT", &fa_path, &b, Some(json!({"name": blob(60)})))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.call("DELETE", &fa_path, &b, None).await.status,
        StatusCode::NOT_FOUND
    );

    // B cannot file a credential in A's folder, whether new or moved.
    assert_eq!(
        app.call("POST", "/api/v1/credentials", &b, Some(new_cred(Some(&fa))))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    let cb = new_cred(None);
    app.call("POST", "/api/v1/credentials", &b, Some(cb.clone())).await;
    let r = app
        .call(
            "PUT",
            &format!("/api/v1/credentials/{}/folder", id(&cb)),
            &b,
            Some(json!({"folderId": fa["id"]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);

    // Nor move A's credential out of A's folder.
    let r = app
        .call(
            "PUT",
            &format!("/api/v1/credentials/{}/folder", id(&ca)),
            &b,
            Some(json!({"folderId": null})),
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);

    // Reusing A's folder id gives B a separate folder of its own.
    let mut same_id = new_folder();
    same_id["id"] = fa["id"].clone();
    assert_eq!(
        app.call("POST", "/api/v1/folders", &b, Some(same_id)).await.status,
        StatusCode::CREATED
    );

    let a_folders = app.call("GET", "/api/v1/folders", &a, None).await;
    assert_eq!(a_folders.body[0]["name"], fa["name"]);
    let a_creds = app.call("GET", "/api/v1/credentials", &a, None).await;
    assert_eq!(a_creds.body[0]["folderId"], fa["id"]);
}

#[sqlx::test]
async fn enforces_the_per_user_limit(db: PgPool) {
    let app = TestApp::new(db.clone(), &[]);
    let t = Auth::Cookie(app.register(&User::new("hoarder", 5)).await);
    sqlx::query(
        "insert into folders (id, user_id, name_ct)
         select gen_random_uuid(), u.id, decode(repeat('01', 41), 'hex')
         from users u, generate_series(1, 499) where u.username = 'hoarder'",
    )
    .execute(&db)
    .await
    .unwrap();
    assert_eq!(
        app.call("POST", "/api/v1/folders", &t, Some(new_folder())).await.status,
        StatusCode::CREATED
    );
    let over = app.call("POST", "/api/v1/folders", &t, Some(new_folder())).await;
    assert_eq!(over.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(over.problem_type(), "urn:r16a:problem:folder-limit");
}
