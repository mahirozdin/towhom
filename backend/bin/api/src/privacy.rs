// SPDX-License-Identifier: AGPL-3.0-only
//! The account erase loop (P17.03; ADR-0015 deletion within 30 days): runs [`Service::run_account_deletions`] in
//! every API process, [`ERASE_BATCH`] requests at a time, rounds back to back while a round fills its batch, then
//! every `every`. Concurrent processes skip each other's claimed requests (`FOR UPDATE SKIP LOCKED`); a request
//! whose erase failed is claimed again after 15 minutes. Nothing is logged (the counts carry no ID).
//!
//! Beside it the sweep of the folder history (P25.04; ADR-0037 "Undo"): [`sweep_folders_until`] runs
//! [`Service::sweep_folder_history`] over every user with rows older than the history, [`SWEEP_BATCH`] at a time, then
//! waits. It reaches the users who write no more; a write folds its own user's history.

use std::time::Duration;

use service::Service;

/// Requests one round claims.
pub const ERASE_BATCH: i32 = 50;
/// Pause between rounds.
pub const ERASE_EVERY: Duration = Duration::from_secs(300);

/// Runs the erase loop until `stop` turns `true`.
pub async fn erase_until(
    service: Service,
    mut stop: tokio::sync::watch::Receiver<bool>,
    every: Duration,
) {
    loop {
        if *stop.borrow() {
            return;
        }
        let pause = match service.run_account_deletions(ERASE_BATCH).await {
            Ok(r) if r.claimed >= ERASE_BATCH as u64 => Duration::ZERO,
            _ => every,
        };
        if pause.is_zero() {
            continue;
        }
        tokio::select! {
            _ = stop.wait_for(|s| *s) => return,
            _ = tokio::time::sleep(pause) => {}
        }
    }
}

/// Users one round of the folder sweep looks at.
pub const SWEEP_BATCH: i32 = 200;
/// Pause between two passes of the folder sweep.
pub const SWEEP_EVERY: Duration = Duration::from_secs(3600);

/// Runs the folder sweep until `stop` turns `true`. A failed round ends the pass; the next one starts from the front.
pub async fn sweep_folders_until(
    service: Service,
    mut stop: tokio::sync::watch::Receiver<bool>,
    every: Duration,
) {
    let mut after = None;
    loop {
        if *stop.borrow() {
            return;
        }
        after = match service.sweep_folder_history(after, SWEEP_BATCH).await {
            Ok(r) => r.next,
            Err(_) => None,
        };
        if after.is_some() {
            continue;
        }
        tokio::select! {
            _ = stop.wait_for(|s| *s) => return,
            _ = tokio::time::sleep(every) => {}
        }
    }
}
