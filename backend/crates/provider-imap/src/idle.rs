// SPDX-License-Identifier: AGPL-3.0-only
//! Bounded IDLE (RFC 2177 / RFC 9051 §6.3.13) and the reconnect backoff.
//!
//! IDLE is a hint, never the truth (`.claude/rules/sync-send.md`): a change notice ends the IDLE so the
//! caller runs a delta; a dropped connection is normal and the caller reconnects with [`Backoff`] and runs a
//! delta at once, because anything pushed while the connection was down is lost. Each IDLE is bounded
//! (re-issued well below the 29-minute server timeout of RFC 2177) so a silently dead NAT mapping is noticed.

use std::time::Duration;

use domain::log::Slow;

use crate::error::{ImapError, Result};
use crate::parse::{Response, Status, Untagged, parse_response};
use crate::session::{ImapSession, refusal};
use crate::wire::Arg;

/// Why an IDLE ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum IdleEvent {
    /// The server announced a change in the selected mailbox (`EXISTS`, `EXPUNGE`, `VANISHED`, `FETCH`):
    /// run a delta.
    Changed,
    /// The bound elapsed (or the server ended the IDLE itself) without a change notice.
    Timeout,
}

fn is_change(u: &Untagged) -> bool {
    matches!(
        u,
        Untagged::Exists(_)
            | Untagged::Expunge(_)
            | Untagged::Vanished { .. }
            | Untagged::Fetch { .. }
    )
}

fn is_bye(u: &Untagged) -> bool {
    matches!(
        u,
        Untagged::Status {
            status: Status::Bye,
            ..
        }
    )
}

async fn timed<T>(d: Duration, f: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(d, f)
        .await
        .map_err(|_| ImapError::Timeout)?
}

impl ImapSession {
    /// Whether the server supports IDLE.
    pub fn supports_idle(&self) -> bool {
        self.caps.has("IDLE")
    }

    /// Idles on the mailbox opened by [`Self::examine`] / [`Self::delta`] for at most `max`. Returns at the
    /// first change notice or when `max` elapses, after ending the IDLE with `DONE` and reading its
    /// completion. Keep-alives and notices about other mailboxes (Stalwart pushes `STATUS`/`LIST`) are
    /// ignored. A `BYE` or a dropped connection is an error (`connection_closed` / `io`, transient).
    pub async fn idle(&mut self, max: Duration) -> Result<IdleEvent> {
        self.idle_until(max, std::future::pending()).await
    }

    /// [`Self::idle`] that also ends, in the same orderly way, when `stop` resolves ([`IdleEvent::Timeout`]).
    pub(crate) async fn idle_until(
        &mut self,
        max: Duration,
        stop: impl Future<Output = ()>,
    ) -> Result<IdleEvent> {
        self.require_auth()?;
        if self.selected.is_none() {
            return Err(ImapError::Protocol);
        }
        if !self.supports_idle() {
            return Err(ImapError::Unsupported);
        }
        let tag = self.tag();
        let command_timeout = self.limits.command_timeout;
        let mut changed = false;

        let starting = Slow::after(self.limits.slow, "imap_idle");
        self.wire
            .write_all(format!("{tag} IDLE\r\n").as_bytes())
            .await?;
        // Up to the continuation: untagged data may come first; a tagged reply means IDLE was refused.
        loop {
            let raw = timed(command_timeout, self.wire.read_response()).await?;
            match parse_response(&raw)? {
                Response::Continuation => break,
                Response::Tagged {
                    tag: t,
                    status,
                    code,
                } => {
                    if t != tag {
                        return Err(ImapError::Protocol);
                    }
                    return Err(refusal(status, &code, ImapError::CommandRefused));
                }
                Response::Untagged(u) if is_bye(&u) => return Err(ImapError::ConnectionClosed),
                Response::Untagged(u) => changed |= self.notice(&u),
            }
        }

        drop(starting);

        let deadline = tokio::time::Instant::now() + max;
        let mut stop = std::pin::pin!(stop);
        while !changed {
            // A cut read loses nothing: what arrived stays in the connection's buffer.
            let raw = tokio::select! {
                biased;
                r = self.wire.read_response() => r?,
                () = tokio::time::sleep_until(deadline) => break,
                () = &mut stop => break,
            };
            match parse_response(&raw)? {
                Response::Untagged(u) if is_bye(&u) => return Err(ImapError::ConnectionClosed),
                Response::Untagged(u) => changed |= self.notice(&u),
                // Some servers end an IDLE on their own with the tagged completion.
                Response::Tagged {
                    tag: t,
                    status,
                    code,
                } if t == tag => {
                    return if status == Status::Ok {
                        Ok(IdleEvent::Timeout)
                    } else {
                        Err(refusal(status, &code, ImapError::CommandRefused))
                    };
                }
                _ => return Err(ImapError::Protocol),
            }
        }

        let _timed = Slow::after(self.limits.slow, "imap_idle_done");
        self.wire.write_all(b"DONE\r\n").await?;
        loop {
            let raw = timed(command_timeout, self.wire.read_response()).await?;
            match parse_response(&raw)? {
                Response::Tagged {
                    tag: t,
                    status,
                    code,
                } => {
                    if t != tag {
                        return Err(ImapError::Protocol);
                    }
                    if status != Status::Ok {
                        return Err(refusal(status, &code, ImapError::CommandRefused));
                    }
                    break;
                }
                Response::Untagged(u) if is_bye(&u) => return Err(ImapError::ConnectionClosed),
                Response::Untagged(u) => changed |= self.notice(&u),
                Response::Continuation => return Err(ImapError::Protocol),
            }
        }
        Ok(if changed {
            IdleEvent::Changed
        } else {
            IdleEvent::Timeout
        })
    }

    /// Asks the server with one `NOOP` what is new in the mailbox opened by [`Self::examine`] (P21.17): some servers
    /// push a new message late but tell it here. [`IdleEvent::Changed`] only for news: a server that repeats the message
    /// count this connection already knows said nothing.
    pub async fn noop(&mut self) -> Result<IdleEvent> {
        self.require_auth()?;
        let Some((_, state)) = &self.selected else {
            return Err(ImapError::Protocol);
        };
        let known = state.exists;
        let done = self.command(&[Arg::Raw("NOOP")]).await?;
        let mut changed = false;
        for u in &done.untagged {
            changed |= self.notice(u) && !matches!(u, Untagged::Exists(n) if *n == known);
        }
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        Ok(if changed {
            IdleEvent::Changed
        } else {
            IdleEvent::Timeout
        })
    }

    /// Asks the server with one `NOOP`, in any mailbox or none, whether the connection still answers (P20.31).
    pub async fn ping(&mut self) -> Result<()> {
        self.require_auth()?;
        let done = self.command(&[Arg::Raw("NOOP")]).await?;
        for u in &done.untagged {
            self.notice(u);
        }
        if done.status != Status::Ok {
            return Err(refusal(done.status, &done.code, ImapError::CommandRefused));
        }
        Ok(())
    }

    /// Whether `u` announces a change; keeps the message count this connection knows.
    fn notice(&mut self, u: &Untagged) -> bool {
        if let Some((_, state)) = &mut self.selected {
            match u {
                Untagged::Exists(n) => state.exists = *n,
                Untagged::Expunge(_) => state.exists = state.exists.saturating_sub(1),
                _ => {}
            }
        }
        is_change(u)
    }
}

/// Jittered exponential backoff (equal jitter): attempt `n` waits between half and all of
/// `min(max, base · 2ⁿ)`. Reset after a successful delta.
#[derive(Clone, Debug)]
pub struct Backoff {
    base: Duration,
    max: Duration,
    attempt: u32,
    rng: u64,
}

impl Backoff {
    /// A backoff from `base` up to `max`; `seed` drives the jitter (any value; tests pass a fixed one).
    pub fn new(base: Duration, max: Duration, seed: u64) -> Self {
        Self {
            base,
            max: max.max(base),
            attempt: 0,
            rng: seed | 1,
        }
    }

    /// A backoff seeded from the process's random hasher keys.
    pub fn with_random_seed(base: Duration, max: Duration) -> Self {
        use std::hash::{BuildHasher, Hasher};
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(0x5eed);
        Self::new(base, max, h.finish())
    }

    fn next_random(&mut self) -> u64 {
        // xorshift64*
        self.rng ^= self.rng >> 12;
        self.rng ^= self.rng << 25;
        self.rng ^= self.rng >> 27;
        self.rng.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    /// The delay before the next attempt.
    pub fn next_delay(&mut self) -> Duration {
        let factor = 1u32.checked_shl(self.attempt.min(30)).unwrap_or(u32::MAX);
        let cap = self.base.saturating_mul(factor).min(self.max);
        self.attempt = self.attempt.saturating_add(1);
        let half = cap / 2;
        let span = (cap - half).as_nanos() as u64;
        let jitter = if span == 0 {
            0
        } else {
            self.next_random() % (span + 1)
        };
        half + Duration::from_nanos(jitter)
    }

    /// Consecutive failed attempts so far.
    pub fn attempts(&self) -> u32 {
        self.attempt
    }

    /// Back to `base` (after a successful delta).
    pub fn reset(&mut self) {
        self.attempt = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_with_jitter_and_caps() {
        let base = Duration::from_secs(1);
        let max = Duration::from_secs(300);
        let mut b = Backoff::new(base, max, 42);
        for n in 0..12u32 {
            let cap = (base * 2u32.pow(n)).min(max);
            let d = b.next_delay();
            assert!(
                d >= cap / 2 && d <= cap,
                "attempt {n}: {d:?} not in [{:?}, {cap:?}]",
                cap / 2
            );
        }
        assert_eq!(b.attempts(), 12);
        for _ in 0..100 {
            assert!(b.next_delay() <= max);
        }
        b.reset();
        assert!(b.next_delay() <= base);
        // Jitter differs across seeds (no thundering herd).
        let a: Vec<_> = (0..5)
            .map({
                let mut x = Backoff::new(base, max, 1);
                move |_| x.next_delay()
            })
            .collect();
        let c: Vec<_> = (0..5)
            .map({
                let mut x = Backoff::new(base, max, 2);
                move |_| x.next_delay()
            })
            .collect();
        assert_ne!(a, c);
    }
}
