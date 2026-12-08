// SPDX-License-Identifier: AGPL-3.0-only
//! Live Web Push: a headless Chromium and a headless Firefox open the loopback test page (web/), subscribe through
//! their real push services (Google FCM Web Push, Mozilla autopush) with a VAPID key generated here, and the Rust
//! sender pushes an encrypted opaque wake-up; the service worker reports the decrypted payload back. Needs the two
//! browsers and Internet access; prints `G07 …` metric lines that docs/benchmarks/g07-push.md records.

mod support;

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use support::{Request, Response, serve};
use towhom_spike_g07::*;

const INDEX: &str = include_str!("../web/index.html");
const SW: &str = include_str!("../web/sw.js");
const SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(180);
const DELIVERY_TIMEOUT: Duration = Duration::from_secs(90);

#[derive(Default)]
struct Page {
    subscription: Option<String>,
    error: Option<String>,
    received: Vec<(Instant, String)>,
}

fn page_server(vapid_public: String) -> (String, Arc<Mutex<Page>>) {
    let state = Arc::new(Mutex::new(Page::default()));
    let s = state.clone();
    let base = serve(move |req: Request| {
        let body = String::from_utf8_lossy(&req.body).into_owned();
        let mut st = s.lock().unwrap();
        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/") => Response::new(
                200,
                "text/html; charset=utf-8",
                INDEX.replace("__VAPID_PUBLIC_KEY__", &vapid_public),
            ),
            ("GET", "/sw.js") => Response::new(200, "text/javascript", SW),
            ("POST", "/subscription") => {
                st.subscription.get_or_insert(body);
                Response::new(204, "text/plain", "")
            }
            ("POST", "/error") => {
                st.error = Some(body);
                Response::new(204, "text/plain", "")
            }
            ("POST", "/received") => {
                st.received.push((Instant::now(), body));
                Response::new(204, "text/plain", "")
            }
            _ => Response::new(404, "text/plain", ""),
        }
    });
    (base, state)
}

/// Stops the browser (SIGTERM, then SIGKILL) and removes its profile, also on a failed assertion.
struct Browser {
    child: Child,
    profile: PathBuf,
    /// Extra directories the browser writes outside its profile (Chromium's TMPDIR).
    scratch: Option<PathBuf>,
}

impl Drop for Browser {
    fn drop(&mut self) {
        let _ = Command::new("kill")
            .arg("-TERM")
            .arg(self.child.id().to_string())
            .status();
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.profile);
        if let Some(dir) = &self.scratch {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

fn unique(name: &str) -> String {
    format!(
        "towhom-g07-{name}-{}-{}",
        std::process::id(),
        opaque_event_id()
    )
}

fn chromium_binary() -> PathBuf {
    if let Ok(p) = std::env::var("CHROME_PATH") {
        return p.into();
    }
    // Playwright's Chromium (an unbranded build; it still has a GCM/FCM push client).
    let root = Path::new(&std::env::var("HOME").unwrap()).join(".cache/ms-playwright");
    let mut found: Vec<PathBuf> = std::fs::read_dir(&root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("chromium-"))
        })
        .map(|p| p.join("chrome-linux64/chrome"))
        .filter(|p| p.exists())
        .collect();
    found.sort();
    found.pop().expect("no Chromium: set CHROME_PATH or install Playwright's chromium (docs/benchmarks/g07-push.md)")
}

fn launch_chromium(url: &str) -> Browser {
    let profile = std::env::temp_dir().join(unique("chromium"));
    std::fs::create_dir_all(profile.join("Default")).unwrap();
    // Grant the notification permission up front (no prompt in headless mode).
    std::fs::write(
        profile.join("Default/Preferences"),
        r#"{"profile":{"default_content_setting_values":{"notifications":1}}}"#,
    )
    .unwrap();
    let scratch = Path::new("/tmp").join(format!(
        "towhom-g07-{}-{}",
        std::process::id(),
        &opaque_event_id()[..8]
    ));
    std::fs::create_dir_all(&scratch).unwrap();
    let child = Command::new(chromium_binary())
        // --no-sandbox: Ubuntu's AppArmor user-namespace restriction aborts the sandboxed build; the page is our own loopback page.
        .args([
            "--headless=new",
            "--no-sandbox",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-gpu",
        ])
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg(url)
        // Chromium's singleton socket lives in TMPDIR and must fit the 108-byte Unix socket path limit, so it gets
        // its own short directory under /tmp, removed with the profile (it leaves org.chromium.* behind otherwise).
        .env("TMPDIR", &scratch)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start chromium");
    Browser {
        child,
        profile,
        scratch: Some(scratch),
    }
}

fn launch_firefox(url: &str) -> Browser {
    let explicit = std::env::var("FIREFOX_PATH").ok();
    // The snap package only sees non-hidden home directories and its own ~/snap tree, not /tmp or ~/.t3.
    let root = if explicit.is_none() && Path::new("/snap/bin/firefox").exists() {
        Path::new(&std::env::var("HOME").unwrap()).join("snap/firefox/common")
    } else {
        std::env::temp_dir()
    };
    let profile = root.join(unique("firefox"));
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::write(
        profile.join("user.js"),
        [
            r#"user_pref("permissions.default.desktop-notification", 1);"#,
            r#"user_pref("dom.push.enabled", true);"#,
            r#"user_pref("browser.shell.checkDefaultBrowser", false);"#,
            r#"user_pref("datareporting.policy.dataSubmissionEnabled", false);"#,
            r#"user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);"#,
            r#"user_pref("browser.aboutwelcome.enabled", false);"#,
            // A fresh profile otherwise opens its first-run pages instead of the command-line URL.
            r#"user_pref("browser.startup.homepage_override.mstone", "ignore");"#,
            r#"user_pref("startup.homepage_welcome_url", "");"#,
            r#"user_pref("startup.homepage_welcome_url.additional", "");"#,
            r#"user_pref("datareporting.policy.firstRunURL", "");"#,
            r#"user_pref("browser.startup.page", 0);"#,
            "",
        ]
        .join("\n"),
    )
    .unwrap();
    let child = Command::new(explicit.unwrap_or_else(|| "firefox".into()))
        .args(["--headless", "--no-remote", "--profile"])
        .arg(&profile)
        .arg(url)
        // Same socket limit; the snap also cannot reach a TMPDIR under a hidden home directory.
        .env("TMPDIR", "/tmp")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start firefox (set FIREFOX_PATH)");
    Browser {
        child,
        profile,
        scratch: None,
    }
}

fn wait_for<T>(timeout: Duration, mut f: impl FnMut() -> Option<T>) -> Option<T> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(v) = f() {
            return Some(v);
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    None
}

fn live_round_trip(name: &str, launch: fn(&str) -> Browser) {
    let vapid = VapidKey::generate();
    let (base, page) = page_server(vapid.public_key_b64());
    let started = Instant::now();
    let _browser = launch(&format!("{base}/"));

    let sub_json = wait_for(SUBSCRIBE_TIMEOUT, || {
        let p = page.lock().unwrap();
        if let Some(e) = &p.error {
            panic!("{name}: subscribe failed in the page: {e}");
        }
        p.subscription.clone()
    })
    .unwrap_or_else(|| panic!("{name}: no subscription within {SUBSCRIBE_TIMEOUT:?}"));
    let subscribe_ms = started.elapsed().as_millis();
    let sub = Subscription::from_json(&sub_json).unwrap();
    let attempts = serde_json::from_str::<serde_json::Value>(&sub_json).unwrap()["attempt"]
        .as_u64()
        .unwrap_or(0);
    let origin = audience(&sub.endpoint).unwrap();
    let agent = agent();

    // 1. A key other than the subscription's applicationServerKey must be refused by the real push service.
    let foreign = send(
        &agent,
        &VapidKey::generate(),
        &sub,
        &WakeUp::new(WakeKind::Mail),
        &SendOptions::default(),
    )
    .unwrap();
    let foreign_status = match &foreign {
        Outcome::Rejected { status, .. } if (400..500).contains(status) => *status,
        other => panic!("{name}: foreign VAPID key not refused: {other:?}"),
    };

    // 2. The real wake-up: accepted, delivered, decrypted by the browser to exactly the opaque payload.
    let wake = WakeUp::new(WakeKind::Mail);
    let opts = SendOptions {
        ttl_secs: 300,
        urgency: Urgency::High,
        topic: Some("mail".into()),
        ..Default::default()
    };
    let sent = Instant::now();
    let outcome = send(&agent, &vapid, &sub, &wake, &opts).unwrap();
    let accept_ms = sent.elapsed().as_millis();
    assert!(
        matches!(outcome, Outcome::Accepted { status: 201, .. }),
        "{name}: {outcome:?}"
    );
    let (at, text) = wait_for(DELIVERY_TIMEOUT, || {
        page.lock().unwrap().received.first().cloned()
    })
    .unwrap_or_else(|| panic!("{name}: accepted but not delivered within {DELIVERY_TIMEOUT:?}"));
    let deliver_ms = at.duration_since(sent).as_millis();
    assert_eq!(
        WakeUp::parse(&text).unwrap(),
        wake,
        "{name}: payload {text}"
    );
    assert_eq!(
        page.lock().unwrap().received.len(),
        1,
        "{name}: the refused push must not arrive"
    );

    println!(
        "G07 {name} endpoint_origin={origin} subscribe_ms={subscribe_ms} subscribe_attempts={attempts} foreign_key_status={foreign_status} accept_status=201 accept_ms={accept_ms} deliver_ms={deliver_ms} payload_bytes={}",
        text.len()
    );
}

#[test]
fn chromium_receives_an_opaque_wake_up_over_fcm_web_push() {
    live_round_trip("chromium", launch_chromium);
}

#[test]
fn firefox_receives_an_opaque_wake_up_over_mozilla_autopush() {
    live_round_trip("firefox", launch_firefox);
}
