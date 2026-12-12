//! Secure notes (DOCUMENTS_SPEC 3.2). A title blob for the list and a body blob opened only
//! on demand, both sealed by the client. Edits use a version counter so a stale device
//! cannot silently overwrite a newer edit.

pub mod dto;
pub mod handlers;
pub mod repository;
pub mod service;
