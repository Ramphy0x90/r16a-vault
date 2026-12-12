//! SQL for the notes table. Every statement is scoped by `user_id`.

use sqlx::PgExecutor;
use time::OffsetDateTime;
use uuid::Uuid;

pub struct NoteSummaryRow {
    pub id: Uuid,
    pub meta_ct: Vec<u8>,
    pub version: i32,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

pub struct NoteRow {
    pub id: Uuid,
    pub meta_ct: Vec<u8>,
    pub secret_ct: Vec<u8>,
    pub version: i32,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

pub async fn list(db: impl PgExecutor<'_>, user_id: Uuid) -> sqlx::Result<Vec<NoteSummaryRow>> {
    sqlx::query_as!(
        NoteSummaryRow,
        "select id, meta_ct, version, created_at, updated_at from notes
         where user_id = $1 order by created_at, id",
        user_id
    )
    .fetch_all(db)
    .await
}

pub async fn get(db: impl PgExecutor<'_>, id: Uuid, user_id: Uuid) -> sqlx::Result<Option<NoteRow>> {
    sqlx::query_as!(
        NoteRow,
        "select id, meta_ct, secret_ct, version, created_at, updated_at from notes where id = $1 and user_id = $2",
        id,
        user_id
    )
    .fetch_optional(db)
    .await
}

pub async fn count(db: impl PgExecutor<'_>, user_id: Uuid) -> sqlx::Result<i64> {
    sqlx::query_scalar!(r#"select count(*) as "n!" from notes where user_id = $1"#, user_id)
        .fetch_one(db)
        .await
}

/// Returns None when this user already has a note with that id.
pub async fn insert(
    db: impl PgExecutor<'_>,
    id: Uuid,
    user_id: Uuid,
    meta: &[u8],
    secret: &[u8],
) -> sqlx::Result<Option<NoteRow>> {
    sqlx::query_as!(
        NoteRow,
        "insert into notes (id, user_id, meta_ct, secret_ct) values ($1, $2, $3, $4)
         on conflict (user_id, id) do nothing
         returning id, meta_ct, secret_ct, version, created_at, updated_at",
        id,
        user_id,
        meta,
        secret
    )
    .fetch_optional(db)
    .await
}

/// Replaces both blobs only if the stored version still equals `expected`. None means the
/// note is missing, foreign, or was changed since the client read it.
pub async fn update(
    db: impl PgExecutor<'_>,
    id: Uuid,
    user_id: Uuid,
    meta: &[u8],
    secret: &[u8],
    expected: i32,
) -> sqlx::Result<Option<NoteRow>> {
    sqlx::query_as!(
        NoteRow,
        "update notes set meta_ct = $3, secret_ct = $4, version = version + 1, updated_at = now()
         where id = $1 and user_id = $2 and version = $5
         returning id, meta_ct, secret_ct, version, created_at, updated_at",
        id,
        user_id,
        meta,
        secret,
        expected
    )
    .fetch_optional(db)
    .await
}

pub async fn delete(db: impl PgExecutor<'_>, id: Uuid, user_id: Uuid) -> sqlx::Result<bool> {
    Ok(
        sqlx::query!("delete from notes where id = $1 and user_id = $2", id, user_id)
            .execute(db)
            .await?
            .rows_affected()
            == 1,
    )
}
