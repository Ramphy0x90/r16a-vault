//! SQL for files and the object deletion queue. File statements are scoped by `user_id`.
//! Rows leave `files` only through deletes, which the database trigger turns into queue rows.

use sqlx::PgExecutor;
use time::OffsetDateTime;
use uuid::Uuid;

pub struct FileRow {
    pub id: Uuid,
    pub credential_id: Option<Uuid>,
    pub meta_ct: Vec<u8>,
    pub wrapped_key: Vec<u8>,
    pub object_key: String,
    pub size_bytes: i64,
    pub state: String,
    pub created_at: OffsetDateTime,
    pub completed_at: Option<OffsetDateTime>,
}

pub async fn list_complete(db: impl PgExecutor<'_>, user_id: Uuid) -> sqlx::Result<Vec<FileRow>> {
    sqlx::query_as!(
        FileRow,
        "select id, credential_id, meta_ct, wrapped_key, object_key, size_bytes, state, created_at, completed_at
         from files where user_id = $1 and state = 'complete' order by created_at, id",
        user_id
    )
    .fetch_all(db)
    .await
}

pub async fn list_for_credential(
    db: impl PgExecutor<'_>,
    user_id: Uuid,
    credential_id: Uuid,
) -> sqlx::Result<Vec<FileRow>> {
    sqlx::query_as!(
        FileRow,
        "select id, credential_id, meta_ct, wrapped_key, object_key, size_bytes, state, created_at, completed_at
         from files where user_id = $1 and credential_id = $2 and state = 'complete' order by created_at, id",
        user_id,
        credential_id
    )
    .fetch_all(db)
    .await
}

pub async fn credential_exists(db: impl PgExecutor<'_>, user_id: Uuid, credential_id: Uuid) -> sqlx::Result<bool> {
    Ok(sqlx::query_scalar!(
        "select 1 as one from credentials where user_id = $1 and id = $2",
        user_id,
        credential_id
    )
    .fetch_optional(db)
    .await?
    .is_some())
}

pub async fn get(db: impl PgExecutor<'_>, id: Uuid, user_id: Uuid) -> sqlx::Result<Option<FileRow>> {
    sqlx::query_as!(
        FileRow,
        "select id, credential_id, meta_ct, wrapped_key, object_key, size_bytes, state, created_at, completed_at
         from files where id = $1 and user_id = $2",
        id,
        user_id
    )
    .fetch_optional(db)
    .await
}

/// Counts every file of the user, the bytes they hold or reserve, and how many are unfinished.
pub struct FileTotals {
    pub files: i64,
    pub bytes: i64,
    pub unfinished: i64,
}

pub async fn totals(db: impl PgExecutor<'_>, user_id: Uuid) -> sqlx::Result<FileTotals> {
    sqlx::query_as!(
        FileTotals,
        r#"select count(*) as "files!", coalesce(sum(size_bytes), 0)::bigint as "bytes!",
                  count(*) filter (where state <> 'complete') as "unfinished!"
           from files where user_id = $1"#,
        user_id
    )
    .fetch_one(db)
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn insert(
    db: impl PgExecutor<'_>,
    id: Uuid,
    user_id: Uuid,
    credential_id: Option<Uuid>,
    meta: &[u8],
    wrapped_key: &[u8],
    object_key: &str,
    size: i64,
) -> sqlx::Result<Option<FileRow>> {
    sqlx::query_as!(
        FileRow,
        "insert into files (id, user_id, credential_id, meta_ct, wrapped_key, object_key, size_bytes, state)
         values ($1, $2, $3, $4, $5, $6, $7, 'pending')
         on conflict (user_id, id) do nothing
         returning id, credential_id, meta_ct, wrapped_key, object_key, size_bytes, state, created_at, completed_at",
        id,
        user_id,
        credential_id,
        meta,
        wrapped_key,
        object_key,
        size
    )
    .fetch_optional(db)
    .await
}

/// Moves a row from one state to another. Returns the row when it was in `from`, so two
/// requests can never both win the same transition.
pub async fn transition(
    db: impl PgExecutor<'_>,
    id: Uuid,
    user_id: Uuid,
    from: &str,
    to: &str,
) -> sqlx::Result<Option<FileRow>> {
    sqlx::query_as!(
        FileRow,
        "update files set state = $4, updated_at = now(),
                completed_at = case when $4 = 'complete' then now() else completed_at end
         where id = $1 and user_id = $2 and state = $3
         returning id, credential_id, meta_ct, wrapped_key, object_key, size_bytes, state, created_at, completed_at",
        id,
        user_id,
        from,
        to
    )
    .fetch_optional(db)
    .await
}

pub async fn set_credential(
    db: impl PgExecutor<'_>,
    id: Uuid,
    user_id: Uuid,
    credential_id: Option<Uuid>,
) -> sqlx::Result<Option<FileRow>> {
    sqlx::query_as!(
        FileRow,
        "update files set credential_id = $3, updated_at = now() where id = $1 and user_id = $2
         returning id, credential_id, meta_ct, wrapped_key, object_key, size_bytes, state, created_at, completed_at",
        id,
        user_id,
        credential_id
    )
    .fetch_optional(db)
    .await
}

/// Deletes the row and returns its object key. The trigger has queued the key by the time
/// this returns, inside the same statement.
pub async fn delete(db: impl PgExecutor<'_>, id: Uuid, user_id: Uuid) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar!(
        "delete from files where id = $1 and user_id = $2 returning object_key",
        id,
        user_id
    )
    .fetch_optional(db)
    .await
}

/// Removes rows that never completed within `ttl`. Their reservations end with them and the
/// trigger queues their objects.
pub async fn delete_unfinished_older_than(db: impl PgExecutor<'_>, ttl_secs: f64) -> sqlx::Result<u64> {
    Ok(sqlx::query!(
        "delete from files where state <> 'complete' and updated_at < now() - make_interval(secs => $1)",
        ttl_secs
    )
    .execute(db)
    .await?
    .rows_affected())
}

pub async fn count_notes(db: impl PgExecutor<'_>, user_id: Uuid) -> sqlx::Result<i64> {
    sqlx::query_scalar!(r#"select count(*) as "n!" from notes where user_id = $1"#, user_id)
        .fetch_one(db)
        .await
}

pub struct DueDeletion {
    pub object_key: String,
    pub attempts: i32,
}

/// Leases up to `limit` due queue rows by pushing their next attempt into the future, so
/// other replicas skip them while this one works without holding a transaction open.
pub async fn lease_due_deletions(db: impl PgExecutor<'_>, limit: i64) -> sqlx::Result<Vec<DueDeletion>> {
    sqlx::query_as!(
        DueDeletion,
        "update object_deletions set attempts = attempts + 1, next_attempt_at = now() + interval '5 minutes'
         where object_key in (
           select object_key from object_deletions where next_attempt_at <= now()
           order by next_attempt_at limit $1 for update skip locked)
         returning object_key, attempts",
        limit
    )
    .fetch_all(db)
    .await
}

pub async fn finish_deletion(db: impl PgExecutor<'_>, object_key: &str) -> sqlx::Result<()> {
    sqlx::query!("delete from object_deletions where object_key = $1", object_key)
        .execute(db)
        .await?;
    Ok(())
}

/// Schedules the next attempt. The row stays until the object is really gone.
pub async fn retry_deletion_in(db: impl PgExecutor<'_>, object_key: &str, delay_secs: f64) -> sqlx::Result<()> {
    sqlx::query!(
        "update object_deletions set next_attempt_at = now() + make_interval(secs => $2) where object_key = $1",
        object_key,
        delay_secs
    )
    .execute(db)
    .await?;
    Ok(())
}

pub async fn enqueue_deletion(db: impl PgExecutor<'_>, object_key: &str) -> sqlx::Result<()> {
    sqlx::query!(
        "insert into object_deletions (object_key) values ($1) on conflict do nothing",
        object_key
    )
    .execute(db)
    .await?;
    Ok(())
}

/// Of the given keys, those no files row and no queue row knows about.
pub async fn unknown_keys(db: impl PgExecutor<'_>, keys: &[String]) -> sqlx::Result<Vec<String>> {
    sqlx::query_scalar!(
        r#"select k as "k!" from unnest($1::text[]) as k
           where not exists (select 1 from files where object_key = k)
             and not exists (select 1 from object_deletions where object_key = k)"#,
        keys
    )
    .fetch_all(db)
    .await
}

pub async fn queued_deletions(db: impl PgExecutor<'_>) -> sqlx::Result<i64> {
    sqlx::query_scalar!(r#"select count(*) as "n!" from object_deletions"#)
        .fetch_one(db)
        .await
}
