// SPDX-License-Identifier: AGPL-3.0-only
//! Canonical ToWhom IDs (blueprint §9.4 "IDs are UUID/ULID", ADR-0006).
//!
//! Every ToWhom-owned row is keyed by a UUIDv7 (RFC 9562): 48-bit Unix milliseconds followed by random
//! bits, so IDs sort by creation time like a ULID while fitting PostgreSQL's native `uuid` type. The
//! canonical text form is the lowercase hyphenated one; parsing also accepts uppercase. Provider IDs are
//! never ToWhom IDs (see [`crate::provider`]), and an email address is never a key.
//!
//! The crate has no clock or randomness of its own: a [`UuidV7Generator`] takes both as inputs, so
//! tests are deterministic and the process decides the entropy source.

use std::fmt;
use std::str::FromStr;

/// A 128-bit UUID in canonical (big-endian) byte order.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Uuid([u8; 16]);

/// Why a text or byte value is not a valid ToWhom ID.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdError {
    /// Not 36 characters in the `8-4-4-4-12` hyphenated layout.
    Layout,
    /// A character that is not a hexadecimal digit.
    Hex,
    /// A well-formed UUID that is not version 7 with the RFC 9562 variant.
    NotV7,
    /// The all-zero UUID, which is never a valid ID.
    Nil,
}

impl fmt::Display for IdError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Layout => "id must be a hyphenated 36-character UUID",
            Self::Hex => "id contains a non-hexadecimal character",
            Self::NotV7 => "id is not a version-7 UUID",
            Self::Nil => "id is the nil UUID",
        })
    }
}

impl std::error::Error for IdError {}

/// Largest Unix millisecond value a UUIDv7 can hold (48 bits).
pub const MAX_UNIX_MS: u64 = (1 << 48) - 1;

/// Number of random bits after the timestamp (`rand_a` 12 + `rand_b` 62).
const RAND_BITS: u32 = 74;
const RAND_MASK: u128 = (1u128 << RAND_BITS) - 1;

impl Uuid {
    /// Builds a UUIDv7 from a Unix millisecond timestamp (truncated to 48 bits) and 74 random bits
    /// (taken from the low bits of `rand`).
    pub fn v7(unix_ms: u64, rand: u128) -> Self {
        Self::from_parts(unix_ms & MAX_UNIX_MS, rand & RAND_MASK)
    }

    fn from_parts(ms: u64, rand: u128) -> Self {
        let rand_a = (rand >> 62) & 0xfff; // 12 bits
        let rand_b = rand & ((1u128 << 62) - 1); // 62 bits
        let value =
            (u128::from(ms) << 80) | (0x7u128 << 76) | (rand_a << 64) | (0b10u128 << 62) | rand_b;
        Self(value.to_be_bytes())
    }

    /// Reads 16 bytes as a UUIDv7.
    pub fn from_bytes(bytes: [u8; 16]) -> Result<Self, IdError> {
        let id = Self(bytes);
        if bytes == [0; 16] {
            return Err(IdError::Nil);
        }
        if id.version() != 7 || bytes[8] >> 6 != 0b10 {
            return Err(IdError::NotV7);
        }
        Ok(id)
    }

    /// The 16 bytes in canonical order (as stored in PostgreSQL `uuid`).
    pub fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }

    /// The version nibble.
    pub fn version(&self) -> u8 {
        self.0[6] >> 4
    }

    /// The creation time in Unix milliseconds.
    pub fn unix_ms(&self) -> u64 {
        (u128::from_be_bytes(self.0) >> 80) as u64
    }

    /// The 74 random bits.
    pub fn rand_bits(&self) -> u128 {
        let v = u128::from_be_bytes(self.0);
        let rand_a = (v >> 64) & 0xfff;
        let rand_b = v & ((1u128 << 62) - 1);
        (rand_a << 62) | rand_b
    }
}

impl fmt::Display for Uuid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (i, b) in self.0.iter().enumerate() {
            if matches!(i, 4 | 6 | 8 | 10) {
                f.write_str("-")?;
            }
            write!(f, "{b:02x}")?;
        }
        Ok(())
    }
}

impl fmt::Debug for Uuid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Uuid({self})")
    }
}

impl FromStr for Uuid {
    type Err = IdError;

    fn from_str(s: &str) -> Result<Self, IdError> {
        let raw = s.as_bytes();
        if raw.len() != 36 || [8, 13, 18, 23].iter().any(|&i| raw[i] != b'-') {
            return Err(IdError::Layout);
        }
        let mut bytes = [0u8; 16];
        let mut nibbles = raw
            .iter()
            .enumerate()
            .filter(|(i, _)| ![8, 13, 18, 23].contains(i));
        for byte in &mut bytes {
            let hi = hex(*nibbles.next().ok_or(IdError::Layout)?.1)?;
            let lo = hex(*nibbles.next().ok_or(IdError::Layout)?.1)?;
            *byte = (hi << 4) | lo;
        }
        Self::from_bytes(bytes)
    }
}

fn hex(c: u8) -> Result<u8, IdError> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        b'A'..=b'F' => Ok(c - b'A' + 10),
        _ => Err(IdError::Hex),
    }
}

/// A source of Unix milliseconds.
pub trait Clock {
    /// The current time in Unix milliseconds.
    fn now_unix_ms(&mut self) -> u64;
}

/// A source of random bits (only the low 74 bits are used per ID).
pub trait Entropy {
    /// 128 fresh random bits.
    fn next_u128(&mut self) -> u128;
}

/// Monotonic UUIDv7 generator (RFC 9562 §6.2 method 2).
///
/// Within one generator every ID is strictly greater than the previous one, even when the clock
/// stands still or goes backwards: the timestamp never decreases and the random part is incremented
/// instead. When the random part overflows, the timestamp advances by one millisecond.
#[derive(Debug)]
pub struct UuidV7Generator<C, E> {
    clock: C,
    entropy: E,
    last: Option<(u64, u128)>,
}

impl<C: Clock, E: Entropy> UuidV7Generator<C, E> {
    /// A generator over the given clock and entropy source.
    pub fn new(clock: C, entropy: E) -> Self {
        Self {
            clock,
            entropy,
            last: None,
        }
    }

    /// The next ID, strictly greater than every earlier ID of this generator.
    pub fn next_id(&mut self) -> Uuid {
        let now = self.clock.now_unix_ms().min(MAX_UNIX_MS);
        let fresh = self.entropy.next_u128() & RAND_MASK;
        let (ms, rand) = match self.last {
            Some((last_ms, last_rand)) if now <= last_ms => {
                if last_rand == RAND_MASK {
                    // Counter exhausted: borrow the next millisecond (saturates at the 48-bit limit).
                    ((last_ms + 1).min(MAX_UNIX_MS), fresh >> 1)
                } else {
                    (last_ms, last_rand + 1)
                }
            }
            _ => (now, fresh),
        };
        self.last = Some((ms, rand));
        Uuid::from_parts(ms, rand)
    }
}

macro_rules! typed_id {
    ($($(#[$doc:meta])* $name:ident),+ $(,)?) => {$(
        $(#[$doc])*
        #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(Uuid);

        impl $name {
            /// Wraps a canonical UUID.
            pub const fn from_uuid(id: Uuid) -> Self {
                Self(id)
            }

            /// The underlying UUID.
            pub const fn uuid(&self) -> Uuid {
                self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                fmt::Display::fmt(&self.0, f)
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, concat!(stringify!($name), "({})"), self.0)
            }
        }

        impl FromStr for $name {
            type Err = IdError;

            fn from_str(s: &str) -> Result<Self, IdError> {
                s.parse().map(Self)
            }
        }
    )+};
}

typed_id! {
    /// An organization (tenant); a personal organization has exactly one member (I-09).
    OrganizationId,
    /// A ToWhom user.
    UserId,
    /// A user's membership in an organization.
    MembershipId,
    /// A team inside an organization.
    TeamId,
    /// A registered client device.
    DeviceId,
    /// A connected mailbox account (owns its provider credential, not a user).
    MailboxAccountId,
    /// A folder (or label) of a mailbox account.
    FolderId,
    /// A folder of a user, made by the client; unique per user, not globally (ADR-0037).
    UserFolderId,
    /// A card or an "Except" row of a folder's filter, made by the client; unique in its definition.
    FilterEntryId,
    /// A message's ToWhom ID (stable across folder moves; the provider key may change).
    MessageId,
    /// A ToWhom thread, always inside one mailbox account.
    ThreadId,
    /// An asynchronous mutation (`POST /v1/actions` operation, outbox entry, submission key).
    OperationId,
    /// A draft whose provider copy the backend references (`provider_drafts`; never its content, I-06).
    DraftId,
    /// A change-feed / webhook event, used for dedupe at every hop.
    EventId,
}
