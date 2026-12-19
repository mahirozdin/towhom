// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-backup`: encrypted backup and restore of the metadata database (P16.02; ADR-0015, `storage::backup`).
//!
//! ```text
//! towhom-backup keygen     --out FILE
//! towhom-backup create     --out FILE                [--key-file FILE]
//! towhom-backup tombstones --out FILE                [--key-file FILE]
//! towhom-backup inspect    --in FILE                 [--key-file FILE]
//! towhom-backup restore    --in FILE [--replay FILE]… [--key-file FILE]
//! towhom-backup verify     --replay FILE              [--key-file FILE]
//! ```
//!
//! The database comes from `DATABASE_URL` or `DATABASE_URL_FILE` (never a command-line argument, so the password
//! is not in the process list); the key file from `--key-file` or `TOWHOM_BACKUP_KEY_FILE` (64 hex digits, mode
//! 0600: a key file readable by group or others is refused). Output files are created new with mode 0600 and
//! appear only when complete. Output is counts only. Exit codes: 2 = bad arguments or configuration, 1 = failure
//! (including a failed verify). Drill: `infra/scripts/backup_drill.sh`; guide: docs/self-hosting/deployment.md.

use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use storage::backup::{self, BackupKey, ReplaySet};

const USAGE: &str = "usage: towhom-backup (keygen --out FILE | create --out FILE | tombstones --out FILE | \
                     inspect --in FILE | restore --in FILE [--replay FILE]... | verify --replay FILE) \
                     [--key-file FILE]";

struct Args {
    command: String,
    out: Option<PathBuf>,
    input: Option<PathBuf>,
    replays: Vec<PathBuf>,
    key_file: Option<PathBuf>,
}

fn parse(mut args: impl Iterator<Item = String>) -> Result<Args, String> {
    let command = args.next().ok_or("missing command")?;
    let mut a = Args {
        command,
        out: None,
        input: None,
        replays: Vec::new(),
        key_file: None,
    };
    while let Some(flag) = args.next() {
        let mut value = || {
            args.next()
                .map(PathBuf::from)
                .ok_or(format!("{flag} needs a value"))
        };
        match flag.as_str() {
            "--out" => a.out = Some(value()?),
            "--in" => a.input = Some(value()?),
            "--replay" => a.replays.push(value()?),
            "--key-file" => a.key_file = Some(value()?),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    let need = |ok: bool, what: &str| {
        if ok {
            Ok(())
        } else {
            Err(format!("{} needs {what}", a.command))
        }
    };
    match a.command.as_str() {
        "keygen" | "create" | "tombstones" => need(
            a.out.is_some() && a.input.is_none() && a.replays.is_empty(),
            "--out FILE only",
        )?,
        "inspect" => need(
            a.input.is_some() && a.out.is_none() && a.replays.is_empty(),
            "--in FILE only",
        )?,
        "restore" => need(a.input.is_some() && a.out.is_none(), "--in FILE")?,
        "verify" => need(
            a.replays.len() == 1 && a.input.is_none() && a.out.is_none(),
            "exactly one --replay FILE",
        )?,
        other => return Err(format!("unknown command {other}")),
    }
    Ok(a)
}

fn main() -> ExitCode {
    let args = match parse(std::env::args().skip(1)) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("towhom-backup: {e}");
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    if args.command == "keygen" {
        return report(keygen(args.out.as_deref().unwrap_or(Path::new(""))));
    }
    let key = match load_key(args.key_file.clone()) {
        Ok(k) => k,
        Err(e) => {
            eprintln!("towhom-backup: {e}");
            return ExitCode::from(2);
        }
    };
    if args.command == "inspect" {
        let input = args.input.unwrap_or_default();
        return report(
            File::open(&input)
                .map_err(|e| format!("{}: {e}", input.display()))
                .and_then(|f| backup::inspect(&key, BufReader::new(f)).map_err(|e| e.to_string()))
                .map(|s| s.to_string()),
        );
    }
    let url = match database_url() {
        Ok(u) => u,
        Err(e) => {
            eprintln!("towhom-backup: {e}");
            return ExitCode::from(2);
        }
    };
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("towhom-backup: runtime: {e}");
            return ExitCode::from(1);
        }
    };
    report(runtime.block_on(run(args, key, url)))
}

fn report(result: Result<String, String>) -> ExitCode {
    match result {
        Ok(line) => {
            println!("{line}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("towhom-backup: {e}");
            ExitCode::from(1)
        }
    }
}

async fn run(
    args: Args,
    key: BackupKey,
    url: zeroize::Zeroizing<String>,
) -> Result<String, String> {
    let pool = storage::connect(&url, 2)
        .await
        .map_err(|e| format!("database: {e}"))?;
    let result = match args.command.as_str() {
        "create" | "tombstones" => {
            let out = args.out.unwrap_or_default();
            let full = args.command == "create";
            write_new(&out, |w| {
                let pool = pool.clone();
                let key = &key;
                async move {
                    if full {
                        backup::create(&pool, key, w).await
                    } else {
                        backup::export_replay(&pool, key, w).await
                    }
                }
            })
            .await
            .map(|s| format!("wrote {}: {s}", out.display()))
        }
        "restore" => {
            let mut replays = Vec::new();
            for p in &args.replays {
                replays.push(read_replay(&key, p)?);
            }
            let input = args.input.unwrap_or_default();
            let f = File::open(&input).map_err(|e| format!("{}: {e}", input.display()))?;
            backup::restore(&pool, &key, BufReader::new(f), &replays)
                .await
                .map(|r| r.to_string())
                .map_err(|e| e.to_string())
        }
        "verify" => {
            let replay = read_replay(&key, &args.replays[0])?;
            match backup::verify(&pool, &replay).await {
                Ok(failures) if failures.is_empty() => Ok(format!(
                    "verify PASS: {} tombstones, {} revocations, {} live IDs, {} deletion requests and {} consent \
                     records hold",
                    replay.tombstones(),
                    replay.revocations(),
                    replay.live_ids(),
                    replay.requests(),
                    replay.consents()
                )),
                Ok(failures) => Err(format!("verify FAIL: {}", failures.join("; "))),
                Err(e) => Err(e.to_string()),
            }
        }
        other => Err(format!("unknown command {other}")),
    };
    pool.close().await;
    result
}

fn read_replay(key: &BackupKey, path: &Path) -> Result<ReplaySet, String> {
    let f = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    backup::read_replay(key, BufReader::new(f)).map_err(|e| format!("{}: {e}", path.display()))
}

/// Writes through `<out>.partial` (created new, 0600) and renames it into place only on success; `out` itself
/// must not exist.
async fn write_new<F, Fut>(out: &Path, write: F) -> Result<backup::Summary, String>
where
    F: FnOnce(BufWriter<File>) -> Fut,
    Fut: std::future::Future<Output = Result<backup::Summary, backup::BackupError>>,
{
    if out.exists() {
        return Err(format!("{} exists: refusing to overwrite", out.display()));
    }
    let mut partial = out.as_os_str().to_owned();
    partial.push(".partial");
    let partial = PathBuf::from(partial);
    let file = create_private(&partial).map_err(|e| format!("{}: {e}", partial.display()))?;
    let handle = file
        .try_clone()
        .map_err(|e| format!("{}: {e}", partial.display()))?;
    match write(BufWriter::new(file)).await {
        Ok(summary) => {
            handle
                .sync_all()
                .and_then(|()| fs::rename(&partial, out))
                .map_err(|e| format!("{}: {e}", out.display()))?;
            Ok(summary)
        }
        Err(e) => {
            let _ = fs::remove_file(&partial);
            Err(e.to_string())
        }
    }
}

fn create_private(path: &Path) -> std::io::Result<File> {
    let mut o = OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(path)
}

fn keygen(out: &Path) -> Result<String, String> {
    let key = BackupKey::generate().map_err(|e| e.to_string())?;
    let mut f = create_private(out).map_err(|e| format!("{}: {e}", out.display()))?;
    f.write_all(key.to_hex().as_bytes())
        .and_then(|()| f.sync_all())
        .map_err(|e| format!("{}: {e}", out.display()))?;
    Ok(format!(
        "wrote a new backup key to {}: keep it outside the database host and its backups",
        out.display()
    ))
}

fn load_key(flag: Option<PathBuf>) -> Result<BackupKey, String> {
    let path = flag
        .or_else(|| std::env::var_os("TOWHOM_BACKUP_KEY_FILE").map(PathBuf::from))
        .ok_or("no key: --key-file FILE or TOWHOM_BACKUP_KEY_FILE")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&path)
            .map_err(|e| format!("{}: {e}", path.display()))?
            .permissions()
            .mode();
        if mode & 0o077 != 0 {
            return Err(format!(
                "{}: key file is readable by group or others (chmod 600)",
                path.display()
            ));
        }
    }
    let text = zeroize::Zeroizing::new(
        fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?,
    );
    BackupKey::from_hex(&text).map_err(|e| format!("{}: {e}", path.display()))
}

fn database_url() -> Result<zeroize::Zeroizing<String>, String> {
    if let Ok(u) = std::env::var("DATABASE_URL") {
        return Ok(zeroize::Zeroizing::new(u));
    }
    if let Some(p) = std::env::var_os("DATABASE_URL_FILE") {
        let text = fs::read_to_string(&p).map_err(|e| format!("DATABASE_URL_FILE: {e}"))?;
        return Ok(zeroize::Zeroizing::new(text.trim().to_owned()));
    }
    Err("no database: DATABASE_URL or DATABASE_URL_FILE".into())
}
