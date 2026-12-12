//! Background jobs for files (DOCUMENTS_SPEC 6.4). Each is idempotent and safe to run on
//! several replicas at once. They log counts only, never object keys.

use std::time::Duration;

use super::repository;
use crate::{state::AppState, storage::ObjectStore};

const QUEUE_INTERVAL: Duration = Duration::from_secs(30);
const UNFINISHED_INTERVAL: Duration = Duration::from_secs(600);
const ORPHAN_INTERVAL: Duration = Duration::from_secs(6 * 3600);
const QUEUE_BATCH: i64 = 100;
const MAX_BACKOFF_SECS: f64 = 3600.0;

/// Starts the jobs when object storage is configured. Without it no file row can exist.
pub fn spawn(state: AppState) {
    let Some(store) = state.store.clone() else {
        return;
    };
    every(QUEUE_INTERVAL, state.clone(), store.clone(), |s, o| {
        Box::pin(drain_deletions(s, o))
    });
    every(UNFINISHED_INTERVAL, state.clone(), store.clone(), |s, _| {
        Box::pin(expire_unfinished(s))
    });
    every(ORPHAN_INTERVAL, state, store, |s, o| Box::pin(sweep_orphans(s, o)));
}

type Job = for<'a> fn(&'a AppState, &'a ObjectStore) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

fn every(period: Duration, state: AppState, store: ObjectStore, job: Job) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(period);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            job(&state, &store).await;
        }
    });
}

/// Deletes queued objects. A failure keeps the row and backs off exponentially, so an
/// unreachable store delays removal but never forgets an object.
pub async fn drain_deletions(state: &AppState, store: &ObjectStore) {
    let due = match repository::lease_due_deletions(&state.db, QUEUE_BATCH).await {
        Ok(d) => d,
        Err(e) => return tracing::warn!(error = %e, "object deletion queue lease failed"),
    };
    let (mut done, mut failed) = (0u32, 0u32);
    for d in due {
        let result = match store.delete(&d.object_key).await {
            Ok(()) => {
                done += 1;
                repository::finish_deletion(&state.db, &d.object_key).await
            }
            Err(_) => {
                failed += 1;
                let delay = 2f64.powi(d.attempts.clamp(1, 12)).min(MAX_BACKOFF_SECS);
                repository::retry_deletion_in(&state.db, &d.object_key, delay).await
            }
        };
        if let Err(e) = result {
            tracing::warn!(error = %e, "object deletion queue update failed");
        }
    }
    if done > 0 || failed > 0 {
        tracing::info!(removed = done, failed, "object deletion queue processed");
    }
}

/// Removes uploads that never completed. Their quota reservations end with the rows and
/// the trigger queues any object they wrote.
pub async fn expire_unfinished(state: &AppState) {
    let ttl = state.config.documents.pending_ttl.as_secs_f64();
    match repository::delete_unfinished_older_than(&state.db, ttl).await {
        Ok(0) => {}
        Ok(n) => tracing::info!(removed = n, "unfinished uploads expired"),
        Err(e) => tracing::warn!(error = %e, "unfinished upload cleanup failed"),
    }
}

/// Queues objects older than the pending TTL that neither a file row nor the queue knows,
/// such as an upload that finished after its row was deleted.
pub async fn sweep_orphans(state: &AppState, store: &ObjectStore) {
    let listed = match store.list().await {
        Ok(l) => l,
        Err(e) => return tracing::warn!(error = %e, "orphan sweep listing failed"),
    };
    let cutoff = time::OffsetDateTime::now_utc() - state.config.documents.pending_ttl;
    let old: Vec<String> = listed
        .into_iter()
        .filter(|o| o.last_modified.is_some_and(|t| t < cutoff))
        .map(|o| o.key)
        .collect();
    let mut queued = 0u32;
    for batch in old.chunks(1000) {
        match repository::unknown_keys(&state.db, batch).await {
            Ok(keys) => {
                for k in keys {
                    if repository::enqueue_deletion(&state.db, &k).await.is_ok() {
                        queued += 1;
                    }
                }
            }
            Err(e) => return tracing::warn!(error = %e, "orphan sweep lookup failed"),
        }
    }
    if queued > 0 {
        tracing::info!(queued, "orphaned objects queued for deletion");
    }
}
