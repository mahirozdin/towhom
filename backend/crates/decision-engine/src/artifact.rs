// SPDX-License-Identifier: AGPL-3.0-only
//! Checksum-pinned decision-model artifacts (P9.02, ADR-0008, `.claude/rules/decision-engine.md`).
//!
//! A registry entry `models/registry/<id>/` holds `manifest.json` plus the three records every artifact must carry:
//! model card, license record and dataset datasheet. The manifest pins the source revision (full commit hash), the
//! tokenizer and the size and SHA-256 of every file the runtime loads. The files themselves are never in git; they
//! are fetched and checked at image build time (`tools/model-fetch`) and checked again here, at load: any missing
//! file, size or digest difference, unsafe path, missing record or non-permissive license fails the load. Nothing
//! is ever loaded unverified, and the error names the file, never its content.

use std::collections::HashSet;
use std::fmt;
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::Deserialize;
use sha2::{Digest, Sha256};

/// The only manifest schema this loader accepts.
pub const MANIFEST_SCHEMA: &str = "towhom-model-artifact/1";
/// Manifest file name inside a registry entry.
pub const MANIFEST_FILE: &str = "manifest.json";
/// Weight licenses accepted for a shipped artifact (ADR-0014 permissive policy, ADR-0008 redistribution).
pub const PERMISSIVE_LICENSES: &[&str] = &["Apache-2.0", "MIT", "BSD-3-Clause"];

/// Lifecycle of a registry entry. `Selected` is reserved for the model ADR-0008 selects after G-06.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactStatus {
    /// Pinned for building the serving path; not the selected model (G-06 open).
    InterimCandidate,
    /// The model ADR-0008 selected.
    Selected,
}

/// What a pinned file is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileRole {
    /// Model weights.
    Weights,
    /// Tokenizer (vocabulary / tokenizer.json).
    Tokenizer,
    /// Tokenizer configuration.
    TokenizerConfig,
    /// Model or encoder configuration.
    Config,
}

/// Where the files come from.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArtifactSource {
    /// Source kind; `huggingface` is the only one so far.
    pub kind: String,
    /// Repository, e.g. `fastino/GLiNER2.5-multi-Decide`.
    pub repo: String,
    /// Full 40-hex commit hash (never a branch or tag).
    pub revision: String,
}

/// License of the weights and the record that documents it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArtifactLicense {
    /// SPDX identifier of the weights license.
    pub spdx: String,
    /// License record file in the registry entry.
    pub record: String,
}

/// Tokenizer record.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TokenizerRecord {
    /// Pinned tokenizer file (must be one of `files`).
    pub file: String,
    /// Tokenizer class as declared by the source.
    pub class: String,
}

/// One pinned file.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PinnedFile {
    /// Path relative to the artifact directory.
    pub path: String,
    /// Role of the file.
    pub role: FileRole,
    /// Exact size in bytes.
    pub size: u64,
    /// Lower-case hex SHA-256.
    pub sha256: String,
}

/// A registry entry's `manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelManifest {
    /// Must equal [`MANIFEST_SCHEMA`].
    pub schema: String,
    /// Registry id (directory name).
    pub id: String,
    /// Version carried by every classification commit.
    pub model_version: String,
    /// Lifecycle status.
    pub status: ArtifactStatus,
    /// Why the entry has this status.
    pub status_note: String,
    /// Source repository and revision.
    pub source: ArtifactSource,
    /// Weights license.
    pub license: ArtifactLicense,
    /// Model card file in the registry entry.
    pub card: String,
    /// Dataset datasheet file in the registry entry.
    pub datasheet: String,
    /// Tokenizer record.
    pub tokenizer: TokenizerRecord,
    /// Every file the runtime loads, pinned.
    pub files: Vec<PinnedFile>,
}

/// Why an artifact did not load.
#[derive(Debug)]
pub enum ArtifactError {
    /// The manifest or a file could not be read.
    Io {
        /// Path that failed.
        path: PathBuf,
        /// Underlying error.
        source: std::io::Error,
    },
    /// The manifest is malformed or inconsistent.
    InvalidManifest(String),
    /// A path is absolute, empty or leaves its directory.
    UnsafePath(String),
    /// A record (card, license, datasheet) is missing or empty.
    MissingDocument(String),
    /// A pinned file is missing.
    MissingFile(String),
    /// A pinned file has another size.
    SizeMismatch {
        /// Relative path.
        path: String,
        /// Pinned size.
        expected: u64,
        /// Size on disk.
        actual: u64,
    },
    /// A pinned file has another SHA-256.
    ChecksumMismatch {
        /// Relative path.
        path: String,
        /// Pinned digest.
        expected: String,
        /// Digest on disk.
        actual: String,
    },
    /// The weights license is not permissive.
    LicenseNotAllowed(String),
}

impl fmt::Display for ArtifactError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io { path, source } => write!(f, "cannot read {}: {source}", path.display()),
            Self::InvalidManifest(m) => write!(f, "invalid model manifest: {m}"),
            Self::UnsafePath(p) => write!(f, "unsafe artifact path {p:?}"),
            Self::MissingDocument(d) => write!(f, "artifact record {d} is missing or empty"),
            Self::MissingFile(p) => write!(f, "pinned file {p} is missing"),
            Self::SizeMismatch {
                path,
                expected,
                actual,
            } => {
                write!(f, "{path}: size {actual} != pinned {expected}")
            }
            Self::ChecksumMismatch {
                path,
                expected,
                actual,
            } => {
                write!(f, "{path}: sha256 {actual} != pinned {expected}")
            }
            Self::LicenseNotAllowed(l) => {
                write!(f, "weights license {l:?} is not permissive (ADR-0014)")
            }
        }
    }
}

impl std::error::Error for ArtifactError {}

fn invalid(msg: impl Into<String>) -> ArtifactError {
    ArtifactError::InvalidManifest(msg.into())
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A relative path that stays inside its directory: no root, no `..`, no backslash, not empty.
fn check_relative(p: &str) -> Result<(), ArtifactError> {
    let unsafe_path = || ArtifactError::UnsafePath(p.to_string());
    if p.is_empty() || p.contains('\\') || p.contains('\0') {
        return Err(unsafe_path());
    }
    for c in Path::new(p).components() {
        if !matches!(c, Component::Normal(_)) {
            return Err(unsafe_path());
        }
    }
    Ok(())
}

fn check_document(entry: &Path, name: &str) -> Result<(), ArtifactError> {
    check_relative(name)?;
    match std::fs::read_to_string(entry.join(name)) {
        Ok(text) if !text.trim().is_empty() => Ok(()),
        _ => Err(ArtifactError::MissingDocument(name.to_string())),
    }
}

impl ModelManifest {
    /// Read and validate a registry entry: manifest consistency plus the card, license and datasheet records.
    /// Does not touch the pinned files; [`ModelArtifact::load`] does.
    pub fn from_entry(entry: &Path) -> Result<Self, ArtifactError> {
        let path = entry.join(MANIFEST_FILE);
        let text =
            std::fs::read_to_string(&path).map_err(|source| ArtifactError::Io { path, source })?;
        let m: ModelManifest =
            serde_json::from_str(&text).map_err(|e| invalid(format!("{MANIFEST_FILE}: {e}")))?;
        m.validate()?;
        for doc in [&m.card, &m.license.record, &m.datasheet] {
            check_document(entry, doc)?;
        }
        Ok(m)
    }

    fn validate(&self) -> Result<(), ArtifactError> {
        if self.schema != MANIFEST_SCHEMA {
            return Err(invalid(format!(
                "schema {:?} is not {MANIFEST_SCHEMA}",
                self.schema
            )));
        }
        let id_ok = !self.id.is_empty()
            && self
                .id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !id_ok {
            return Err(invalid("id must be lower-case [a-z0-9-]"));
        }
        if !self.model_version.starts_with(&format!("{}@", self.id)) {
            return Err(invalid("model_version must be <id>@<revision prefix>"));
        }
        if self.source.kind != "huggingface" || self.source.repo.is_empty() {
            return Err(invalid("source must be a huggingface repository"));
        }
        if !is_hex(&self.source.revision, 40) {
            return Err(invalid("source.revision must be a full 40-hex commit hash"));
        }
        if !self
            .source
            .revision
            .starts_with(&self.model_version[self.id.len() + 1..])
            || self.model_version.len() < self.id.len() + 1 + 12
        {
            return Err(invalid(
                "model_version must carry at least 12 hex of source.revision",
            ));
        }
        if !PERMISSIVE_LICENSES.contains(&self.license.spdx.as_str()) {
            return Err(ArtifactError::LicenseNotAllowed(self.license.spdx.clone()));
        }
        check_relative(&self.tokenizer.file)?;
        let mut seen = HashSet::new();
        for f in &self.files {
            check_relative(&f.path)?;
            if !seen.insert(f.path.as_str()) {
                return Err(invalid(format!("duplicate path {}", f.path)));
            }
            if !is_hex(&f.sha256, 64) {
                return Err(invalid(format!(
                    "{}: sha256 must be 64 lower-case hex",
                    f.path
                )));
            }
        }
        if !self.files.iter().any(|f| f.role == FileRole::Weights) {
            return Err(invalid("no weights file pinned"));
        }
        if !self.files.iter().any(|f| f.path == self.tokenizer.file) {
            return Err(invalid("tokenizer.file is not a pinned file"));
        }
        Ok(())
    }
}

fn sha256_file(path: &Path) -> Result<String, ArtifactError> {
    let io = |source| ArtifactError::Io {
        path: path.to_path_buf(),
        source,
    };
    let mut f = File::open(path).map_err(io)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(io)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// A registry entry whose every pinned file was found with the pinned size and SHA-256.
#[derive(Debug, Clone)]
pub struct ModelArtifact {
    manifest: ModelManifest,
    dir: PathBuf,
}

impl ModelArtifact {
    /// Validate the registry entry, then check every pinned file in `files_dir` (size first, then SHA-256).
    /// Fails on the first difference; nothing is returned for an unverified artifact.
    pub fn load(entry: &Path, files_dir: &Path) -> Result<Self, ArtifactError> {
        let manifest = ModelManifest::from_entry(entry)?;
        for f in &manifest.files {
            let path = files_dir.join(&f.path);
            let meta = match std::fs::metadata(&path) {
                Ok(m) if m.is_file() => m,
                Ok(_) => return Err(ArtifactError::MissingFile(f.path.clone())),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Err(ArtifactError::MissingFile(f.path.clone()));
                }
                Err(source) => return Err(ArtifactError::Io { path, source }),
            };
            if meta.len() != f.size {
                return Err(ArtifactError::SizeMismatch {
                    path: f.path.clone(),
                    expected: f.size,
                    actual: meta.len(),
                });
            }
            let actual = sha256_file(&path)?;
            if actual != f.sha256 {
                return Err(ArtifactError::ChecksumMismatch {
                    path: f.path.clone(),
                    expected: f.sha256.clone(),
                    actual,
                });
            }
        }
        Ok(Self {
            manifest,
            dir: files_dir.to_path_buf(),
        })
    }

    /// The verified manifest.
    pub fn manifest(&self) -> &ModelManifest {
        &self.manifest
    }

    /// Path of the first verified file with `role`.
    pub fn path_of(&self, role: FileRole) -> Option<PathBuf> {
        self.manifest
            .files
            .iter()
            .find(|f| f.role == role)
            .map(|f| self.dir.join(&f.path))
    }

    /// Path of the verified tokenizer file.
    pub fn tokenizer_path(&self) -> PathBuf {
        self.dir.join(&self.manifest.tokenizer.file)
    }

    /// Every verified file.
    pub fn verified_files(&self) -> &[PinnedFile] {
        &self.manifest.files
    }
}
