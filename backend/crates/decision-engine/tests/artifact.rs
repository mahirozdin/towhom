// SPDX-License-Identifier: AGPL-3.0-only
//! P9.02 acceptance: the decision-model artifact is checksum-pinned (ADR-0008, `.claude/rules/decision-engine.md`).
//!
//! Expected behaviour comes from the rule, not from the loader's output: every artifact records hash, revision,
//! tokenizer, model card, dataset datasheet and license; weights are checksum-pinned; loading a file whose SHA-256
//! or size differs from the pin fails, and so does a missing file, a missing document, an unsafe path or a
//! non-permissive license (ADR-0014). The committed registry entry is checked against the G-06 audit pin.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use decision_engine::{ArtifactError, ArtifactStatus, FileRole, ModelArtifact, ModelManifest};

const WEIGHTS: &[u8] = b"fake weights: not a model, only bytes with a known digest";
const TOKENIZER: &[u8] =
    b"{\"model\":{\"type\":\"Unigram\"},\"note\":\"t\xc3\xbcrk\xc3\xa7e \xc4\xb1\"}";

static SEQ: AtomicUsize = AtomicUsize::new(0);

fn sha256_hex(bytes: &[u8]) -> String {
    // Independent of the crate under test: `sha256sum` from coreutils.
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new("sha256sum")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("sha256sum");
    child.stdin.take().unwrap().write_all(bytes).unwrap();
    let out = child.wait_with_output().unwrap();
    String::from_utf8(out.stdout).unwrap()[..64].to_string()
}

struct Fixture {
    entry: PathBuf,
    files: PathBuf,
}

fn manifest_json(weights_sha: &str, weights_size: usize, tok_sha: &str, tok_size: usize) -> String {
    format!(
        r#"{{
  "schema": "towhom-model-artifact/1",
  "id": "fixture-model",
  "model_version": "fixture-model@0123456789ab",
  "status": "interim_candidate",
  "status_note": "test fixture",
  "source": {{"kind": "huggingface", "repo": "example/fixture-model", "revision": "0123456789abcdef0123456789abcdef01234567"}},
  "license": {{"spdx": "Apache-2.0", "record": "LICENSE.md"}},
  "card": "MODEL_CARD.md",
  "datasheet": "DATASHEET.md",
  "tokenizer": {{"file": "tokenizer.json", "class": "DebertaV2Tokenizer"}},
  "files": [
    {{"path": "model.safetensors", "role": "weights", "size": {weights_size}, "sha256": "{weights_sha}"}},
    {{"path": "tokenizer.json", "role": "tokenizer", "size": {tok_size}, "sha256": "{tok_sha}"}}
  ]
}}"#
    )
}

fn fixture() -> Fixture {
    let root = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "artifact-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = fs::remove_dir_all(&root);
    let entry = root.join("registry/fixture-model");
    let files = root.join("files/fixture-model");
    fs::create_dir_all(&entry).unwrap();
    fs::create_dir_all(&files).unwrap();
    fs::write(entry.join("MODEL_CARD.md"), "# card\n").unwrap();
    fs::write(entry.join("LICENSE.md"), "# license record\n").unwrap();
    fs::write(entry.join("DATASHEET.md"), "# datasheet\n").unwrap();
    fs::write(
        entry.join("manifest.json"),
        manifest_json(
            &sha256_hex(WEIGHTS),
            WEIGHTS.len(),
            &sha256_hex(TOKENIZER),
            TOKENIZER.len(),
        ),
    )
    .unwrap();
    fs::write(files.join("model.safetensors"), WEIGHTS).unwrap();
    fs::write(files.join("tokenizer.json"), TOKENIZER).unwrap();
    Fixture { entry, files }
}

fn edit_manifest(f: &Fixture, from: &str, to: &str) {
    let p = f.entry.join("manifest.json");
    let text = fs::read_to_string(&p).unwrap();
    assert!(text.contains(from), "fixture lacks {from}");
    fs::write(&p, text.replacen(from, to, 1)).unwrap();
}

#[test]
fn a_pinned_artifact_loads_and_exposes_its_records() {
    let f = fixture();
    let a = ModelArtifact::load(&f.entry, &f.files).expect("pinned artifact loads");
    let m = a.manifest();
    assert_eq!(m.model_version, "fixture-model@0123456789ab");
    assert_eq!(m.status, ArtifactStatus::InterimCandidate);
    assert_eq!(
        m.source.revision,
        "0123456789abcdef0123456789abcdef01234567"
    );
    assert_eq!(m.license.spdx, "Apache-2.0");
    assert_eq!(
        a.path_of(FileRole::Weights).unwrap(),
        f.files.join("model.safetensors")
    );
    assert_eq!(a.tokenizer_path(), f.files.join("tokenizer.json"));
    assert_eq!(a.verified_files().len(), 2);
}

#[test]
fn one_flipped_byte_in_the_weights_fails_the_load() {
    let f = fixture();
    let mut tampered = WEIGHTS.to_vec();
    tampered[0] ^= 0x01; // same size, different digest
    fs::write(f.files.join("model.safetensors"), &tampered).unwrap();
    match ModelArtifact::load(&f.entry, &f.files) {
        Err(ArtifactError::ChecksumMismatch {
            path,
            expected,
            actual,
        }) => {
            assert_eq!(path, "model.safetensors");
            assert_eq!(expected, sha256_hex(WEIGHTS));
            assert_eq!(actual, sha256_hex(&tampered));
        }
        other => panic!("expected ChecksumMismatch, got {other:?}"),
    }
}

#[test]
fn a_tampered_tokenizer_fails_the_load_too() {
    let f = fixture();
    let mut t = TOKENIZER.to_vec();
    let last = t.len() - 2;
    t[last] = b'x';
    fs::write(f.files.join("tokenizer.json"), &t).unwrap();
    assert!(matches!(
        ModelArtifact::load(&f.entry, &f.files),
        Err(ArtifactError::ChecksumMismatch { ref path, .. }) if path == "tokenizer.json"
    ));
}

#[test]
fn a_truncated_download_fails_on_size_before_hashing() {
    let f = fixture();
    fs::write(f.files.join("model.safetensors"), &WEIGHTS[..10]).unwrap();
    match ModelArtifact::load(&f.entry, &f.files) {
        Err(ArtifactError::SizeMismatch {
            path,
            expected,
            actual,
        }) => {
            assert_eq!(path, "model.safetensors");
            assert_eq!(expected, WEIGHTS.len() as u64);
            assert_eq!(actual, 10);
        }
        other => panic!("expected SizeMismatch, got {other:?}"),
    }
}

#[test]
fn a_missing_pinned_file_fails_the_load() {
    let f = fixture();
    fs::remove_file(f.files.join("model.safetensors")).unwrap();
    assert!(matches!(
        ModelArtifact::load(&f.entry, &f.files),
        Err(ArtifactError::MissingFile(ref p)) if p == "model.safetensors"
    ));
}

#[test]
fn every_record_document_is_required_and_non_empty() {
    for doc in ["MODEL_CARD.md", "LICENSE.md", "DATASHEET.md"] {
        let f = fixture();
        fs::remove_file(f.entry.join(doc)).unwrap();
        assert!(
            matches!(ModelManifest::from_entry(&f.entry), Err(ArtifactError::MissingDocument(ref d)) if d == doc),
            "{doc} removed"
        );
        let f = fixture();
        fs::write(f.entry.join(doc), "  \n").unwrap();
        assert!(
            matches!(ModelArtifact::load(&f.entry, &f.files), Err(ArtifactError::MissingDocument(ref d)) if d == doc),
            "{doc} empty"
        );
    }
}

#[test]
fn an_unpinned_or_malformed_digest_is_refused() {
    let f = fixture();
    let real = sha256_hex(WEIGHTS);
    edit_manifest(&f, &real, &real.to_uppercase());
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::InvalidManifest(_))
    ));
    let f = fixture();
    edit_manifest(&f, &real, "");
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::InvalidManifest(_))
    ));
}

#[test]
fn the_revision_must_be_a_full_commit_hash() {
    let f = fixture();
    edit_manifest(&f, "0123456789abcdef0123456789abcdef01234567", "main");
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::InvalidManifest(_))
    ));
}

#[test]
fn paths_that_leave_the_artifact_directory_are_refused() {
    for bad in [
        "../tokenizer.json",
        "/etc/passwd",
        "tok\\\\..\\\\x",
        "a/../../b",
        "",
    ] {
        let f = fixture();
        edit_manifest(
            &f,
            "\"path\": \"tokenizer.json\"",
            &format!("\"path\": \"{bad}\""),
        );
        edit_manifest(
            &f,
            "\"file\": \"tokenizer.json\"",
            &format!("\"file\": \"{bad}\""),
        );
        assert!(
            matches!(
                ModelManifest::from_entry(&f.entry),
                Err(ArtifactError::UnsafePath(_))
            ),
            "{bad:?} accepted"
        );
    }
}

#[test]
fn a_duplicate_path_is_refused() {
    let f = fixture();
    edit_manifest(
        &f,
        "\"path\": \"tokenizer.json\"",
        "\"path\": \"model.safetensors\"",
    );
    edit_manifest(
        &f,
        "\"file\": \"tokenizer.json\"",
        "\"file\": \"model.safetensors\"",
    );
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::InvalidManifest(_))
    ));
}

#[test]
fn the_tokenizer_must_be_one_of_the_pinned_files() {
    let f = fixture();
    edit_manifest(
        &f,
        "\"file\": \"tokenizer.json\"",
        "\"file\": \"spm.model\"",
    );
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::InvalidManifest(_))
    ));
}

#[test]
fn an_artifact_without_weights_is_refused() {
    let f = fixture();
    edit_manifest(&f, "\"role\": \"weights\"", "\"role\": \"config\"");
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::InvalidManifest(_))
    ));
}

#[test]
fn a_copyleft_or_unknown_license_is_refused() {
    for spdx in [
        "GPL-3.0-only",
        "AGPL-3.0-only",
        "CC-BY-SA-4.0",
        "LicenseRef-unknown",
        "",
    ] {
        let f = fixture();
        edit_manifest(
            &f,
            "\"spdx\": \"Apache-2.0\"",
            &format!("\"spdx\": \"{spdx}\""),
        );
        assert!(
            matches!(ModelManifest::from_entry(&f.entry), Err(ArtifactError::LicenseNotAllowed(ref s)) if s == spdx),
            "{spdx} accepted"
        );
    }
}

#[test]
fn an_unknown_schema_or_status_is_refused() {
    let f = fixture();
    edit_manifest(&f, "towhom-model-artifact/1", "towhom-model-artifact/2");
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::InvalidManifest(_))
    ));
    let f = fixture();
    edit_manifest(&f, "\"interim_candidate\"", "\"production\"");
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::InvalidManifest(_))
    ));
}

#[test]
fn an_unreadable_manifest_is_an_error_not_a_panic() {
    let f = fixture();
    fs::write(f.entry.join("manifest.json"), "{ not json").unwrap();
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::InvalidManifest(_))
    ));
    let f = fixture();
    fs::remove_file(f.entry.join("manifest.json")).unwrap();
    assert!(matches!(
        ModelManifest::from_entry(&f.entry),
        Err(ArtifactError::Io { .. })
    ));
}

// ---- The committed registry (models/registry) ----

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .unwrap()
}

#[test]
fn every_committed_registry_entry_is_valid() {
    let registry = repo_root().join("models/registry");
    let mut entries = 0;
    for e in fs::read_dir(&registry).unwrap() {
        let e = e.unwrap();
        if !e.file_type().unwrap().is_dir() {
            continue;
        }
        let m = ModelManifest::from_entry(&e.path())
            .unwrap_or_else(|err| panic!("{}: {err}", e.path().display()));
        assert_eq!(
            m.id,
            e.file_name().to_string_lossy(),
            "directory name = manifest id"
        );
        entries += 1;
    }
    assert!(entries >= 1, "models/registry holds no entry");
}

#[test]
fn the_interim_entry_pins_the_g06_audited_weights_and_is_not_marked_selected() {
    // ADR-0008: no model is selected until P2.08 (pending M15); the entry pins the primary candidate measured in
    // P2.06/P2.07 at the same revision and weight digest the G-06 audit recorded.
    let entry = repo_root().join("models/registry/gliner25-multi-decide");
    let m = ModelManifest::from_entry(&entry).unwrap();
    assert_eq!(m.status, ArtifactStatus::InterimCandidate);
    assert_eq!(m.source.repo, "fastino/GLiNER2.5-multi-Decide");
    assert_eq!(
        m.source.revision,
        "36e46e4c94b7307e8bd59b23b6dfa36519a23269"
    );
    let weights = m
        .files
        .iter()
        .find(|f| f.role == FileRole::Weights)
        .expect("weights pinned");
    assert_eq!(
        weights.sha256,
        "9efe0f88c99f2aa794452e9559dc60e98d60d9fa2bf1b60cf2710411b6da5b4e"
    );
    let audit = fs::read_to_string(repo_root().join("spikes/G-06/g06/candidates.py")).unwrap();
    assert!(
        audit.contains(&weights.sha256),
        "registry pin differs from the G-06 audit pin"
    );
    assert!(audit.contains(&m.source.revision));
    assert!(
        m.model_version
            .starts_with("gliner25-multi-decide@36e46e4c94b7")
    );
}

#[test]
fn model_weights_are_never_committed_to_the_repository() {
    // Weights are fetched and verified at build time (tools/model-fetch); git holds only the pins and records.
    let out = std::process::Command::new("git")
        .args(["ls-files", "models"])
        .current_dir(repo_root())
        .output()
        .unwrap();
    let listed = String::from_utf8(out.stdout).unwrap();
    for line in listed.lines() {
        let lower = line.to_lowercase();
        for ext in [".safetensors", ".onnx", ".bin", ".pt", ".gguf", ".ckpt"] {
            assert!(!lower.ends_with(ext), "{line}: weights committed to git");
        }
    }
}
