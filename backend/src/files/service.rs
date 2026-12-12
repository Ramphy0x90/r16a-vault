//! File rules. Size and quota are enforced on ciphertext bytes actually received, the
//! reservation is taken under the per user lock, and every transition is a single guarded
//! update so parallel requests cannot both win it (DOCUMENTS_SPEC 5.2 to 5.5).

use std::time::Duration;

use axum::body::Body;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bytes::Bytes;
use futures_util::StreamExt;
use uuid::Uuid;

use super::{
    dto::{AttachFileRequest, CreateFileRequest, FileDto, StorageUsageDto},
    repository::{self, FileRow},
};
use crate::{
    credentials::repository::lock_user_quota,
    crypto,
    error::AppError,
    http::wire,
    state::AppState,
    storage::{BoxError, ChannelBody, ObjectStore},
};

/// Version byte, then the 24 byte secretstream header.
pub const CONTENT_PREFIX: u64 = 25;
pub const CHUNK_PLAIN: u64 = 65_536;
/// A plaintext chunk plus the secretstream tag byte and MAC.
pub const CHUNK_CT: u64 = CHUNK_PLAIN + 17;
const CONTENT_VERSION: u8 = 0x01;
/// How long an upload waits for a slot before it is refused as busy.
const UPLOAD_QUEUE_WAIT: Duration = Duration::from_secs(2);

/// Every chunk is full because the last one is padded, so the length is fixed by the count.
pub fn ciphertext_len(plain: u64) -> u64 {
    CONTENT_PREFIX + CHUNK_CT * (plain / CHUNK_PLAIN + 1)
}

/// True when `size` has the shape of the content format and fits the configured limit.
pub fn size_allowed(size: u64, max_plain: u64) -> bool {
    size > CONTENT_PREFIX && (size - CONTENT_PREFIX).is_multiple_of(CHUNK_CT) && size <= ciphertext_len(max_plain)
}

fn to_dto(r: FileRow) -> FileDto {
    FileDto {
        id: r.id,
        meta: wire::b64(&r.meta_ct),
        wrapped_key: wire::b64(&r.wrapped_key),
        size: r.size_bytes,
        credential_id: r.credential_id,
        state: r.state,
        created_at: r.created_at,
        completed_at: r.completed_at,
    }
}

fn store(state: &AppState) -> Result<&ObjectStore, AppError> {
    state.store.as_ref().ok_or(AppError::Unavailable("files-disabled"))
}

/// The composite foreign key includes `user_id`, so a violation means the credential is
/// missing or belongs to someone else, which is reported like any other missing id.
fn unknown_credential(e: sqlx::Error) -> AppError {
    match e.as_database_error() {
        Some(d) if d.is_foreign_key_violation() => AppError::NotFound,
        _ => e.into(),
    }
}

pub async fn list(state: &AppState, user_id: Uuid) -> Result<Vec<FileDto>, AppError> {
    Ok(repository::list_complete(&state.db, user_id)
        .await?
        .into_iter()
        .map(to_dto)
        .collect())
}

pub async fn list_for_credential(
    state: &AppState,
    user_id: Uuid,
    credential_id: Uuid,
) -> Result<Vec<FileDto>, AppError> {
    if !repository::credential_exists(&state.db, user_id, credential_id).await? {
        return Err(AppError::NotFound);
    }
    Ok(repository::list_for_credential(&state.db, user_id, credential_id)
        .await?
        .into_iter()
        .map(to_dto)
        .collect())
}

/// Only complete files exist as far as reads are concerned.
pub async fn get(state: &AppState, user_id: Uuid, id: Uuid) -> Result<FileDto, AppError> {
    repository::get(&state.db, id, user_id)
        .await?
        .filter(|r| r.state == "complete")
        .map(to_dto)
        .ok_or(AppError::NotFound)
}

pub async fn create(state: &AppState, user_id: Uuid, req: &CreateFileRequest) -> Result<FileDto, AppError> {
    let prefix = store(state)?.prefix().to_owned();
    state.upload_limiter.check(user_id)?;
    let limits = state.config.documents;
    if !size_allowed(req.size, limits.max_file_bytes) {
        return Err(if req.size > ciphertext_len(limits.max_file_bytes) {
            AppError::PayloadTooLarge("file-too-large")
        } else {
            AppError::BadRequest("invalid-size")
        });
    }
    let size = i64::try_from(req.size).map_err(|_| AppError::PayloadTooLarge("file-too-large"))?;
    let meta = wire::decode_blob(&req.meta, "invalid-meta")?;
    let wrapped_key = wire::decode_wrapped_file_key(&req.wrapped_key)?;
    let object_key = format!("{prefix}{}", URL_SAFE_NO_PAD.encode(crypto::random_bytes::<32>()?));

    let mut tx = state.db.begin().await?;
    lock_user_quota(&mut *tx, user_id).await?;
    let totals = repository::totals(&mut *tx, user_id).await?;
    if totals.files >= limits.max_files {
        return Err(AppError::PayloadTooLarge("file-limit"));
    }
    if totals.unfinished >= limits.max_pending_uploads {
        return Err(AppError::TooManyInProgress("too-many-pending-uploads"));
    }
    let quota = i64::try_from(limits.quota_bytes).unwrap_or(i64::MAX);
    if totals.bytes.saturating_add(size) > quota {
        return Err(AppError::PayloadTooLarge("storage-quota-exceeded"));
    }
    let row = repository::insert(
        &mut *tx,
        req.id,
        user_id,
        req.credential_id,
        &meta,
        &wrapped_key,
        &object_key,
        size,
    )
    .await
    .map_err(unknown_credential)?
    .ok_or(AppError::Conflict("file-exists"))?;
    tx.commit().await?;
    Ok(to_dto(row))
}

/// Streams the request body into object storage. `declared` is the Content-Length header.
pub async fn upload(
    state: &AppState,
    user_id: Uuid,
    id: Uuid,
    declared: Option<u64>,
    body: Body,
) -> Result<(), AppError> {
    let store = store(state)?;
    state.upload_limiter.check(user_id)?;
    let declared = declared.ok_or(AppError::LengthRequired)?;
    let Some(row) = repository::transition(&state.db, id, user_id, "pending", "uploading").await? else {
        return Err(match repository::get(&state.db, id, user_id).await? {
            Some(_) => AppError::Conflict("upload-not-allowed"),
            None => AppError::NotFound,
        });
    };
    let size = u64::try_from(row.size_bytes).map_err(AppError::internal)?;
    let result = if declared == size {
        stream_to_store(state, store, &row.object_key, size, body).await
    } else {
        Err(AppError::BadRequest("upload-size-mismatch"))
    };
    match result {
        Ok(()) => {
            if repository::transition(&state.db, id, user_id, "uploading", "uploaded")
                .await?
                .is_none()
            {
                // The row was deleted while the bytes were streaming, so nothing points at
                // the object any more. The orphan sweep is the backstop if this fails.
                let _ = store.delete(&row.object_key).await;
                return Err(AppError::NotFound);
            }
            Ok(())
        }
        Err(e) => {
            let _ = store.delete(&row.object_key).await;
            repository::transition(&state.db, id, user_id, "uploading", "pending").await?;
            Err(e)
        }
    }
}

/// Runs the S3 request and the body pump side by side. The pump counts bytes, checks the
/// version byte, and ends the channel with an error on any mismatch, which aborts the S3
/// request so no partial object is stored.
async fn stream_to_store(
    state: &AppState,
    store: &ObjectStore,
    key: &str,
    size: u64,
    body: Body,
) -> Result<(), AppError> {
    let _permit = tokio::time::timeout(UPLOAD_QUEUE_WAIT, state.upload_permits.clone().acquire_owned())
        .await
        .map_err(|_| AppError::TooManyRequests {
            retry_after: UPLOAD_QUEUE_WAIT,
        })?
        .map_err(AppError::internal)?;
    let (tx, channel) = ChannelBody::new(size);
    let pump = async move {
        let mut stream = body.into_data_stream();
        let mut received: u64 = 0;
        let fail = |e: AppError| -> Result<(), AppError> { Err(e) };
        while let Some(frame) = stream.next().await {
            let Ok(bytes) = frame else {
                let _ = tx.send(Err(abort("client body ended with an error"))).await;
                return fail(AppError::BadRequest("upload-interrupted"));
            };
            if received == 0 && bytes.first().is_some_and(|b| *b != CONTENT_VERSION) {
                let _ = tx.send(Err(abort("unknown content version"))).await;
                return fail(AppError::BadRequest("invalid-file-content"));
            }
            received += bytes.len() as u64;
            if received > size {
                let _ = tx.send(Err(abort("body longer than declared"))).await;
                return fail(AppError::BadRequest("upload-size-mismatch"));
            }
            if tx.send(Ok::<Bytes, BoxError>(bytes)).await.is_err() {
                // The store request already failed. Its error is the one reported.
                return Ok(());
            }
        }
        if received != size {
            let _ = tx.send(Err(abort("body shorter than declared"))).await;
            return fail(AppError::BadRequest("upload-size-mismatch"));
        }
        Ok(())
    };
    let (pumped, stored) = tokio::join!(pump, store.put_stream(key, size, channel));
    pumped?;
    stored
}

fn abort(reason: &'static str) -> BoxError {
    Box::new(std::io::Error::other(reason))
}

/// Confirms the stored object has exactly the reserved length before the file becomes
/// visible. A mismatch discards the object and returns the row to pending.
pub async fn complete(state: &AppState, user_id: Uuid, id: Uuid) -> Result<FileDto, AppError> {
    let store = store(state)?;
    let row = repository::get(&state.db, id, user_id)
        .await?
        .ok_or(AppError::NotFound)?;
    match row.state.as_str() {
        "complete" => return Ok(to_dto(row)),
        "uploaded" => {}
        _ => return Err(AppError::Conflict("upload-incomplete")),
    }
    let stored = store.head(&row.object_key).await?;
    if stored != u64::try_from(row.size_bytes).ok() {
        let _ = store.delete(&row.object_key).await;
        repository::transition(&state.db, id, user_id, "uploaded", "pending").await?;
        return Err(AppError::Conflict("upload-incomplete"));
    }
    repository::transition(&state.db, id, user_id, "uploaded", "complete")
        .await?
        .map(to_dto)
        .ok_or(AppError::Conflict("upload-incomplete"))
}

/// Opens a complete file's ciphertext for streaming to the client.
pub async fn download(
    state: &AppState,
    user_id: Uuid,
    id: Uuid,
) -> Result<(u64, aws_smithy_types::body::SdkBody), AppError> {
    let store = store(state)?;
    let row = repository::get(&state.db, id, user_id)
        .await?
        .filter(|r| r.state == "complete")
        .ok_or(AppError::NotFound)?;
    store.get_stream(&row.object_key).await
}

pub async fn attach(state: &AppState, user_id: Uuid, id: Uuid, req: &AttachFileRequest) -> Result<FileDto, AppError> {
    repository::set_credential(&state.db, id, user_id, req.credential_id)
        .await
        .map_err(unknown_credential)?
        .map(to_dto)
        .ok_or(AppError::NotFound)
}

/// The row goes first, and the trigger queues its object in the same statement, so the
/// object can never be forgotten. Removing it right away is an optimisation, the queue
/// retries on failure.
pub async fn delete(state: &AppState, user_id: Uuid, id: Uuid) -> Result<(), AppError> {
    let key = repository::delete(&state.db, id, user_id)
        .await?
        .ok_or(AppError::NotFound)?;
    if let Some(store) = &state.store
        && store.delete(&key).await.is_ok()
    {
        repository::finish_deletion(&state.db, &key).await?;
    }
    Ok(())
}

pub async fn usage(state: &AppState, user_id: Uuid) -> Result<StorageUsageDto, AppError> {
    let limits = state.config.documents;
    let totals = repository::totals(&state.db, user_id).await?;
    Ok(StorageUsageDto {
        files_enabled: state.store.is_some(),
        bytes_used: totals.bytes,
        bytes_quota: limits.quota_bytes,
        max_file_bytes: limits.max_file_bytes,
        file_count: totals.files,
        max_files: limits.max_files,
        note_count: repository::count_notes(&state.db, user_id).await?,
        max_notes: limits.max_notes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_length_shape() {
        assert_eq!(ciphertext_len(0), 65_578);
        assert_eq!(ciphertext_len(65_535), 65_578);
        assert_eq!(ciphertext_len(65_536), 25 + 2 * 65_553);
        let max = 25 * 1024 * 1024;
        assert!(size_allowed(ciphertext_len(max), max));
        assert!(!size_allowed(ciphertext_len(max) + CHUNK_CT, max));
        assert!(!size_allowed(ciphertext_len(10) + 1, max));
        assert!(!size_allowed(CONTENT_PREFIX, max));
        assert!(!size_allowed(0, max));
    }
}
