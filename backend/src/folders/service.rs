//! Folder rules. Envelope validation, per user quota and ownership.

use uuid::Uuid;

use super::{
    dto::{CreateFolderRequest, FolderDto, RenameFolderRequest},
    repository::{self, FolderRow},
};
use crate::{credentials, error::AppError, http::wire, state::AppState};

/// Far above any real use, it only bounds storage a single account can consume.
pub const MAX_PER_USER: i64 = 500;
/// Matches the column check. A name is short, so the full credential blob limit is not needed.
pub const NAME_MAX_LEN: usize = 2048;

fn to_dto(r: FolderRow) -> FolderDto {
    FolderDto {
        id: r.id,
        name: wire::b64(&r.name_ct),
        created_at: r.created_at,
        updated_at: r.updated_at,
    }
}

fn decode_name(s: &str) -> Result<Vec<u8>, AppError> {
    let name = wire::decode_blob(s, "invalid-name")?;
    if name.len() > NAME_MAX_LEN {
        return Err(AppError::PayloadTooLarge("blob-too-large"));
    }
    Ok(name)
}

pub async fn list(state: &AppState, user_id: Uuid) -> Result<Vec<FolderDto>, AppError> {
    Ok(repository::list(&state.db, user_id)
        .await?
        .into_iter()
        .map(to_dto)
        .collect())
}

pub async fn create(state: &AppState, user_id: Uuid, req: &CreateFolderRequest) -> Result<FolderDto, AppError> {
    let name = decode_name(&req.name)?;
    let mut tx = state.db.begin().await?;
    // Shares the credential quota lock, which serialises every quota check for this user.
    credentials::repository::lock_user_quota(&mut *tx, user_id).await?;
    if repository::count(&mut *tx, user_id).await? >= MAX_PER_USER {
        return Err(AppError::PayloadTooLarge("folder-limit"));
    }
    let row = repository::insert(&mut *tx, req.id, user_id, &name)
        .await?
        .ok_or(AppError::Conflict("folder-exists"))?;
    tx.commit().await?;
    Ok(to_dto(row))
}

/// Renaming a folder that belongs to someone else looks exactly like renaming a missing one.
pub async fn rename(
    state: &AppState,
    user_id: Uuid,
    id: Uuid,
    req: &RenameFolderRequest,
) -> Result<FolderDto, AppError> {
    let name = decode_name(&req.name)?;
    repository::rename(&state.db, id, user_id, &name)
        .await?
        .map(to_dto)
        .ok_or(AppError::NotFound)
}

/// Keeps the folder's credentials and moves them to no folder, all in one transaction.
pub async fn delete(state: &AppState, user_id: Uuid, id: Uuid) -> Result<(), AppError> {
    let mut tx = state.db.begin().await?;
    if !repository::lock(&mut *tx, id, user_id).await? {
        return Err(AppError::NotFound);
    }
    repository::clear_credentials(&mut *tx, id, user_id).await?;
    repository::delete(&mut *tx, id, user_id).await?;
    tx.commit().await?;
    Ok(())
}
