//! HTTP handlers for `/api/v1/folders`.

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use uuid::Uuid;

use super::{
    dto::{CreateFolderRequest, FolderDto, RenameFolderRequest},
    service,
};
use crate::{error::AppError, http::json::ApiJson, sessions::FullSession, state::AppState};

/// A malformed id cannot exist, so it is reported as not found rather than leaking parser detail.
fn parse_id(id: &str) -> Result<Uuid, AppError> {
    Uuid::parse_str(id).map_err(|_| AppError::NotFound)
}

#[utoipa::path(get, path = "/api/v1/folders", tag = "folders",
    responses((status = 200, body = [FolderDto]), (status = 401), (status = 403)))]
pub async fn list(
    State(state): State<AppState>,
    FullSession(s): FullSession,
) -> Result<Json<Vec<FolderDto>>, AppError> {
    Ok(Json(service::list(&state, s.user_id).await?))
}

#[utoipa::path(post, path = "/api/v1/folders", tag = "folders", request_body = CreateFolderRequest,
    responses((status = 201, body = FolderDto), (status = 400), (status = 409), (status = 413)))]
pub async fn create(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    ApiJson(req): ApiJson<CreateFolderRequest>,
) -> Result<(StatusCode, Json<FolderDto>), AppError> {
    Ok((
        StatusCode::CREATED,
        Json(service::create(&state, s.user_id, &req).await?),
    ))
}

#[utoipa::path(put, path = "/api/v1/folders/{id}", tag = "folders", request_body = RenameFolderRequest,
    params(("id" = Uuid, Path)), responses((status = 200, body = FolderDto), (status = 400), (status = 404), (status = 413)))]
pub async fn rename(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<RenameFolderRequest>,
) -> Result<Json<FolderDto>, AppError> {
    let id = parse_id(&id)?;
    Ok(Json(service::rename(&state, s.user_id, id, &req).await?))
}

/// Credentials in the folder are kept and move back to no folder.
#[utoipa::path(delete, path = "/api/v1/folders/{id}", tag = "folders",
    params(("id" = Uuid, Path)), responses((status = 204), (status = 404)))]
pub async fn delete(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    let id = parse_id(&id)?;
    service::delete(&state, s.user_id, id).await?;
    Ok(StatusCode::NO_CONTENT)
}
