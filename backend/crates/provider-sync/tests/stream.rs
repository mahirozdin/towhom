// SPDX-License-Identifier: AGPL-3.0-only
//! Short-lived, scope-bound body and attachment streams (P8.08; blueprint §8.6, I-03, I-06;
//! `.claude/rules/mime-reader.md`, `.claude/rules/sync-send.md`).
//!
//! Expected behaviour comes from blueprint §8.6 ("Attachments stream provider → backend → client through
//! short-lived, scope-bound URLs; sanitized filenames; declared vs sniffed MIME check; size limits; sandboxed
//! preview; no auto-open of executables; decompression-bomb limits"), not from the implementation's output:
//!
//! * a grant opens exactly one target of one message, for one user of one account of one organization, until
//!   it expires; an altered, foreign, expired or retired-key grant is refused, always as `not_found`;
//! * the body is the sanitized HTML (no script, remote images inert) or the plain text;
//! * an attachment comes back byte-identical with a sanitized filename and download-only headers; a type
//!   that disagrees with its bytes, an executable, HTML/SVG and an archive bomb are never previewed and never
//!   served under their declared type; size limits refuse before anything is served;
//! * nothing about content appears in `Debug` output.

use domain::capability::Capabilities;
use domain::error::ApiErrorCode;
use domain::id::{FolderId, MailboxAccountId, MessageId, OrganizationId, UserId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{JmapKey, OpaqueId, ProviderKey};
use provider_core::fake::{FakeAccount, FakeProvider};
use provider_core::{AccountRef, ProviderErrorKind, ProviderRef, RemoteMessage, ThreadHeaders};
use provider_sync::stream::{
    ArchiveVerdict, BodyKind, GrantError, PreviewBlock, Sniffed, StreamError, StreamKey,
    StreamKeyring, StreamLimits, StreamScope, StreamTarget, admit_size, inspect_archive,
    open_attachment, open_body,
};

const ORG: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_2: &str = "01900000-0000-7000-8000-0000000000a2";
const USER: &str = "01900000-0000-7000-8000-0000000000c1";
const USER_2: &str = "01900000-0000-7000-8000-0000000000c2";
const MSG: &str = "01900000-0000-7000-8000-0000000000d1";
const MSG_2: &str = "01900000-0000-7000-8000-0000000000d2";
const INBOX: &str = "01900000-0000-7000-8000-0000000000e1";
const TRASH: &str = "01900000-0000-7000-8000-0000000000e2";
const T0: i64 = 1_796_803_200_000;

fn scope(target: StreamTarget) -> StreamScope {
    StreamScope {
        organization: ORG.parse().expect("org"),
        account: ACCT.parse().expect("account"),
        user: USER.parse().expect("user"),
        message: MSG.parse().expect("message"),
        target,
    }
}

fn ring(id: u8, fill: u8) -> StreamKeyring {
    StreamKeyring::new(StreamKey::new(id, [fill; 32]))
}

#[test]
fn grants_are_short_lived_and_bound_to_their_scope() {
    let keys = ring(1, 7);
    let body = scope(StreamTarget::Body);
    let part = scope(StreamTarget::attachment("2.1").expect("part"));
    let g = keys.issue(&body, T0);
    assert_eq!(
        g.expires_at_ms,
        T0 + 60_000,
        "default lifetime is one minute"
    );
    assert_eq!(keys.verify(&g.token, &body, T0), Ok(()));
    assert_eq!(keys.verify(&g.token, &body, T0 + 59_999), Ok(()));
    assert_eq!(
        keys.verify(&g.token, &body, T0 + 60_000),
        Err(GrantError::Expired)
    );
    let ga = keys.issue(&part, T0);
    assert_eq!(keys.verify(&ga.token, &part, T0 + 1), Ok(()));

    // Every scope field is bound.
    let mut others = Vec::new();
    for f in 0..7 {
        let mut s = body.clone();
        match f {
            0 => s.organization = ORG_B.parse::<OrganizationId>().expect("org"),
            1 => s.account = ACCT_2.parse::<MailboxAccountId>().expect("account"),
            2 => s.user = USER_2.parse::<UserId>().expect("user"),
            3 => s.message = MSG_2.parse::<MessageId>().expect("message"),
            4 => s.target = StreamTarget::attachment("1").expect("part"),
            5 => s.target = StreamTarget::Raw,
            _ => s.target = StreamTarget::attachment("2").expect("part"),
        }
        others.push(s);
    }
    for other in &others {
        assert_eq!(
            keys.verify(&g.token, other, T0),
            Err(GrantError::WrongScope),
            "{other:?}"
        );
    }
    assert_eq!(
        keys.verify(&ga.token, &body, T0),
        Err(GrantError::WrongScope)
    );

    // The source has a grant of its own (P21.12).
    let source = scope(StreamTarget::Raw);
    let gr = keys.issue(&source, T0);
    assert_eq!(keys.verify(&gr.token, &source, T0), Ok(()));
    for other in [&body, &part] {
        assert_eq!(
            keys.verify(&gr.token, other, T0),
            Err(GrantError::WrongScope)
        );
    }

    // Altered anywhere → refused.
    let raw = g.token.as_bytes();
    for at in [0, 5, raw.len() / 2, raw.len() - 1] {
        let mut t = raw.to_vec();
        t[at] = if t[at] == b'A' { b'B' } else { b'A' };
        let t = String::from_utf8(t).expect("ascii");
        assert!(keys.verify(&t, &body, T0).is_err(), "flip at {at}");
    }
    for junk in ["", "!!!", &"A".repeat(600), &g.token[..g.token.len() - 4]] {
        assert!(keys.verify(junk, &body, T0).is_err());
    }
    // A forged grant under another key, and rotation.
    let forger = ring(1, 9);
    assert_eq!(
        keys.verify(&forger.issue(&body, T0).token, &body, T0),
        Err(GrantError::BadSignature)
    );
    let rotated = ring(2, 8).with_previous(StreamKey::new(1, [7; 32]));
    assert_eq!(
        rotated.verify(&g.token, &body, T0),
        Ok(()),
        "previous key still verifies"
    );
    let retired = ring(2, 8);
    assert_eq!(
        retired.verify(&g.token, &body, T0),
        Err(GrantError::UnknownKey)
    );
    // Lifetimes are capped at five minutes.
    let long = ring(3, 1).with_ttl_ms(24 * 3_600_000);
    assert_eq!(long.issue(&body, T0).expires_at_ms, T0 + 300_000);
    // Every refusal is the same `not_found`.
    for e in [
        GrantError::Malformed,
        GrantError::UnknownKey,
        GrantError::BadSignature,
        GrantError::Expired,
        GrantError::WrongScope,
    ] {
        assert_eq!(e.api_error().code, ApiErrorCode::NotFound);
    }
    // Only section numbers are attachment targets.
    for bad in ["", "0x1", "../1", "1..2", "1.", "a", &"1".repeat(65)] {
        assert_eq!(StreamTarget::attachment(bad), None, "{bad:?}");
    }
    assert!(!format!("{g:?}").contains(&g.token));
}

fn b64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .encode(bytes)
        .as_bytes()
        .chunks(76)
        .map(|c| String::from_utf8(c.to_vec()).expect("ascii"))
        .collect::<Vec<_>>()
        .join("\r\n")
}

/// A stored-entry ZIP; `declared_unpacked` overrides the central-directory uncompressed size (a lie = bomb).
fn zip(entries: &[(&str, &[u8])], declared_unpacked: Option<u32>) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        let size = data.len() as u32;
        out.extend_from_slice(b"PK\x03\x04");
        out.extend_from_slice(&[20, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        out.extend_from_slice(&0u32.to_le_bytes()); // crc (not checked)
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        central.extend_from_slice(b"PK\x01\x02");
        central.extend_from_slice(&[20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&declared_unpacked.unwrap_or(size).to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name.as_bytes());
    }
    let cd_offset = out.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(b"PK\x05\x06\0\0\0\0");
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(central.len() as u32).to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

const PDF: &[u8] = b"%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n";

fn part(ctype: &str, name: &str, bytes: &[u8]) -> String {
    format!(
        "--b\r\nContent-Type: {ctype}; name=\"{name}\"\r\nContent-Disposition: attachment; filename=\"{name}\"\r\n\
Content-Transfer-Encoding: base64\r\n\r\n{}\r\n",
        b64(bytes)
    )
}

/// Parts: 1 HTML body, 2 PDF, 3 "invoice.pdf" that is a Windows executable, 4 zip bomb, 5 normal zip,
/// 6 HTML attachment, 7 inline PNG, 8 a path-traversal filename, 9 a PDF declared as an image.
fn message() -> Vec<u8> {
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0";
    let mut m = String::from(
        "From: a@example.org\r\nSubject: Fatura\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b\"\r\n\r\n\
--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n\
<html><body><p>Merhaba Ayşe</p><script>alert(1)</script><img src=\"https://tracker.example/p.png\" width=\"300\" height=\"200\"><img src=\"cid:logo@x\"></body></html>\r\n",
    );
    m += &part("application/pdf", "rapor.pdf", PDF);
    m += &part(
        "application/pdf",
        "invoice.pdf",
        b"MZ\x90\0\x03\0\0\0\x04\0\0\0\xff\xff\0\0This program cannot be run in DOS mode",
    );
    m += &part(
        "application/zip",
        "bomb.zip",
        &zip(&[("a.txt", &[b'a'; 1000])], Some(2_000_000_000)),
    );
    m += &part(
        "application/zip",
        "ok.zip",
        &zip(&[("a.txt", b"hello"), ("b.txt", b"world")], None),
    );
    m += &part(
        "text/html",
        "page.html",
        b"<html><script>steal()</script></html>",
    );
    m += &format!(
        "--b\r\nContent-Type: image/png\r\nContent-ID: <logo@x>\r\nContent-Disposition: inline\r\n\
Content-Transfer-Encoding: base64\r\n\r\n{}\r\n",
        b64(png)
    );
    m += &part("application/pdf", "../../etc/Çizelge\u{202e}fdp.exe", PDF);
    m += &part("image/png", "fake.png", PDF);
    m += "--b--\r\n";
    m.into_bytes()
}

fn provider() -> (FakeProvider, ProviderRef) {
    let account = AccountRef::new(ORG.parse().expect("org"), ACCT.parse().expect("account"));
    let p = FakeProvider::new(10);
    let inbox: FolderId = INBOX.parse().expect("inbox");
    p.add_account(FakeAccount::new(
        account.organization(),
        account.account(),
        Capabilities::default(),
        inbox,
        TRASH.parse().expect("trash"),
    ));
    let key = ProviderKey::Jmap(JmapKey {
        account: account.account(),
        email_id: OpaqueId::new("e1").expect("id"),
    });
    let raw = message();
    p.deliver(
        &account,
        RemoteMessage {
            key: key.clone(),
            thread: None,
            locations: vec![inbox],
            flags: MessageFlags::default(),
            received_at: Timestamp(T0),
            size: raw.len() as u64,
            headers: ThreadHeaders::default(),
        },
        raw,
    );
    (p, ProviderRef::new(account, key))
}

#[tokio::test]
async fn body_and_attachment_streams_enforce_type_size_and_bomb_limits() {
    let (p, msg) = provider();
    let limits = StreamLimits::default();

    // Body: sanitized HTML, no script, remote image inert, inline part listed by descriptor only.
    let body = open_body(&p, &msg, &limits).await.expect("body");
    assert_eq!(body.kind, BodyKind::Html);
    assert!(body.content.contains("Merhaba Ayşe"));
    assert!(!body.content.contains("<script") && !body.content.contains("alert(1)"));
    assert!(!body.content.contains("https://tracker.example"));
    assert_eq!(body.inline.len(), 1);
    assert_eq!(body.inline[0].content_id.as_deref(), Some("logo@x"));
    assert!(!format!("{body:?}").contains("Merhaba"));
    // The header block comes with it, as sent, and stops at the first empty line (P21.12).
    let head = String::from_utf8_lossy(&body.header_block).into_owned();
    assert!(head.contains("Content-Type: multipart/mixed"), "{head}");
    assert!(
        head.ends_with("\r\n") && !head.contains("Merhaba"),
        "{head}"
    );

    // 2: a real PDF — byte-identical, its own type, previewable, download-only headers.
    let pdf = open_attachment(&p, &msg, "2", &limits).await.expect("pdf");
    assert_eq!(pdf.chunks().flatten().copied().collect::<Vec<u8>>(), PDF);
    assert_eq!(pdf.sniffed, Some(Sniffed::Pdf));
    assert!(!pdf.type_mismatch && !pdf.executable);
    assert_eq!(pdf.preview_block, None);
    assert_eq!(pdf.content_type, "application/pdf");
    let headers = pdf.response_headers();
    let get =
        |h: &[(&str, String)], k: &str| h.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone());
    assert_eq!(
        get(&headers, "X-Content-Type-Options").as_deref(),
        Some("nosniff")
    );
    assert_eq!(get(&headers, "Cache-Control").as_deref(), Some("no-store"));
    assert!(
        get(&headers, "Content-Security-Policy")
            .expect("csp")
            .contains("sandbox")
    );
    assert_eq!(get(&headers, "Content-Length"), Some(PDF.len().to_string()));
    assert_eq!(
        get(&headers, "Content-Disposition").as_deref(),
        Some("attachment; filename=\"rapor.pdf\"; filename*=UTF-8''rapor.pdf")
    );

    // 3: declared PDF, bytes are a Windows executable → executable, mismatch, never under its declared type.
    let exe = open_attachment(&p, &msg, "3", &limits).await.expect("exe");
    assert_eq!(exe.sniffed, Some(Sniffed::WindowsExecutable));
    assert!(exe.executable && exe.type_mismatch);
    assert_eq!(exe.preview_block, Some(PreviewBlock::Executable));
    assert_eq!(exe.content_type, "application/octet-stream");

    // 4: a zip whose directory declares 2 GB from 1 KB → bomb, no preview; 5: a normal zip is fine.
    let bomb = open_attachment(&p, &msg, "4", &limits).await.expect("bomb");
    assert_eq!(bomb.archive, Some(ArchiveVerdict::Bomb));
    assert_eq!(bomb.preview_block, Some(PreviewBlock::DecompressionBomb));
    let ok = open_attachment(&p, &msg, "5", &limits).await.expect("zip");
    assert_eq!(
        ok.archive,
        Some(ArchiveVerdict::Ok {
            entries: 2,
            unpacked_bytes: 10
        })
    );
    assert_eq!(ok.content_type, "application/zip");

    // 6: HTML attachment → scriptable: no preview, not served as HTML.
    let html = open_attachment(&p, &msg, "6", &limits).await.expect("html");
    assert_eq!(html.preview_block, Some(PreviewBlock::Scriptable));
    assert_eq!(html.content_type, "application/octet-stream");

    // 7: the inline PNG streams too.
    let png = open_attachment(&p, &msg, "7", &limits).await.expect("png");
    assert_eq!((png.sniffed, png.preview_block), (Some(Sniffed::Png), None));

    // 8: path traversal and a bidi override are gone from the name; the `.exe` it really ends with counts.
    let tricky = open_attachment(&p, &msg, "8", &limits)
        .await
        .expect("tricky");
    let name = tricky.filename.clone().expect("name");
    assert!(
        !name.contains('/') && !name.contains("..") && !name.contains('\u{202e}'),
        "{name}"
    );
    assert!(tricky.executable, "{name}");
    let disposition = get(&tricky.response_headers(), "Content-Disposition").expect("cd");
    assert!(disposition.starts_with("attachment; filename=\""));
    assert!(disposition.contains("%C3%87izelge"), "{disposition}");
    assert!(!format!("{tricky:?}").contains("izelge"));

    // 9: declared PNG, bytes are a PDF → mismatch, no preview, served as octet-stream.
    let fake = open_attachment(&p, &msg, "9", &limits).await.expect("fake");
    assert!(fake.type_mismatch);
    assert_eq!(fake.preview_block, Some(PreviewBlock::TypeMismatch));
    assert_eq!(fake.content_type, "application/octet-stream");

    // Unknown part, the body part, a malformed id → not found.
    for bad in ["99", "1", "../2", "2.9"] {
        assert_eq!(
            open_attachment(&p, &msg, bad, &limits).await.map(|_| ()),
            Err(StreamError::NotFound),
            "{bad}"
        );
    }
    // Size limits refuse before anything is served.
    let tight = StreamLimits {
        max_attachment_bytes: 10,
        ..limits
    };
    assert!(matches!(
        open_attachment(&p, &msg, "2", &tight).await,
        Err(StreamError::TooLarge { limit: 10, .. })
    ));
    let tiny = StreamLimits {
        max_message_bytes: 100,
        ..limits
    };
    assert!(matches!(
        open_body(&p, &msg, &tiny).await,
        Err(StreamError::TooLarge { .. })
    ));
    assert!(matches!(
        open_attachment(&p, &msg, "2", &tiny).await,
        Err(StreamError::TooLarge { .. })
    ));
    assert_eq!(
        admit_size(101, &tiny),
        Err(StreamError::TooLarge {
            size: 101,
            limit: 100
        })
    );
    assert_eq!(admit_size(100, &tiny), Ok(()));

    // A message of another organization's account is the provider's `not_found` (I-09 at the adapter).
    let foreign = ProviderRef::new(
        AccountRef::new(ORG_B.parse().expect("org"), ACCT.parse().expect("account")),
        msg.key().clone(),
    );
    match open_body(&p, &foreign, &limits).await {
        Err(StreamError::Provider(e)) => assert_eq!(e.kind(), ProviderErrorKind::NotFound),
        other => panic!("{other:?}"),
    }
}

#[test]
fn archive_limits_without_inflating() {
    let limits = StreamLimits::default();
    let many: Vec<(String, Vec<u8>)> = (0..20)
        .map(|i| (format!("{i}.zip"), vec![b'x'; 4]))
        .collect();
    let refs: Vec<(&str, &[u8])> = many
        .iter()
        .map(|(n, d)| (n.as_str(), d.as_slice()))
        .collect();
    // 20 nested archives > 16.
    assert_eq!(
        inspect_archive(&zip(&refs, None), Sniffed::Zip, &limits),
        ArchiveVerdict::Bomb
    );
    let fewer = StreamLimits {
        max_archive_entries: 3,
        ..limits
    };
    let plain: Vec<(String, Vec<u8>)> = (0..4)
        .map(|i| (format!("{i}.txt"), vec![b'x'; 4]))
        .collect();
    let refs: Vec<(&str, &[u8])> = plain
        .iter()
        .map(|(n, d)| (n.as_str(), d.as_slice()))
        .collect();
    assert_eq!(
        inspect_archive(&zip(&refs, None), Sniffed::Zip, &fewer),
        ArchiveVerdict::Bomb
    );
    // Ratio exactly at the limit passes, above it is a bomb.
    assert!(matches!(
        inspect_archive(&zip(&[("a", &[0; 10])], Some(1_000)), Sniffed::Zip, &limits),
        ArchiveVerdict::Ok { .. }
    ));
    assert_eq!(
        inspect_archive(&zip(&[("a", &[0; 10])], Some(1_010)), Sniffed::Zip, &limits),
        ArchiveVerdict::Bomb
    );
    // Truncated directory, ZIP64 markers → unreadable (never trusted).
    let good = zip(&[("a.txt", b"hi")], None);
    assert_eq!(
        inspect_archive(&good[..good.len() - 30], Sniffed::Zip, &limits),
        ArchiveVerdict::Unreadable
    );
    assert_eq!(
        inspect_archive(&zip(&[("a", b"x")], Some(u32::MAX)), Sniffed::Zip, &limits),
        ArchiveVerdict::Unreadable
    );
    // gzip by its trailer: 1 GiB + 1 declared from a few bytes.
    let mut gz = vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3, 4, 5, 6];
    gz.extend_from_slice(&((1u32 << 30) + 1).to_le_bytes());
    assert_eq!(
        inspect_archive(&gz, Sniffed::Gzip, &limits),
        ArchiveVerdict::Bomb
    );
    assert_eq!(
        inspect_archive(b"Rar!\x1a\x07\0", Sniffed::Rar, &limits),
        ArchiveVerdict::Unreadable
    );
}
