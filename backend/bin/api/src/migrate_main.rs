// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-migrate` entry point: the one-shot migration + login provisioning step before start (P16.01,
//! [`api::migrate`]). Takes no arguments. Exit codes: 0 done, 2 configuration error, 1 database failure.

use std::process::ExitCode;

use api::migrate::{MigrateConfig, MigrateError, run};

fn main() -> ExitCode {
    if std::env::args().len() > 1 {
        eprintln!("towhom-migrate: takes no arguments (configuration comes from the environment)");
        return ExitCode::from(2);
    }
    let config = match MigrateConfig::from_env(|k| std::env::var(k).ok()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("towhom-migrate: {e}");
            return ExitCode::from(2);
        }
    };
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
        Ok(()) => {
            eprintln!("towhom-migrate: database is current");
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
