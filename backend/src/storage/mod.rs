//! S3 compatible object storage for file content (DOCUMENTS_SPEC 6).
//!
//! The rest of the backend talks to this wrapper only. Objects are ciphertext the server
//! cannot read, written once under a random key and never modified. Errors from the store are
//! turned into fixed messages, because S3 error bodies can echo keys and request details.

use std::{
    pin::Pin,
    task::{Context, Poll},
    time::Duration,
};

use aws_sdk_s3::{
    Client,
    config::{BehaviorVersion, Credentials, Region, RequestChecksumCalculation, ResponseChecksumValidation},
    primitives::ByteStream,
};
use aws_smithy_http_client::{
    Builder as HttpClientBuilder,
    tls::{self, rustls_provider::CryptoMode},
};
use aws_smithy_types::timeout::TimeoutConfig;
use bytes::Bytes;
use http_body::{Body, Frame, SizeHint};
use secrecy::ExposeSecret;
use time::OffsetDateTime;
use tokio::sync::mpsc;

use crate::{config::S3Config, error::AppError};

/// Prefix for every object this server writes. The orphan sweep only ever looks below it.
pub const OBJECT_PREFIX: &str = "f/";

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;

#[derive(Clone)]
pub struct ObjectStore {
    client: Client,
    bucket: String,
    prefix: String,
}

impl std::fmt::Debug for ObjectStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ObjectStore")
            .field("bucket", &self.bucket)
            .finish_non_exhaustive()
    }
}

/// An object listed by the orphan sweep.
pub struct ListedObject {
    pub key: String,
    pub last_modified: Option<OffsetDateTime>,
}

impl ObjectStore {
    pub fn new(cfg: &S3Config, read_timeout: Duration) -> Self {
        let http = HttpClientBuilder::new()
            .tls_provider(tls::Provider::Rustls(CryptoMode::Ring))
            .build_https();
        let credentials = Credentials::new(
            cfg.access_key_id.clone(),
            cfg.secret_access_key.expose_secret().to_owned(),
            None,
            None,
            "r16a-config",
        );
        let conf = aws_sdk_s3::Config::builder()
            .behavior_version(BehaviorVersion::latest())
            .http_client(http)
            .endpoint_url(cfg.endpoint.clone())
            .region(Region::new(cfg.region.clone()))
            .credentials_provider(credentials)
            // Garage serves buckets by path, and v1 does not accept the SDK's default
            // flexible checksums, so they are sent only where an operation requires them.
            .force_path_style(true)
            .request_checksum_calculation(RequestChecksumCalculation::WhenRequired)
            .response_checksum_validation(ResponseChecksumValidation::WhenRequired)
            .timeout_config(
                TimeoutConfig::builder()
                    .connect_timeout(Duration::from_secs(5))
                    .read_timeout(read_timeout)
                    .build(),
            )
            .build();
        Self {
            client: Client::from_conf(conf),
            bucket: cfg.bucket.clone(),
            prefix: OBJECT_PREFIX.to_owned(),
        }
    }

    /// A store that writes and sweeps below another prefix. Tests use it so parallel tests
    /// sharing one bucket never see each other's objects.
    #[must_use]
    pub fn with_prefix(mut self, prefix: impl Into<String>) -> Self {
        self.prefix = prefix.into();
        self
    }

    pub fn prefix(&self) -> &str {
        &self.prefix
    }

    /// The same client pointed at another bucket. Tests use a missing bucket to make every
    /// store call fail.
    #[must_use]
    pub fn with_bucket(mut self, bucket: impl Into<String>) -> Self {
        self.bucket = bucket.into();
        self
    }

    /// Whether the bucket answers, for `/readyz`.
    pub async fn ready(&self) -> bool {
        self.client.head_bucket().bucket(&self.bucket).send().await.is_ok()
    }

    /// Streams exactly `length` bytes into a new object. The body is a channel fed by the
    /// caller, so memory per upload stays at a few frames. The caller ends the channel with an
    /// error to abort, and S3 writes are atomic, so an aborted upload leaves no object.
    pub async fn put_stream(&self, key: &str, length: u64, body: ChannelBody) -> Result<(), AppError> {
        self.client
            .put_object()
            .bucket(&self.bucket)
            .key(key)
            .content_length(i64::try_from(length).map_err(AppError::internal)?)
            .content_type("application/octet-stream")
            .body(ByteStream::from_body_1_x(body))
            .customize()
            // The content is authenticated end to end by the clients, and a streamed body
            // cannot be hashed before it is sent.
            .disable_payload_signing()
            .send()
            .await
            .map(|_| ())
            .map_err(|e| store_error("put", &e))
    }

    /// Opens an object for streaming. Returns its length and an http body.
    pub async fn get_stream(&self, key: &str) -> Result<(u64, aws_smithy_types::body::SdkBody), AppError> {
        let out = self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await
            .map_err(|e| store_error("get", &e))?;
        let length = out
            .content_length()
            .and_then(|n| u64::try_from(n).ok())
            .ok_or_else(|| AppError::internal("object store get returned no length"))?;
        Ok((length, out.body.into_inner()))
    }

    /// The stored length of an object, or None when it does not exist.
    pub async fn head(&self, key: &str) -> Result<Option<u64>, AppError> {
        match self.client.head_object().bucket(&self.bucket).key(key).send().await {
            Ok(out) => Ok(out.content_length().and_then(|n| u64::try_from(n).ok())),
            Err(e) if e.as_service_error().is_some_and(|s| s.is_not_found()) => Ok(None),
            Err(e) => Err(store_error("head", &e)),
        }
    }

    /// Deleting a missing key succeeds in S3, which keeps the deletion queue idempotent.
    pub async fn delete(&self, key: &str) -> Result<(), AppError> {
        self.client
            .delete_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await
            .map(|_| ())
            .map_err(|e| store_error("delete", &e))
    }

    /// Lists every object under this store's prefix. Used by the orphan sweep only.
    pub async fn list(&self) -> Result<Vec<ListedObject>, AppError> {
        let mut pages = self
            .client
            .list_objects_v2()
            .bucket(&self.bucket)
            .prefix(&self.prefix)
            .into_paginator()
            .send();
        let mut out = Vec::new();
        while let Some(page) = pages.next().await {
            let page = page.map_err(|e| store_error("list", &e))?;
            for o in page.contents() {
                if let Some(key) = o.key() {
                    out.push(ListedObject {
                        key: key.to_owned(),
                        last_modified: o
                            .last_modified()
                            .and_then(|t| OffsetDateTime::from_unix_timestamp(t.secs()).ok()),
                    });
                }
            }
        }
        Ok(out)
    }
}

/// Only the operation and the SDK's error kind are kept. Service messages can contain the
/// bucket, key or request details, none of which belong in logs.
fn store_error<E, R>(op: &'static str, e: &aws_sdk_s3::error::SdkError<E, R>) -> AppError {
    use aws_sdk_s3::error::SdkError;
    let kind = match e {
        SdkError::ConstructionFailure(_) => "construction",
        SdkError::TimeoutError(_) => "timeout",
        SdkError::DispatchFailure(_) => "dispatch",
        SdkError::ResponseError(_) => "response",
        SdkError::ServiceError(_) => "service",
        _ => "other",
    };
    AppError::Internal(format!("object store {op} failed ({kind})"))
}

/// A request body fed through a bounded channel. axum's body is not `Sync`, which the S3
/// client requires, so the handler reads frames and forwards them here as they arrive.
pub struct ChannelBody {
    rx: mpsc::Receiver<Result<Bytes, BoxError>>,
    remaining: u64,
}

impl ChannelBody {
    /// Few frames in flight keeps memory per upload small while the network stays busy.
    pub fn new(length: u64) -> (mpsc::Sender<Result<Bytes, BoxError>>, Self) {
        let (tx, rx) = mpsc::channel(4);
        (tx, Self { rx, remaining: length })
    }
}

impl Body for ChannelBody {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(Ok(bytes))) => {
                self.remaining = self.remaining.saturating_sub(bytes.len() as u64);
                Poll::Ready(Some(Ok(Frame::data(bytes))))
            }
            Poll::Ready(Some(Err(e))) => Poll::Ready(Some(Err(e))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.remaining)
    }
}
