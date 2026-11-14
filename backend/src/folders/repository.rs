//! SQL for the folders table. Every statement is scoped by `user_id`.

use sqlx::PgExecutor;
use time::OffsetDateTime;
use uuid::Uuid;

pub struct FolderRow {
    pub id: Uuid,
    pub name_ct: Vec<u8>,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

pub async fn list(db: impl PgExecutor<'_>, user_id: Uuid) -> sqlx::Result<Vec<FolderRow>> {
    sqlx::query_as!(
        FolderRow,
        "select id, name_ct, created_at, updated_at from folders
         where user_id = $1 order by created_at, id",
        user_id
    )
    .fetch_all(db)
    .await
}

pub async fn count(db: impl PgExecutor<'_>, user_id: Uuid) -> sqlx::Result<i64> {
    sqlx::query_scalar!(r#"select count(*) as "n!" from folders where user_id = $1"#, user_id)
        .fetch_one(db)
        .await
}

/// Returns None when this user already has a folder with that id.
pub async fn insert(db: impl PgExecutor<'_>, id: Uuid, user_id: Uuid, name: &[u8]) -> sqlx::Result<Option<FolderRow>> {
    sqlx::query_as!(
        FolderRow,
        "insert into folders (id, user_id, name_ct) values ($1, $2, $3)
         on conflict (user_id, id) do nothing
         returning id, name_ct, created_at, updated_at",
        id,
        user_id,
        name
    )
    .fetch_optional(db)
    .await
}

pub async fn rename(db: impl PgExecutor<'_>, id: Uuid, user_id: Uuid, name: &[u8]) -> sqlx::Result<Option<FolderRow>> {
    sqlx::query_as!(
        FolderRow,
        "update folders set name_ct = $3, updated_at = now() where id = $1 and user_id = $2
         returning id, name_ct, created_at, updated_at",
        id,
        user_id,
        name
    )
    .fetch_optional(db)
    .await
}

/// Locks the folder until the transaction ends. Returns false when this user has no such folder.
/// A concurrent move into the folder waits on this lock in its foreign key check, then fails
/// once the folder is gone, so no credential can slip in between clearing and deleting.
pub async fn lock(db: impl PgExecutor<'_>, id: Uuid, user_id: Uuid) -> sqlx::Result<bool> {
    Ok(sqlx::query_scalar!(
        "select 1 as one from folders where id = $1 and user_id = $2 for update",
        id,
        user_id
    )
    .fetch_optional(db)
    .await?
    .is_some())
}

/// Moves every credential in the folder back to no folder.
pub async fn clear_credentials(db: impl PgExecutor<'_>, id: Uuid, user_id: Uuid) -> sqlx::Result<()> {
    sqlx::query!(
        "update credentials set folder_id = null, updated_at = now() where user_id = $1 and folder_id = $2",
        user_id,
        id
    )
    .execute(db)
    .await?;
    Ok(())
}

pub async fn delete(db: impl PgExecutor<'_>, id: Uuid, user_id: Uuid) -> sqlx::Result<bool> {
    Ok(
        sqlx::query!("delete from folders where id = $1 and user_id = $2", id, user_id)
            .execute(db)
            .await?
            .rows_affected()
            == 1,
    )
}
