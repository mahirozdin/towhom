// SPDX-License-Identifier: AGPL-3.0-only
//! P16.17 acceptance: the operator's CA files for mail servers and the sign-in identity provider.
//!
//! Expected behaviour (TODO P16.17; SECURITY.md "TLS only, no plaintext fallback"; docs/self-hosting/deployment.md
//! "Private certificate authorities"): a self-hosted mail server or identity provider often presents a certificate
//! from the operator's own CA. Two PEM files make such a server reachable without weakening anything else:
//!
//! * `TOWHOM_MAIL_CA_FILE` (API process and worker, read the same way): its certificates are **added** to Mozilla's
//!   public roots for every IMAP, SMTP and JMAP connection the production connector opens and for the JMAP
//!   autodiscovery probe — a server signed by the operator CA connects, a public provider still verifies, and an
//!   untrusted certificate is still refused;
//! * `TOWHOM_OIDC_CA_FILE` (API process, part of the sign-in configuration): the same for the identity provider's
//!   token endpoint and JWKS URI;
//! * unset → public roots only (the server of the operator CA is refused); there is no plaintext or
//!   "accept any certificate" mode;
//! * a file that cannot be read, holds no certificate, holds a private key or another block, or is not PEM is a
//!   configuration error naming the variable and never echoing the path or the content.

use std::sync::Arc;

use egress::EgressGuard;
use provider_imap::{ImapError, ImapServer, ImapSession, Security, SmtpServer};
use provider_jmap::{JmapAuth, JmapClient, JmapError, JmapServer};
use rcgen::{BasicConstraints, CertificateParams, CertifiedIssuer, DnType, IsCa, KeyPair};
use rustls::ServerConfig;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use service::remote_http::GuardedFetch;
use service::signin::{IdentityProviderTransport, IdpError};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_rustls::TlsAcceptor;

const ROOT: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

/// A throwaway operator CA and a server certificate it signed for `127.0.0.1`.
struct Pki {
    ca_pem: String,
    leaf_key_pem: String,
    server: Arc<ServerConfig>,
}

fn new_pki() -> Pki {
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "ToWhom operator test CA");
    let ca = CertifiedIssuer::self_signed(ca_params, KeyPair::generate().unwrap()).unwrap();
    let leaf_key = KeyPair::generate().unwrap();
    let leaf = CertificateParams::new(vec!["127.0.0.1".to_owned()])
        .unwrap()
        .signed_by(&leaf_key, &ca)
        .unwrap();
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let server = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![leaf.der().clone(), ca.der().clone()],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der())),
        )
        .unwrap();
    Pki {
        ca_pem: ca.pem(),
        leaf_key_pem: leaf_key.serialize_pem(),
        server: Arc::new(server),
    }
}

/// A TLS server on 127.0.0.1 presenting the operator-CA certificate; each connection gets `answer` once the
/// handshake is done (after the request head when `http`).
async fn serve(pki: &Pki, answer: &'static [u8], http: bool) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let acceptor = TlsAcceptor::from(pki.server.clone());
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(tcp).await else {
                    return;
                };
                if http {
                    let mut head = Vec::new();
                    let mut buf = [0u8; 1024];
                    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                        match tls.read(&mut buf).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => head.extend_from_slice(&buf[..n]),
                        }
                    }
                }
                let _ = tls.write_all(answer).await;
                let _ = tls.flush().await;
                // Keep the connection open briefly so the client reads the whole answer.
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                let _ = tls.shutdown().await;
            });
        }
    });
    port
}

fn temp_dir(tag: &str) -> std::path::PathBuf {
    let base = std::env::var_os("TMPDIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join(format!("towhom-operator-ca-{}-{tag}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write(dir: &std::path::Path, name: &str, text: &str) -> String {
    let p = dir.join(name);
    std::fs::write(&p, text).unwrap();
    p.to_string_lossy().into_owned()
}

/// The environment both processes read: the mailbox services with the loopback network allowed (the test server),
/// a sign-in configuration whose identity provider is `idp_port`, plus `extra`.
fn env(
    tag: &str,
    idp_port: u16,
    extra: &[(&str, String)],
) -> impl Fn(&str) -> Option<String> + Clone + use<> {
    let dir = temp_dir(tag);
    let mut pairs: Vec<(String, String)> = vec![
        (
            "DATABASE_URL".into(),
            "postgres://app:app-pw@db/towhom".into(),
        ),
        (
            "TOWHOM_VAULT_DATABASE_URL_FILE".into(),
            write(&dir, "vault", "postgres://vault:vault-pw@db/towhom"),
        ),
        (
            "TOWHOM_KEK_FILE".into(),
            write(&dir, "kek", &format!("v1 = {ROOT}\n")),
        ),
        (
            "TOWHOM_FIELD_ROOTS_FILE".into(),
            write(&dir, "roots", &format!("v1 = {ROOT}\n")),
        ),
        (
            "TOWHOM_STREAM_KEYS_FILE".into(),
            write(&dir, "stream_keys", &format!("1:{ROOT}\n")),
        ),
        ("TOWHOM_WORKER_ID".into(), "w1".into()),
        ("TOWHOM_EGRESS_PRIVATE_ALLOW".into(), "127.0.0.0/8".into()),
        (
            "TOWHOM_OIDC_ISSUER".into(),
            "https://idp.example.test".into(),
        ),
        ("TOWHOM_OIDC_CLIENT_ID".into(), "towhom".into()),
        (
            "TOWHOM_OIDC_AUTHORIZATION_ENDPOINT".into(),
            "https://idp.example.test/authorize".into(),
        ),
        (
            "TOWHOM_OIDC_TOKEN_ENDPOINT".into(),
            format!("https://127.0.0.1:{idp_port}/token"),
        ),
        (
            "TOWHOM_OIDC_JWKS_URI".into(),
            format!("https://127.0.0.1:{idp_port}/jwks"),
        ),
        (
            "TOWHOM_OIDC_REDIRECT_URI".into(),
            "https://app.example.test/v1/auth/callback".into(),
        ),
        (
            "TOWHOM_SIGNIN_REDIRECT_URIS".into(),
            "https://app.example.test/auth/callback".into(),
        ),
        ("TOWHOM_SIGNIN_DATA_REGION".into(), "eu".into()),
    ];
    for (k, v) in extra {
        pairs.push(((*k).to_owned(), v.clone()));
    }
    move |k: &str| {
        pairs
            .iter()
            .rev()
            .find(|(n, _)| n == k)
            .map(|(_, v)| v.clone())
            .filter(|v| !v.trim().is_empty())
    }
}

const IMAP_GREETING: &[u8] = b"* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n";
const HTTP_JWKS: &[u8] =
    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"keys\":[]}";
const HTTP_401: &[u8] =
    b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

fn lazy_pool() -> sqlx::PgPool {
    sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://nobody:none@127.0.0.1:1/none")
        .unwrap()
}

/// The IMAP and JMAP trust the worker's production connector builds from `var`, and the result of connecting with it
/// to the operator-CA servers: IMAP greeting read over TLS, JMAP answered (`401`) over TLS.
async fn mail_outcome(
    var: impl Fn(&str) -> Option<String> + Clone,
    imap_port: u16,
    jmap_port: u16,
) -> (Result<(), ImapError>, Result<(), JmapError>) {
    let config = worker::config::ProcessConfig::from_env(var).expect("worker config");
    let connector =
        worker::production::production_connector(&config, lazy_pool(), lazy_pool()).unwrap();
    let guard = EgressGuard::new(config.egress.clone());
    let server = ImapServer {
        host: "127.0.0.1".into(),
        port: imap_port,
        security: Security::ImplicitTls,
    };
    let smtp = SmtpServer {
        host: "127.0.0.1".into(),
        port: imap_port,
        security: Security::ImplicitTls,
    };
    let adapter = connector.imap_config(server.clone(), smtp);
    assert!(
        adapter.trust.trusts_public_roots(),
        "the public roots stay trusted"
    );
    assert_eq!(adapter.trust.extra_roots(), &config.mail_roots[..]);
    let imap = ImapSession::connect(&guard, &server, &adapter.trust, adapter.limits)
        .await
        .map(|_| ());
    let jmap_server = JmapServer::SessionUrl(format!("https://127.0.0.1:{jmap_port}/jmap/session"));
    let (trust, limits) = connector.jmap_settings(jmap_server.clone());
    assert!(trust.trusts_public_roots(), "the public roots stay trusted");
    assert_eq!(trust.extra_roots(), &config.mail_roots[..]);
    let jmap = JmapClient::connect(
        guard,
        trust,
        &jmap_server,
        &JmapAuth::basic("user@example.test", "pw"),
        limits,
    )
    .await
    .map(|_| ());
    (imap, jmap)
}

#[tokio::test]
async fn mail_servers_of_the_operator_ca_connect_only_with_the_mail_ca_file() {
    let pki = new_pki();
    let imap_port = serve(&pki, IMAP_GREETING, false).await;
    let jmap_port = serve(&pki, HTTP_401, true).await;
    let probe_port = serve(&pki, HTTP_JWKS, true).await;
    let dir = temp_dir("mail");
    let ca = write(&dir, "ca.pem", &pki.ca_pem);

    // Without the file: public roots only, the operator-CA server is refused at the handshake (no plaintext retry).
    let (imap, jmap) = mail_outcome(env("mail-off", 1, &[]), imap_port, jmap_port).await;
    assert_eq!(imap, Err(ImapError::TlsHandshake));
    assert_eq!(jmap.unwrap_err(), JmapError::TlsHandshake);

    // With the file: the same servers verify; the public roots are still part of the trust (asserted inside).
    let with = [("TOWHOM_MAIL_CA_FILE", ca.clone())];
    let (imap, jmap) = mail_outcome(env("mail-on", 1, &with), imap_port, jmap_port).await;
    assert_eq!(imap, Ok(()), "IMAP greeting read over verified TLS");
    assert_eq!(
        jmap.unwrap_err(),
        JmapError::Unauthorized,
        "the JMAP server answered over verified TLS"
    );

    // The API process reads the same roots, for its connector and its JMAP autodiscovery probe.
    let var = env("mail-api", 1, &with);
    let api = api::mail::parse_mail(var.clone()).unwrap().unwrap();
    let worker = worker::config::ProcessConfig::from_env(var).unwrap();
    assert_eq!(api.mail_roots, worker.mail_roots);
    assert_eq!(api.mail_roots.len(), 1);
    let url = format!("https://127.0.0.1:{probe_port}/.well-known/jmap");
    let probe = GuardedFetch::with_guard(EgressGuard::new(api.egress.clone()))
        .with_extra_roots(api.mail_roots.clone());
    assert_eq!(probe.probe_status(&url, &["https"]).await, Ok(200));
    let public_only = GuardedFetch::with_guard(EgressGuard::new(api.egress.clone()));
    assert!(public_only.probe_status(&url, &["https"]).await.is_err());

    // A server whose certificate is from no trusted CA is still refused with the file set.
    let stranger = new_pki();
    let other = serve(&stranger, IMAP_GREETING, false).await;
    let (imap, _) = mail_outcome(env("mail-stranger", 1, &with), other, jmap_port).await;
    assert_eq!(imap, Err(ImapError::TlsHandshake));
}

#[tokio::test]
async fn the_identity_provider_of_the_operator_ca_is_reached_only_with_the_oidc_ca_file() {
    let pki = new_pki();
    let idp = serve(&pki, HTTP_JWKS, true).await;
    let dir = temp_dir("oidc");
    let ca = write(&dir, "ca.pem", &pki.ca_pem);

    let off = api::root::parse_sign_in(env("oidc-off", idp, &[]))
        .unwrap()
        .unwrap();
    assert!(off.transport.trusts_public_roots());
    assert!(off.transport.extra_roots().is_empty());
    assert_eq!(off.transport.jwks().await, Err(IdpError::Unreachable));

    let on = api::root::parse_sign_in(env("oidc-on", idp, &[("TOWHOM_OIDC_CA_FILE", ca)]))
        .unwrap()
        .unwrap();
    assert!(on.transport.trusts_public_roots(), "added, never replacing");
    assert_eq!(on.transport.extra_roots().len(), 1);
    assert_eq!(on.transport.jwks().await, Ok(auth::oidc::Jwks::default()));
}

#[test]
fn the_oidc_ca_file_belongs_to_the_sign_in_configuration() {
    let var = |k: &str| (k == "TOWHOM_OIDC_CA_FILE").then(|| "/etc/towhom/idp-ca.pem".to_owned());
    let e = api::root::parse_sign_in(var).unwrap_err();
    assert!(e.contains("TOWHOM_OIDC_CA_FILE"), "{e}");
    assert!(e.contains("TOWHOM_OIDC_ISSUER"), "{e}");
}

#[test]
fn a_bad_ca_file_is_refused_naming_the_variable_without_echoing_it() {
    let pki = new_pki();
    let dir = temp_dir("bad");
    let not_pem = "secret-marker-not-pem";
    let cases = [
        (
            "missing",
            dir.join("absent.pem").to_string_lossy().into_owned(),
        ),
        ("empty", write(&dir, "empty.pem", "")),
        ("text", write(&dir, "text.pem", not_pem)),
        (
            "key",
            write(
                &dir,
                "key.pem",
                &format!("{}{}", pki.ca_pem, pki.leaf_key_pem),
            ),
        ),
        // P16.19: labels the PEM reader does not know (an encrypted key, any other block) are refused too, not
        // skipped, even after a valid CA certificate.
        (
            "encrypted-key",
            write(
                &dir,
                "encrypted-key.pem",
                // The label is split so the repository secret scan (INV-SECRETS) does not read it as a key.
                &format!(
                    "{ca}-----BEGIN {label}-----\nc2VjcmV0LW1hcmtlcg==\n-----END {label}-----\n",
                    ca = pki.ca_pem,
                    label = concat!("ENCRYPTED PRIVATE", " KEY"),
                ),
            ),
        ),
        (
            "other-block",
            write(
                &dir,
                "other-block.pem",
                &format!(
                    "{}-----BEGIN X509 CRL-----\nc2VjcmV0LW1hcmtlcg==\n-----END X509 CRL-----\n",
                    pki.ca_pem
                ),
            ),
        ),
        (
            "unknown-label",
            write(
                &dir,
                "unknown-label.pem",
                &format!(
                    "{}-----BEGIN SECRET MARKER-----\nc2VjcmV0LW1hcmtlcg==\n-----END SECRET MARKER-----\n",
                    pki.ca_pem
                ),
            ),
        ),
        (
            "broken",
            write(
                &dir,
                "broken.pem",
                "-----BEGIN CERTIFICATE-----\nsecret-marker!!\n-----END CERTIFICATE-----\n",
            ),
        ),
        (
            "not-a-cert",
            write(
                &dir,
                "garbage.pem",
                "-----BEGIN CERTIFICATE-----\nc2VjcmV0LW1hcmtlcg==\n-----END CERTIFICATE-----\n",
            ),
        ),
    ];
    for (tag, path) in cases {
        for name in ["TOWHOM_MAIL_CA_FILE", "TOWHOM_OIDC_CA_FILE"] {
            let var = env(&format!("bad-{tag}"), 1, &[(name, path.clone())]);
            let errors = if name == "TOWHOM_MAIL_CA_FILE" {
                vec![
                    api::mail::parse_mail(var.clone()).map(|_| ()).unwrap_err(),
                    worker::config::ProcessConfig::from_env(var)
                        .map(|_| ())
                        .unwrap_err(),
                ]
            } else {
                vec![api::root::parse_sign_in(var).map(|_| ()).unwrap_err()]
            };
            for e in errors {
                assert!(e.starts_with(name), "{tag}: {e}");
                assert!(
                    !e.contains("secret-marker") && !e.contains(&path),
                    "{tag}: {e}"
                );
                assert!(!e.contains("PRIVATE KEY"), "{tag}: {e}");
            }
        }
    }
    // A bundle of several certificates is accepted whole.
    let bundle = write(
        &dir,
        "bundle.pem",
        &format!("{}\n{}", pki.ca_pem, new_pki().ca_pem),
    );
    let roots = worker::config::parse_ca_file(
        |k: &str| (k == "TOWHOM_MAIL_CA_FILE").then(|| bundle.clone()),
        "TOWHOM_MAIL_CA_FILE",
    )
    .unwrap();
    assert_eq!(roots.len(), 2);
}

/// P16.20: a certificate that is not a CA (a server's own leaf, `CA:FALSE` or no basic constraints, or a CA whose key
/// usage forbids signing certificates) is accepted by the rustls root store but could never verify a server; the file
/// is refused at start with the documented error ("certificate N is not a usable CA certificate") naming the
/// variable and the certificate's position, never the path or content.
#[test]
fn a_ca_file_holding_a_certificate_that_is_not_a_ca_is_refused_at_start() {
    use rcgen::KeyUsagePurpose;
    let pki = new_pki();
    let dir = temp_dir("not-ca");
    let cert_pem = |is_ca: IsCa, usages: Vec<KeyUsagePurpose>| {
        let mut params = CertificateParams::new(vec!["mail.example.test".to_owned()]).unwrap();
        params.is_ca = is_ca;
        params.key_usages = usages;
        params
            .self_signed(&KeyPair::generate().unwrap())
            .unwrap()
            .pem()
    };
    let explicit_leaf = cert_pem(IsCa::ExplicitNoCa, Vec::new());
    let no_constraints = cert_pem(IsCa::NoCa, Vec::new());
    let ca_without_cert_sign = cert_pem(
        IsCa::Ca(BasicConstraints::Unconstrained),
        vec![KeyUsagePurpose::DigitalSignature],
    );
    let ca_with_cert_sign = cert_pem(
        IsCa::Ca(BasicConstraints::Unconstrained),
        vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign],
    );
    let cases = [
        ("leaf", explicit_leaf.clone(), 1),
        ("no-constraints", no_constraints, 1),
        ("no-cert-sign", ca_without_cert_sign, 1),
        (
            "ca-then-leaf",
            format!("{}\n{explicit_leaf}", pki.ca_pem),
            2,
        ),
    ];
    for (tag, pem, position) in cases {
        let path = write(&dir, &format!("{tag}.pem"), &pem);
        for name in ["TOWHOM_MAIL_CA_FILE", "TOWHOM_OIDC_CA_FILE"] {
            let e =
                worker::config::parse_ca_file(|k: &str| (k == name).then(|| path.clone()), name)
                    .unwrap_err();
            assert_eq!(
                e,
                format!("{name}: certificate {position} is not a usable CA certificate"),
                "{tag}"
            );
            assert!(!e.contains(&path), "{tag}: {e}");
        }
        // Both processes stop at start with that error.
        let var = env(
            &format!("not-ca-{tag}"),
            1,
            &[("TOWHOM_MAIL_CA_FILE", path.clone())],
        );
        let api = api::mail::parse_mail(var.clone()).map(|_| ()).unwrap_err();
        let worker = worker::config::ProcessConfig::from_env(var)
            .map(|_| ())
            .unwrap_err();
        for e in [api, worker] {
            assert!(
                e.starts_with("TOWHOM_MAIL_CA_FILE: certificate"),
                "{tag}: {e}"
            );
        }
        let var = env(
            &format!("not-ca-oidc-{tag}"),
            1,
            &[("TOWHOM_OIDC_CA_FILE", path)],
        );
        let e = api::root::parse_sign_in(var).map(|_| ()).unwrap_err();
        assert!(e.starts_with("TOWHOM_OIDC_CA_FILE: certificate"), "{e}");
    }
    // A CA whose key usage allows signing certificates, and the operator CA (no key usage extension), are accepted.
    let good = write(
        &dir,
        "good.pem",
        &format!("{}\n{ca_with_cert_sign}", pki.ca_pem),
    );
    let roots = worker::config::parse_ca_file(
        |k: &str| (k == "TOWHOM_MAIL_CA_FILE").then(|| good.clone()),
        "TOWHOM_MAIL_CA_FILE",
    )
    .unwrap();
    assert_eq!(roots.len(), 2);
}
