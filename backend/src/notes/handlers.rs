//! HTTP handlers for `/api/v1/notes`.

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use uuid::Uuid;

use super::{
    dto::{CreateNoteRequest, NoteDto, NoteSummaryDto, UpdateNoteRequest},
    service,
};
use crate::{error::AppError, http::json::ApiJson, sessions::FullSession, state::AppState};

/// A malformed id cannot exist, so it is reported as not found rather than leaking parser detail.
fn parse_id(id: &str) -> Result<Uuid, AppError> {
    Uuid::parse_str(id).map_err(|_| AppError::NotFound)
}

#[utoipa::path(get, path = "/api/v1/notes", tag = "notes",
    responses((status = 200, body = [NoteSummaryDto]), (status = 401), (status = 403)))]
pub async fn list(
    State(state): State<AppState>,
    FullSession(s): FullSession,
) -> Result<Json<Vec<NoteSummaryDto>>, AppError> {
    Ok(Json(service::list(&state, s.user_id).await?))
}

#[utoipa::path(post, path = "/api/v1/notes", tag = "notes", request_body = CreateNoteRequest,
    responses((status = 201, body = NoteDto), (status = 400), (status = 409), (status = 413)))]
pub async fn create(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    ApiJson(req): ApiJson<CreateNoteRequest>,
) -> Result<(StatusCode, Json<NoteDto>), AppError> {
    Ok((
        StatusCode::CREATED,
        Json(service::create(&state, s.user_id, &req).await?),
    ))
}

#[utoipa::path(get, path = "/api/v1/notes/{id}", tag = "notes",
    params(("id" = Uuid, Path)), responses((status = 200, body = NoteDto), (status = 404)))]
pub async fn get(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
) -> Result<Json<NoteDto>, AppError> {
    Ok(Json(service::get(&state, s.user_id, parse_id(&id)?).await?))
}

#[utoipa::path(put, path = "/api/v1/notes/{id}", tag = "notes", request_body = UpdateNoteRequest,
    params(("id" = Uuid, Path)), responses((status = 200, body = NoteDto), (status = 400), (status = 404), (status = 409)))]
pub async fn update(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<UpdateNoteRequest>,
) -> Result<Json<NoteDto>, AppError> {
    Ok(Json(service::update(&state, s.user_id, parse_id(&id)?, &req).await?))
}

#[utoipa::path(delete, path = "/api/v1/notes/{id}", tag = "notes",
    params(("id" = Uuid, Path)), responses((status = 204), (status = 404)))]
pub async fn delete(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    service::delete(&state, s.user_id, parse_id(&id)?).await?;
    Ok(StatusCode::NO_CONTENT)
}
