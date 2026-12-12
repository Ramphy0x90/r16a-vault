//! HTTP handlers for `/api/v1/files`, a credential's attachments and storage usage.

use axum::{
    Json,
    body::Body,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use uuid::Uuid;

use super::{
    dto::{AttachFileRequest, CreateFileRequest, FileDto, StorageUsageDto},
    service,
};
use crate::{error::AppError, http::json::ApiJson, sessions::FullSession, state::AppState};

/// A malformed id cannot exist, so it is reported as not found rather than leaking parser detail.
fn parse_id(id: &str) -> Result<Uuid, AppError> {
    Uuid::parse_str(id).map_err(|_| AppError::NotFound)
}

#[utoipa::path(get, path = "/api/v1/files", tag = "files",
    responses((status = 200, body = [FileDto]), (status = 401), (status = 403)))]
pub async fn list(State(state): State<AppState>, FullSession(s): FullSession) -> Result<Json<Vec<FileDto>>, AppError> {
    Ok(Json(service::list(&state, s.user_id).await?))
}

#[utoipa::path(post, path = "/api/v1/files", tag = "files", request_body = CreateFileRequest,
    responses((status = 201, body = FileDto), (status = 400), (status = 404), (status = 409), (status = 413),
        (status = 429), (status = 503)))]
pub async fn create(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    ApiJson(req): ApiJson<CreateFileRequest>,
) -> Result<(StatusCode, Json<FileDto>), AppError> {
    Ok((
        StatusCode::CREATED,
        Json(service::create(&state, s.user_id, &req).await?),
    ))
}

#[utoipa::path(get, path = "/api/v1/files/{id}", tag = "files",
    params(("id" = Uuid, Path)), responses((status = 200, body = FileDto), (status = 404)))]
pub async fn get(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
) -> Result<Json<FileDto>, AppError> {
    Ok(Json(service::get(&state, s.user_id, parse_id(&id)?).await?))
}

/// The raw ciphertext, streamed. `Content-Length` must equal the size declared at creation.
#[utoipa::path(put, path = "/api/v1/files/{id}/content", tag = "files",
    params(("id" = Uuid, Path)), request_body(content = Vec<u8>, content_type = "application/octet-stream"),
    responses((status = 204), (status = 400), (status = 404), (status = 409), (status = 411), (status = 413),
        (status = 429), (status = 503)))]
pub async fn upload(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<StatusCode, AppError> {
    let id = parse_id(&id)?;
    let declared = match headers.get(header::CONTENT_LENGTH) {
        None => None,
        Some(v) => Some(
            v.to_str()
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or(AppError::BadRequest("upload-size-mismatch"))?,
        ),
    };
    service::upload(&state, s.user_id, id, declared, body).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post, path = "/api/v1/files/{id}/complete", tag = "files",
    params(("id" = Uuid, Path)), responses((status = 200, body = FileDto), (status = 404), (status = 409)))]
pub async fn complete(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
) -> Result<Json<FileDto>, AppError> {
    Ok(Json(service::complete(&state, s.user_id, parse_id(&id)?).await?))
}

/// The ciphertext as stored. Always an attachment, never something a browser should render.
#[utoipa::path(get, path = "/api/v1/files/{id}/content", tag = "files",
    params(("id" = Uuid, Path)),
    responses((status = 200, content_type = "application/octet-stream", body = Vec<u8>), (status = 404), (status = 503)))]
pub async fn download(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    let (length, body) = service::download(&state, s.user_id, parse_id(&id)?).await?;
    let mut res = Body::new(body).into_response();
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment"));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    Ok(res)
}

/// Attaches a file to a credential or makes it standalone. The sealed blobs are not touched.
#[utoipa::path(put, path = "/api/v1/files/{id}/credential", tag = "files", request_body = AttachFileRequest,
    params(("id" = Uuid, Path)), responses((status = 200, body = FileDto), (status = 400), (status = 404)))]
pub async fn attach(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<AttachFileRequest>,
) -> Result<Json<FileDto>, AppError> {
    Ok(Json(service::attach(&state, s.user_id, parse_id(&id)?, &req).await?))
}

/// Works in any state, which is how a client cancels an upload.
#[utoipa::path(delete, path = "/api/v1/files/{id}", tag = "files",
    params(("id" = Uuid, Path)), responses((status = 204), (status = 404)))]
pub async fn delete(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    service::delete(&state, s.user_id, parse_id(&id)?).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/credentials/{id}/files", tag = "files",
    params(("id" = Uuid, Path)), responses((status = 200, body = [FileDto]), (status = 404)))]
pub async fn list_for_credential(
    State(state): State<AppState>,
    FullSession(s): FullSession,
    Path(id): Path<String>,
) -> Result<Json<Vec<FileDto>>, AppError> {
    Ok(Json(
        service::list_for_credential(&state, s.user_id, parse_id(&id)?).await?,
    ))
}

#[utoipa::path(get, path = "/api/v1/me/storage", tag = "files",
    responses((status = 200, body = StorageUsageDto), (status = 401)))]
pub async fn usage(
    State(state): State<AppState>,
    FullSession(s): FullSession,
) -> Result<Json<StorageUsageDto>, AppError> {
    Ok(Json(service::usage(&state, s.user_id).await?))
}
