// SPDX-License-Identifier: AGPL-3.0-only
//! The real IMAP adapter on the scripted Gmail account, for the store tests of P20.12.

#![allow(dead_code)]

#[path = "../../../provider-imap/tests/support/mod.rs"]
mod imap_support;

use std::sync::{Arc, Mutex, MutexGuard};

use imap_support::gmail::CAPS;
use imap_support::{Loopback, Script, Server, ServerTls, TestCert, loopback_guard};
use provider_core::{AccountRef, ProviderError};
use provider_imap::{
    AdapterConfig, Credentials, ImapAdapter, ImapServer, Login, LoginSource, Security,
};
use provider_sync::folders::{FolderMap, RemoteFolder};

#[allow(unused_imports)] // Each test file uses some of them.
pub use imap_support::gmail::{ALL, GmailBox, INBOX, LABEL, TRASH};

const HOST: &str = "imap.gmail.test";

pub struct TestLogin;

impl LoginSource for TestLogin {
    async fn login(&self) -> Result<Login, ProviderError> {
        Ok(Login::Password(Credentials::password(
            "alice@example.test",
            "correct horse",
        )))
    }
}

pub struct GmailAccount {
    gmail: Arc<Mutex<GmailBox>>,
    once: Arc<Mutex<Vec<(String, String, String)>>>,
    srv: Server,
    cert: TestCert,
    account: AccountRef,
}

impl GmailAccount {
    pub async fn start(gmail: GmailBox, account: AccountRef) -> Self {
        let gmail = Arc::new(Mutex::new(gmail));
        let mut script = Script::new(ServerTls::Implicit, CAPS);
        script.gmail = Some(gmail.clone());
        let once = script.once.clone();
        let cert = imap_support::test_cert(&[HOST]);
        let srv = imap_support::start(script, &cert).await;
        Self {
            gmail,
            once,
            srv,
            cert,
            account,
        }
    }

    pub fn server(&self) -> MutexGuard<'_, GmailBox> {
        self.gmail.lock().unwrap()
    }

    /// The next `times` attempts to open `folder` get a `NO` that says nothing about its existence.
    pub fn refuse(&self, folder: &str, times: usize) {
        let line = format!("EXAMINE \"{folder}\"").to_ascii_uppercase();
        let no = (line, String::new(), "NO [SERVERBUG] try later".to_owned());
        self.once
            .lock()
            .unwrap()
            .extend(std::iter::repeat_n(no, times));
    }

    /// The refusals nobody met yet.
    pub fn refusals_left(&self) -> usize {
        self.once.lock().unwrap().len()
    }

    pub fn end_refusals(&self) {
        self.once.lock().unwrap().clear();
    }

    /// An adapter that knows nothing, as after a restart of the worker, and the folders it lists.
    pub async fn adapter(&self) -> (ImapAdapter<Loopback, TestLogin>, Vec<RemoteFolder>) {
        let imap = ImapServer {
            host: HOST.into(),
            port: self.srv.port,
            security: Security::ImplicitTls,
        };
        let mut config = AdapterConfig::new(imap, None);
        config.trust = self.cert.trust();
        let guard = Arc::new(loopback_guard());
        let adapter = ImapAdapter::new(self.account, guard, config, TestLogin);
        let listed = adapter.list_folders(&self.account).await.expect("list");
        let folders = listed
            .into_iter()
            .map(|m| RemoteFolder {
                provider_id: m.id,
                name: m.name,
                path: m.path,
                parent: None,
                role: None,
                uidvalidity: None,
            })
            .collect();
        (adapter, folders)
    }

    /// [`Self::adapter`] with the stored folder map.
    pub async fn mapped(&self, map: &FolderMap) -> ImapAdapter<Loopback, TestLogin> {
        let (adapter, _) = self.adapter().await;
        adapter.use_folder_map(map.iter());
        adapter
    }
}
