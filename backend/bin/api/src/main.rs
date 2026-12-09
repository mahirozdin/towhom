// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-api` entry point: `towhom-api --fake-provider [--listen 127.0.0.1:8080]` (see `lib.rs`).

use std::net::TcpListener;
use std::process::ExitCode;

fn main() -> ExitCode {
    let config = match api::Config::from_args(std::env::args().skip(1)) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("towhom-api: {e}");
            eprintln!("usage: towhom-api --fake-provider [--listen 127.0.0.1:8080]");
            return ExitCode::from(2);
        }
    };
    let listener = match TcpListener::bind(&config.listen) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("towhom-api: cannot listen on {}: {e}", config.listen);
            return ExitCode::from(1);
        }
    };
    eprintln!(
        "towhom-api: listening on {} (provider: fake stub)",
        config.listen
    );
    api::serve(listener, config.provider);
    ExitCode::SUCCESS
}
