// SPDX-License-Identifier: AGPL-3.0-only
//! Signed, tenant-bound change-feed cursors (P5.11; ADR-0006 "cursors are opaque, signed and bound to tenant and
//! account", I-09).
//!
//! Expected behaviour comes from ADR-0006 / docs/architecture/sync.md: a cursor round-trips only for the
//! organization and account it was issued for; altered, truncated, foreign-key or foreign-scope cursors are
//! refused, and every refusal answers `cursor_expired` (410) so nothing about another tenant is revealed.

use domain::error::ApiErrorCode;
use domain::id::{MailboxAccountId, OrganizationId};
use events::cursor::{CursorError, CursorKey, CursorKeyring};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}

fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}

fn ring(id: u8, fill: u8) -> CursorKeyring {
    CursorKeyring::new(CursorKey::new(id, [fill; 32]))
}

#[test]
fn cursor_round_trips_for_its_tenant_and_account_only() {
    let keys = ring(1, 0x11);
    for seq in [0, 1, 42, i64::MAX] {
        let c = keys.issue(org(ORG_A), acct(ACCT_A), seq);
        assert_eq!(keys.verify(&c, org(ORG_A), acct(ACCT_A)), Ok(seq));
        // Opaque: URL-safe text without padding, no visible UUID or number.
        assert!(
            c.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
            "{c}"
        );
        assert!(!c.contains(ACCT_A) && !c.contains(ORG_A));
    }
    let c = keys.issue(org(ORG_A), acct(ACCT_A), 7);
    // Another tenant presenting a stolen cursor, or the same tenant for another account.
    assert_eq!(
        keys.verify(&c, org(ORG_B), acct(ACCT_A)),
        Err(CursorError::WrongScope)
    );
    assert_eq!(
        keys.verify(&c, org(ORG_A), acct(ACCT_A2)),
        Err(CursorError::WrongScope)
    );
    // Same position, different scope → different cursor.
    assert_ne!(c, keys.issue(org(ORG_B), acct(ACCT_A), 7));
    assert_ne!(c, keys.issue(org(ORG_A), acct(ACCT_A2), 7));
}

#[test]
fn altered_truncated_and_foreign_cursors_are_refused() {
    let keys = ring(1, 0x11);
    let c = keys.issue(org(ORG_A), acct(ACCT_A), 7);
    // Flip every character once: none verifies (signature, version or base64 check).
    for i in 0..c.len() {
        let mut b = c.clone().into_bytes();
        b[i] = if b[i] == b'A' { b'B' } else { b'A' };
        let altered = String::from_utf8(b).expect("ascii");
        if altered == c {
            continue;
        }
        let r = keys.verify(&altered, org(ORG_A), acct(ACCT_A));
        assert!(r.is_err(), "altered at {i} verified: {r:?}");
    }
    // A forged position: re-encode with a different seq but the old tag.
    let other = keys.issue(org(ORG_A), acct(ACCT_A), 999_999);
    let forged = format!("{}{}", &other[..56], &c[56..]);
    assert!(keys.verify(&forged, org(ORG_A), acct(ACCT_A)).is_err());
    for bad in [
        "",
        "abc",
        &c[..c.len() - 1],
        &format!("{c}A"),
        "!!!!",
        &"A".repeat(400),
    ] {
        assert!(
            keys.verify(bad, org(ORG_A), acct(ACCT_A)).is_err(),
            "{bad:?} verified"
        );
    }
    // Same key ID, different secret (another deployment): bad signature.
    assert_eq!(
        ring(1, 0x22).verify(&c, org(ORG_A), acct(ACCT_A)),
        Err(CursorError::BadSignature)
    );
    // Unknown key ID.
    assert_eq!(
        ring(9, 0x11).verify(&c, org(ORG_A), acct(ACCT_A)),
        Err(CursorError::UnknownKey)
    );
}

#[test]
fn key_rotation_keeps_issued_cursors_until_the_old_key_is_removed() {
    let old = ring(1, 0x11);
    let issued = old.issue(org(ORG_A), acct(ACCT_A), 5);
    let rotated = CursorKeyring::new(CursorKey::new(2, [0x22; 32]))
        .with_previous(CursorKey::new(1, [0x11; 32]));
    assert_eq!(rotated.verify(&issued, org(ORG_A), acct(ACCT_A)), Ok(5));
    let fresh = rotated.issue(org(ORG_A), acct(ACCT_A), 6);
    assert_eq!(rotated.verify(&fresh, org(ORG_A), acct(ACCT_A)), Ok(6));
    assert_eq!(
        old.verify(&fresh, org(ORG_A), acct(ACCT_A)),
        Err(CursorError::UnknownKey),
        "new cursors are signed with the current key"
    );
    let retired = ring(2, 0x22);
    assert_eq!(
        retired.verify(&issued, org(ORG_A), acct(ACCT_A)),
        Err(CursorError::UnknownKey)
    );
    // Generated keys differ and never print their secret.
    let a = CursorKey::generate(3).expect("rand");
    let b = CursorKey::generate(3).expect("rand");
    let (ra, rb) = (CursorKeyring::new(a), CursorKeyring::new(b));
    assert_ne!(
        ra.issue(org(ORG_A), acct(ACCT_A), 1),
        rb.issue(org(ORG_A), acct(ACCT_A), 1)
    );
    let dbg = format!("{:?}", CursorKey::new(4, [0xab; 32]));
    assert!(
        !dbg.contains("171") && !dbg.to_lowercase().contains("ab, "),
        "{dbg}"
    );
}

#[test]
fn every_refusal_answers_cursor_expired() {
    for e in [
        CursorError::Malformed,
        CursorError::UnknownKey,
        CursorError::BadSignature,
        CursorError::WrongScope,
    ] {
        let api = e.api_error();
        assert_eq!(api.code, ApiErrorCode::CursorExpired, "{e:?}");
        assert!(!api.retryable);
        assert!(domain::log::is_code(e.code()));
    }
    assert_eq!(
        CursorError::Randomness.api_error().code,
        ApiErrorCode::Internal
    );
}
