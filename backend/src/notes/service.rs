//! Note rules. Envelope validation, per user cap, ownership and optimistic concurrency.

use uuid::Uuid;

use super::{
    dto::{CreateNoteRequest, NoteDto, NoteSummaryDto, UpdateNoteRequest},
    repository::{self, NoteRow},
};
use crate::{credentials::repository::lock_user_quota, error::AppError, http::wire, state::AppState};

/// Room for a 30 000 byte body as JSON plus the AEAD envelope, and a database check.
pub const SECRET_MAX_LEN: usize = 32 * 1024;

fn to_dto(r: NoteRow) -> NoteDto {
    NoteDto {
        id: r.id,
        meta: wire::b64(&r.meta_ct),
        secret: wire::b64(&r.secret_ct),
        version: r.version,
        created_at: r.created_at,
        updated_at: r.updated_at,
    }
}

fn decode(meta: &str, secret: &str) -> Result<(Vec<u8>, Vec<u8>), AppError> {
    Ok((
        wire::decode_blob(meta, "invalid-meta")?,
        wire::decode_blob_max(secret, SECRET_MAX_LEN, "invalid-secret")?,
    ))
}

pub async fn list(state: &AppState, user_id: Uuid) -> Result<Vec<NoteSummaryDto>, AppError> {
    Ok(repository::list(&state.db, user_id)
        .await?
        .into_iter()
        .map(|r| NoteSummaryDto {
            id: r.id,
            meta: wire::b64(&r.meta_ct),
            version: r.version,
            created_at: r.created_at,
            updated_at: r.updated_at,
        })
        .collect())
}

pub async fn get(state: &AppState, user_id: Uuid, id: Uuid) -> Result<NoteDto, AppError> {
    repository::get(&state.db, id, user_id)
        .await?
        .map(to_dto)
        .ok_or(AppError::NotFound)
}

pub async fn create(state: &AppState, user_id: Uuid, req: &CreateNoteRequest) -> Result<NoteDto, AppError> {
    let (meta, secret) = decode(&req.meta, &req.secret)?;
    let mut tx = state.db.begin().await?;
    lock_user_quota(&mut *tx, user_id).await?;
    if repository::count(&mut *tx, user_id).await? >= state.config.documents.max_notes {
        return Err(AppError::PayloadTooLarge("note-limit"));
    }
    let row = repository::insert(&mut *tx, req.id, user_id, &meta, &secret)
        .await?
        .ok_or(AppError::Conflict("note-exists"))?;
    tx.commit().await?;
    Ok(to_dto(row))
}

/// A refused update is told apart afterwards, so a missing note answers 404 and a stale
/// version answers 409, without a window where both checks could disagree with the write.
pub async fn update(state: &AppState, user_id: Uuid, id: Uuid, req: &UpdateNoteRequest) -> Result<NoteDto, AppError> {
    let (meta, secret) = decode(&req.meta, &req.secret)?;
    if let Some(row) = repository::update(&state.db, id, user_id, &meta, &secret, req.version).await? {
        return Ok(to_dto(row));
    }
    match repository::get(&state.db, id, user_id).await? {
        Some(_) => Err(AppError::Conflict("note-version-mismatch")),
        None => Err(AppError::NotFound),
    }
}

pub async fn delete(state: &AppState, user_id: Uuid, id: Uuid) -> Result<(), AppError> {
    if repository::delete(&state.db, id, user_id).await? {
        Ok(())
    } else {
        Err(AppError::NotFound)
    }
}
