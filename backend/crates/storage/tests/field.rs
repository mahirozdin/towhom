// SPDX-License-Identifier: AGPL-3.0-only
//! Field encryption and keyed lookup hashes (P5.05; docs/architecture/data-model.md#field-encryption-and-keyed-lookup).
//! Expected behaviour comes from the contract, not from the implementation's output: a value decrypts only in
//! its own organization, column and row; tampering, truncation and unknown key versions fail without detail;
//! rotation keeps old values readable and findable; equal plaintexts in two tenants never look alike.

use domain::id::{OrganizationId, Uuid};
use storage::field::{
    FORMAT_V1, FieldContext, FieldError, FieldKeyring, HASH_LEN, HashPurpose, MIN_CIPHERTEXT_LEN,
    normalize,
};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ROW_1: &str = "01900000-0000-7000-8000-000000000001";
const ROW_2: &str = "01900000-0000-7000-8000-000000000002";
const ROOT_1: &[u8] = b"root-secret-version-1-0123456789abcdef";
const ROOT_2: &[u8] = b"root-secret-version-2-fedcba9876543210";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org id")
}

fn uuid(s: &str) -> Uuid {
    s.parse().expect("uuid")
}

fn ring(o: &str) -> FieldKeyring {
    FieldKeyring::derive(org(o), &[(1, ROOT_1)], 1).expect("keyring")
}

fn subject(row: &str) -> FieldContext<'static> {
    FieldContext::new("messages.subject_enc", uuid(row))
}

#[test]
fn round_trip_including_empty_and_non_ascii() {
    let k = ring(ORG_A);
    for plain in [
        "".as_bytes(),
        "Toplantı notları — İstanbul".as_bytes(),
        "çğıöşü ÇĞİÖŞÜ 日本語 🙂".as_bytes(),
        &[0u8; 4096],
    ] {
        let env = k.encrypt(&subject(ROW_1), plain).expect("encrypt");
        assert_eq!(env[0], FORMAT_V1);
        assert_eq!(env.len(), MIN_CIPHERTEXT_LEN + plain.len());
        assert_eq!(
            k.decrypt(&subject(ROW_1), &env)
                .expect("decrypt")
                .as_slice(),
            plain
        );
    }
    // The empty plaintext is exactly the shortest envelope the database accepts.
    assert_eq!(k.encrypt(&subject(ROW_1), b"").expect("empty").len(), 45);
}

#[test]
fn ciphertext_does_not_contain_or_repeat_the_plaintext() {
    let k = ring(ORG_A);
    let plain = b"Quarterly salary review for Ayse";
    let a = k.encrypt(&subject(ROW_1), plain).expect("a");
    let b = k.encrypt(&subject(ROW_1), plain).expect("b");
    assert_ne!(a, b, "a fresh nonce per write");
    assert!(!a.windows(plain.len()).any(|w| w == plain));
    assert!(!a.windows(6).any(|w| w == b"salary"));
}

#[test]
fn value_is_bound_to_row_column_and_tenant() {
    let a = ring(ORG_A);
    let env = a
        .encrypt(&subject(ROW_1), b"secret subject")
        .expect("encrypt");
    assert_eq!(
        a.decrypt(&subject(ROW_2), &env),
        Err(FieldError::Authentication),
        "other row"
    );
    let other_column = FieldContext::new("participants.display_name_enc", uuid(ROW_1));
    assert_eq!(
        a.decrypt(&other_column, &env),
        Err(FieldError::Authentication),
        "other column"
    );
    // Same root secret, other organization: different derived key and different AAD.
    let b = ring(ORG_B);
    assert_eq!(
        b.decrypt(&subject(ROW_1), &env),
        Err(FieldError::Authentication),
        "other tenant"
    );
}

#[test]
fn tampering_truncation_and_garbage_fail_without_detail() {
    let k = ring(ORG_A);
    let env = k.encrypt(&subject(ROW_1), b"hello").expect("encrypt");
    for i in [5, 10, env.len() - 1] {
        let mut bad = env.clone();
        bad[i] ^= 0x01;
        assert_eq!(
            k.decrypt(&subject(ROW_1), &bad),
            Err(FieldError::Authentication),
            "byte {i}"
        );
    }
    // Rewriting the version byte to one the ring does not hold.
    let mut bad = env.clone();
    bad[1..5].copy_from_slice(&7u32.to_be_bytes());
    assert_eq!(
        k.decrypt(&subject(ROW_1), &bad),
        Err(FieldError::UnknownKeyVersion(7))
    );
    let mut wrong_format = env.clone();
    wrong_format[0] = 0x02;
    for (case, bytes) in [
        ("empty", Vec::new()),
        ("one short", env[..MIN_CIPHERTEXT_LEN - 1].to_vec()),
        (
            "plaintext",
            b"plain text subject that is long enough to pass length".to_vec(),
        ),
        ("format byte", wrong_format),
    ] {
        assert_eq!(
            k.decrypt(&subject(ROW_1), &bytes),
            Err(FieldError::Malformed),
            "{case}"
        );
    }
    // Errors never echo bytes.
    let msg = FieldError::Authentication.to_string();
    assert!(!msg.contains("hello"), "{msg}");
}

#[test]
fn rotation_keeps_old_values_readable_and_findable() {
    let old = ring(ORG_A);
    let env_v1 = old
        .encrypt(&subject(ROW_1), b"before rotation")
        .expect("v1");
    let hash_v1 = old.lookup_hash(HashPurpose::Address, "ayse@example.com");

    let rotated =
        FieldKeyring::derive(org(ORG_A), &[(1, ROOT_1), (2, ROOT_2)], 2).expect("rotated");
    assert_eq!(rotated.current_version(), 2);
    assert_eq!(
        rotated
            .decrypt(&subject(ROW_1), &env_v1)
            .expect("old")
            .as_slice(),
        b"before rotation"
    );
    assert!(rotated.needs_rotation(&env_v1).expect("v1 needs rotation"));
    let env_v2 = rotated.encrypt(&subject(ROW_1), b"after").expect("v2");
    assert_eq!(FieldKeyring::envelope_version(&env_v2), Ok(2));
    assert!(!rotated.needs_rotation(&env_v2).expect("v2 current"));
    // A ring that dropped version 1 (revoked) can no longer read v1 values.
    let only_v2 = FieldKeyring::derive(org(ORG_A), &[(2, ROOT_2)], 2).expect("v2 only");
    assert_eq!(
        only_v2.decrypt(&subject(ROW_1), &env_v1),
        Err(FieldError::UnknownKeyVersion(1))
    );

    // New writes hash under v2; a lookup tries v2 then v1, so the v1 row is still found.
    let new_hash = rotated.lookup_hash(HashPurpose::Address, "ayse@example.com");
    assert_eq!(new_hash.key_version, 2);
    assert_ne!(new_hash.digest, hash_v1.digest);
    let candidates = rotated.lookup_candidates(HashPurpose::Address, "ayse@example.com");
    assert_eq!(candidates.len(), 2);
    assert_eq!(candidates[0], new_hash);
    assert_eq!(candidates[1], hash_v1);
}

#[test]
fn keyed_hash_is_tenant_scoped_normalized_and_purpose_separated() {
    let a = ring(ORG_A);
    let b = ring(ORG_B);
    let h = a.lookup_hash(HashPurpose::Address, "ayse@example.com");
    assert_eq!(h.digest.len(), HASH_LEN);
    assert_eq!(
        h,
        a.lookup_hash(HashPurpose::Address, "ayse@example.com"),
        "deterministic"
    );
    assert_eq!(
        h,
        a.lookup_hash(HashPurpose::Address, "  AYSE@Example.COM\t"),
        "normalized"
    );
    assert_ne!(
        h.digest,
        b.lookup_hash(HashPurpose::Address, "ayse@example.com")
            .digest,
        "tenant-scoped"
    );
    assert_ne!(
        h.digest,
        a.lookup_hash(HashPurpose::ProviderIdentity, "ayse@example.com")
            .digest,
        "purpose"
    );
    assert_ne!(
        h.digest,
        a.lookup_hash(HashPurpose::Address, "ayse@example.co")
            .digest
    );
    // Non-ASCII addresses (SMTPUTF8) normalize locale-independently.
    assert_eq!(normalize(" Şükrü@Örnek.TR "), "şükrü@örnek.tr");
    assert_eq!(
        a.lookup_hash(HashPurpose::Address, "ŞÜKRÜ@ÖRNEK.TR"),
        a.lookup_hash(HashPurpose::Address, "şükrü@örnek.tr")
    );
    // Debug output carries the version, never the digest (no stable per-person identifier in logs).
    assert_eq!(format!("{h:?}"), "KeyedHash(v1, …)");
}

#[test]
fn keyed_digest_is_exact_tenant_scoped_versioned_and_purpose_separated() {
    // P14.16: approval payload and recipient hashes are keyed per tenant like lookup hashes, but over the exact
    // bytes (a body's case and spacing are part of what a human approved, so nothing is normalized).
    let a = ring(ORG_A);
    let b = ring(ORG_B);
    let p = HashPurpose::ApprovalPayload;
    let h = a.digest(p, b"Merhaba,\r\nyar\xc4\xb1n.");
    assert_eq!(h.key_version, 1);
    assert_eq!(
        h,
        a.digest(p, b"Merhaba,\r\nyar\xc4\xb1n."),
        "deterministic"
    );
    assert_ne!(
        h.digest,
        a.digest(p, b"merhaba,\r\nyar\xc4\xb1n.").digest,
        "case is kept"
    );
    assert_ne!(
        h.digest,
        a.digest(p, b" Merhaba,\r\nyar\xc4\xb1n.").digest,
        "spacing is kept"
    );
    assert_ne!(
        h.digest,
        b.digest(p, b"Merhaba,\r\nyar\xc4\xb1n.").digest,
        "tenant-scoped"
    );
    assert_ne!(
        h.digest,
        a.digest(
            HashPurpose::ApprovalRecipients,
            b"Merhaba,\r\nyar\xc4\xb1n."
        )
        .digest,
        "purpose"
    );
    // Rotation: a value hashed under version 1 is still reproducible with version 1 after version 2 is current,
    // and an unknown version yields nothing (the caller refuses rather than guessing).
    let rotated =
        FieldKeyring::derive(org(ORG_A), &[(1, ROOT_1), (2, ROOT_2)], 2).expect("keyring");
    let v2 = rotated.digest(p, b"x");
    assert_eq!(v2.key_version, 2);
    assert_ne!(v2.digest, a.digest(p, b"x").digest);
    assert_eq!(rotated.digest_with(1, p, b"x"), Some(a.digest(p, b"x")));
    assert_eq!(a.digest_with(2, p, b"x"), None);
    assert_eq!(format!("{h:?}"), "KeyedHash(v1, …)");
}

#[test]
fn invalid_key_configuration_is_refused_and_debug_hides_keys() {
    let o = org(ORG_A);
    for (case, roots, current) in [
        ("short root", vec![(1u32, &b"too-short"[..])], 1u32),
        ("version zero", vec![(0, ROOT_1)], 0),
        ("duplicate version", vec![(1, ROOT_1), (1, ROOT_2)], 1),
        ("current missing", vec![(1, ROOT_1)], 2),
        ("no keys", vec![], 1),
    ] {
        assert_eq!(
            FieldKeyring::derive(o, &roots, current).err(),
            Some(FieldError::InvalidKeys),
            "{case}"
        );
    }
    let dbg = format!("{:?}", ring(ORG_A));
    assert!(
        dbg.contains("FieldKeyring") && dbg.contains("current: 1"),
        "{dbg}"
    );
    assert!(
        !dbg.contains("root-secret") && !dbg.contains("enc") && !dbg.contains("hash"),
        "{dbg}"
    );
}
