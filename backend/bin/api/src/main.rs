// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-api` entry point: `towhom-api (--fake-provider | --real-providers) [--listen 127.0.0.1:8080]`, or
//! `towhom-api mcp-stdio (--fake-provider | --real-providers) [--read-only]` for the local MCP stdio bridge (P14.12;
//! needs the database and an MCP agent token in `TOWHOM_MCP_TOKEN_FILE` or `TOWHOM_MCP_TOKEN`).
//!
//! With `DATABASE_URL` or `DATABASE_URL_FILE` set, the process is the composition root (`api::root`): the
//! `server-api` router on PostgreSQL, the live listener and a graceful shutdown on SIGTERM/SIGINT. Without a database
//! it is the health-only stub of `lib.rs`. Exit codes: 2 = bad arguments or configuration, 1 = runtime failure.

use std::net::TcpListener;
use std::process::ExitCode;

const USAGE: &str = "usage: towhom-api (--fake-provider | --real-providers) [--listen 127.0.0.1:8080]\n       towhom-api mcp-stdio (--fake-provider | --real-providers) [--read-only]";

fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("mcp-stdio") {
        return mcp_stdio();
    }
    let config = match api::Config::from_args(std::env::args().skip(1)) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("towhom-api: {e}");
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    let root = match api::root::RootConfig::from_env(|k| std::env::var(k).ok()) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("towhom-api: {e}");
            return ExitCode::from(2);
        }
    };
    match root {
        Some(root) => {
            if let Err(e) = root.check_provider(config.provider) {
                eprintln!("towhom-api: {e}");
                return ExitCode::from(2);
            }
            composition_root(config, root)
        }
        None if config.provider == api::ProviderMode::Real => {
            eprintln!(
                "towhom-api: --real-providers needs a database (DATABASE_URL or DATABASE_URL_FILE)"
            );
            ExitCode::from(2)
        }
        None => stub(config),
    }
}

fn stub(config: api::Config) -> ExitCode {
    let listener = match TcpListener::bind(&config.listen) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("towhom-api: cannot listen on {}: {e}", config.listen);
            return ExitCode::from(1);
        }
    };
    eprintln!(
        "towhom-api: listening on {} (provider: fake stub, no database)",
        config.listen
    );
    api::serve(listener, config.provider);
    ExitCode::SUCCESS
}

fn composition_root(config: api::Config, root: api::root::RootConfig) -> ExitCode {
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("towhom-api: cannot start the runtime: {e}");
            return ExitCode::from(1);
        }
    };
    runtime.block_on(async move {
        let listener = match tokio::net::TcpListener::bind(&config.listen).await {
            Ok(l) => l,
            Err(e) => {
                eprintln!("towhom-api: cannot listen on {}: {e}", config.listen);
                return ExitCode::from(1);
            }
        };
        eprintln!(
            "towhom-api: listening on {} (provider: {}, database configured)",
            config.listen,
            if config.provider == api::ProviderMode::Real {
                "real"
            } else {
                "fake"
            }
        );
        match api::root::run(root, config.provider, listener, shutdown_signal()).await {
            Ok(()) => {
                eprintln!("towhom-api: stopped");
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("towhom-api: {e}");
                ExitCode::from(1)
            }
        }
    })
}

/// `towhom-api mcp-stdio`: the local MCP bridge over stdin/stdout (P14.12). Diagnostics go to stderr only, so stdout
/// carries nothing but JSON-RPC answers.
fn mcp_stdio() -> ExitCode {
    let config = match api::StdioConfig::from_args(std::env::args().skip(2)) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("towhom-api: {e}");
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    let token = match api::stdio_token(|k| std::env::var(k).ok()) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("towhom-api: {e}");
            return ExitCode::from(2);
        }
    };
    let root = match api::root::RootConfig::from_env(|k| std::env::var(k).ok()) {
        Ok(Some(r)) => r,
        Ok(None) => {
            eprintln!("towhom-api: mcp-stdio needs a database (DATABASE_URL or DATABASE_URL_FILE)");
            return ExitCode::from(2);
        }
        Err(e) => {
            eprintln!("towhom-api: {e}");
            return ExitCode::from(2);
        }
    };
    if let Err(e) = root.check_provider(config.provider) {
        eprintln!("towhom-api: {e}");
        return ExitCode::from(2);
    }
    let profile = if config.read_only {
        agent_api::mcp::Profile::ReadOnly
    } else {
        agent_api::mcp::Profile::Full
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("towhom-api: cannot start the runtime: {e}");
            return ExitCode::from(1);
        }
    };
    match runtime.block_on(api::root::run_stdio(root, config.provider, profile, &token)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("towhom-api: {e}");
            ExitCode::from(1)
        }
    }
}

/// Resolves on SIGTERM or SIGINT.
async fn shutdown_signal() {
    let mut term = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        Ok(s) => s,
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
            return;
        }
    };
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}
