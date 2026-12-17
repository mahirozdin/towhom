// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-migrate [--new-bootstrap-code]` entry point: the one-shot migration + login provisioning + admin bootstrap
//! step before start (P16.01, P16.10, [`api::migrate`]). Exit codes: 0 done, 2 configuration error, 1 database
//! failure.
//!
//! The one-time admin bootstrap code of a fresh instance is the only line ever written to stdout, once, when it is
//! generated (or replaced with `--new-bootstrap-code` while the instance is unclaimed); diagnostics go to stderr.

use std::process::ExitCode;

use api::migrate::{BootstrapOutcome, MigrateConfig, MigrateError, run};

const USAGE: &str =
    "usage: towhom-migrate [--new-bootstrap-code] (configuration comes from the environment)";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let reissue = match args.as_slice() {
        [] => false,
        [flag] if flag == "--new-bootstrap-code" => true,
        _ => {
            eprintln!("towhom-migrate: {USAGE}");
            return ExitCode::from(2);
        }
    };
    let mut config = match MigrateConfig::from_env(|k| std::env::var(k).ok()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("towhom-migrate: {e}");
            return ExitCode::from(2);
        }
    };
    config.reissue_bootstrap = reissue;
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("towhom-migrate: cannot start the runtime: {e}");
            return ExitCode::from(1);
        }
    };
    match runtime.block_on(run(&config)) {
        Ok(outcome) => {
            eprintln!("towhom-migrate: database is current");
            report(&outcome);
            ExitCode::SUCCESS
        }
        Err(e @ MigrateError::Config(_)) => {
            eprintln!("towhom-migrate: {e}");
            ExitCode::from(2)
        }
        Err(e) => {
            eprintln!("towhom-migrate: {e}");
            ExitCode::from(1)
        }
    }
}

fn report(outcome: &BootstrapOutcome) {
    match outcome {
        BootstrapOutcome::Created(code) | BootstrapOutcome::Reissued(code) => {
            eprintln!(
                "towhom-migrate: admin bootstrap code generated (shown once, on stdout): sign-in is closed until the \
                 first sign-in that presents it, which becomes the instance admin"
            );
            println!("TOWHOM_BOOTSTRAP_CODE={}", code.expose());
        }
        BootstrapOutcome::Unclaimed => eprintln!(
            "towhom-migrate: the instance is waiting for its admin bootstrap code (lost it? rerun with \
             --new-bootstrap-code)"
        ),
        BootstrapOutcome::Adopted => eprintln!(
            "towhom-migrate: the instance already has users: no admin bootstrap code needed"
        ),
        BootstrapOutcome::Claimed => {}
    }
}
