// SPDX-License-Identifier: AGPL-3.0-only
//! `decision-model-verify <registry entry> <files dir>`: load a model artifact exactly as the runtime does and
//! exit 0 only when every record and pinned file matches (P9.02). Used by the decision-model image at build time
//! and as its check; prints the verified `model_version`, never file contents.

use std::path::Path;
use std::process::ExitCode;

use decision_engine::ModelArtifact;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [entry, files] = args.as_slice() else {
        eprintln!("usage: decision-model-verify <registry entry dir> <files dir>");
        return ExitCode::from(2);
    };
    match ModelArtifact::load(Path::new(entry), Path::new(files)) {
        Ok(a) => {
            println!(
                "verified {} ({} files)",
                a.manifest().model_version,
                a.verified_files().len()
            );
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("decision-model-verify: {e}");
            ExitCode::from(1)
        }
    }
}
