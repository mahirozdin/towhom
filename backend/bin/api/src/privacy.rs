// SPDX-License-Identifier: AGPL-3.0-only
//! The account erase loop (P17.03; ADR-0015 deletion within 30 days): runs [`Service::run_account_deletions`] in
//! every API process, [`ERASE_BATCH`] requests at a time, rounds back to back while a round fills its batch, then
//! every `every`. Concurrent processes skip each other's claimed requests (`FOR UPDATE SKIP LOCKED`); a request
//! whose erase failed is claimed again after 15 minutes. Nothing is logged (the counts carry no ID).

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
