// SPDX-License-Identifier: AGPL-3.0-only
//! Architecture tests for the backend workspace (P4.03).
//!
//! * `domain` has no HTTP or database dependency, direct or transitive, and depends on no other
//!   workspace crate (blueprint §5.5: "no HTTP or DB dependency").
//! * The workspace holds exactly the §5.5 / §18.1 crates plus `bin/{api,worker}`.
//!
//! The dependency graph comes from `cargo tree` (Cargo's own resolver), so a dependency added through
//! any path (direct, renamed, optional-enabled, via another crate) is seen.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Crates of blueprint §5.5 plus `storage` and `auth` from the §18.1 layout, and `service`: the one service layer
/// behind REST and MCP (I-11, ADR-0011; added in P5.13, docs/architecture/overview.md), and `egress`: the SSRF
/// egress guard shared by mail hosts, webhooks, BYOK and the image proxy (blueprint §14.1; added in P7.04).
const CRATES: &[&str] = &[
    "domain",
    "mime",
    "provider-core",
    "provider-imap",
    "provider-jmap",
    "provider-presets",
    "connection-manager",
    "provider-sync",
    "decision-engine",
    "events",
    "ai-gateway",
    "agent-api",
    "tenancy",
    "billing",
    "server-api",
    "storage",
    "auth",
    "service",
    "egress",
];
const BINS: &[&str] = &["api", "worker"];

/// HTTP client/server stacks and their protocol cores.
const HTTP_CRATES: &[&str] = &[
    "http",
    "http-body",
    "http-body-util",
    "hyper",
    "hyper-util",
    "h2",
    "h3",
    "reqwest",
    "ureq",
    "isahc",
    "surf",
    "curl",
    "attohttpc",
    "axum",
    "axum-core",
    "actix-web",
    "actix-http",
    "warp",
    "rocket",
    "poem",
    "salvo",
    "tide",
    "tower-http",
    "tonic",
    "tungstenite",
    "tokio-tungstenite",
];

/// Database drivers, pools and ORMs.
const DB_CRATES: &[&str] = &[
    "sqlx",
    "sqlx-core",
    "sqlx-postgres",
    "postgres",
    "tokio-postgres",
    "postgres-types",
    "postgres-protocol",
    "deadpool-postgres",
    "bb8-postgres",
    "r2d2_postgres",
    "diesel",
    "diesel-async",
    "sea-orm",
    "sea-query",
    "rusqlite",
    "libsqlite3-sys",
    "mysql",
    "mysql_async",
    "redis",
    "mongodb",
    "tiberius",
];

fn backend_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("backend dir")
}

/// Package names in `cargo tree --prefix none --format {p}` output (`name vX.Y.Z (path)`), de-duplicated.
fn package_names(tree: &str) -> Vec<String> {
    let mut names: Vec<String> = tree
        .lines()
        .filter_map(|l| l.split_whitespace().next())
        .map(str::to_owned)
        .collect();
    names.sort();
    names.dedup();
    names
}

/// Every forbidden package in `domain`'s dependency closure, with the reason.
fn violations(tree: &str) -> Vec<String> {
    package_names(tree)
        .into_iter()
        .filter(|n| n != "domain")
        .filter_map(|n| {
            if HTTP_CRATES.contains(&n.as_str()) {
                Some(format!("{n}: HTTP dependency"))
            } else if DB_CRATES.contains(&n.as_str()) {
                Some(format!("{n}: database dependency"))
            } else if CRATES.contains(&n.as_str()) || BINS.contains(&n.as_str()) {
                Some(format!(
                    "{n}: workspace crate (domain is the leaf of the graph)"
                ))
            } else {
                None
            }
        })
        .collect()
}

/// `domain`'s normal + build dependency closure (dev-dependencies do not ship).
fn domain_tree() -> String {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let out = Command::new(cargo)
        .current_dir(backend_dir())
        .args([
            "tree",
            "--offline",
            "-p",
            "domain",
            "-e",
            "normal,build",
            "--all-features",
            "--prefix",
            "none",
            "--format",
            "{p}",
        ])
        .output()
        .expect("run cargo tree");
    assert!(
        out.status.success(),
        "cargo tree failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).expect("utf-8 cargo tree output")
}

#[test]
fn domain_has_no_http_db_or_workspace_dependency() {
    let tree = domain_tree();
    assert!(
        package_names(&tree).iter().any(|n| n == "domain"),
        "cargo tree did not list domain itself:\n{tree}"
    );
    let bad = violations(&tree);
    assert!(
        bad.is_empty(),
        "domain must have no HTTP or DB dependency (blueprint §5.5):\n  {}",
        bad.join("\n  ")
    );
}

#[test]
fn violations_flags_http_db_and_workspace_crates() {
    let tree = "domain v0.0.0 (/x/backend/crates/domain)\n\
                serde v1.0.0\n\
                hyper v1.6.0\n\
                tokio-postgres v0.7.13\n\
                sqlx v0.8.6\n\
                server-api v0.0.0 (/x/backend/crates/server-api)\n\
                reqwest v0.12.0\n\
                hyper v1.6.0\n";
    assert_eq!(
        violations(tree),
        vec![
            "hyper: HTTP dependency",
            "reqwest: HTTP dependency",
            "server-api: workspace crate (domain is the leaf of the graph)",
            "sqlx: database dependency",
            "tokio-postgres: database dependency",
        ]
    );
    // Names that only look similar are not flagged; an empty tree has nothing to flag.
    assert!(violations("domain v0.0.0\nhttparse v1.0.0\npostgres-like v0.1.0\n").is_empty());
    assert!(violations("").is_empty());
}

#[test]
fn workspace_has_exactly_the_blueprint_crates_and_bins() {
    let root = backend_dir();
    let listed = |dir: &str| -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(root.join(dir))
            .unwrap_or_else(|e| panic!("read backend/{dir}: {e}"))
            .map(|e| e.expect("dir entry"))
            .filter(|e| e.path().join("Cargo.toml").is_file())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        v.sort();
        v
    };
    let sorted = |s: &[&str]| -> Vec<String> {
        let mut v: Vec<String> = s.iter().map(|x| (*x).to_owned()).collect();
        v.sort();
        v
    };
    assert_eq!(
        listed("crates"),
        sorted(CRATES),
        "backend/crates/* vs blueprint §5.5/§18.1"
    );
    assert_eq!(
        listed("bin"),
        sorted(BINS),
        "backend/bin/* vs blueprint §18.1"
    );

    // Every one of them is a workspace member (package name == directory name, so
    // `verify:task -- backend/crates/<name>/...` can run `cargo test -p <name>`).
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let out = Command::new(cargo)
        .current_dir(&root)
        .args([
            "metadata",
            "--offline",
            "--no-deps",
            "--format-version",
            "1",
        ])
        .output()
        .expect("run cargo metadata");
    assert!(
        out.status.success(),
        "cargo metadata failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let meta = String::from_utf8(out.stdout).expect("utf-8 metadata");
    for (dir, names) in [("crates", CRATES), ("bin", BINS)] {
        for name in names {
            let manifest = root.join(dir).join(name).join("Cargo.toml");
            let manifest = manifest.to_string_lossy();
            assert!(
                meta.contains(&format!("\"name\":\"{name}\"")) && meta.contains(manifest.as_ref()),
                "{dir}/{name} is not a workspace member named \"{name}\""
            );
        }
    }
}
