//! Encrypted files (DOCUMENTS_SPEC 5 and 6). Rows hold the sealed meta, the wrapped file key,
//! the size and an optional credential link. Content streams through the backend to object
//! storage and back, never buffered whole and never readable by the server.

pub mod dto;
pub mod handlers;
pub mod repository;
pub mod service;
pub mod tasks;
