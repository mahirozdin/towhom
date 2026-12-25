// SPDX-License-Identifier: AGPL-3.0-only
//! P5.07 acceptance, login leg (no database): the backend as OIDC relying party (blueprint §14.3; threat model
//! "OAuth CSRF / token substitution"). Expected values come from RFC 7636 (PKCE, Appendix B vector), RFC 6749 /
//! RFC 9700 (state), OIDC Core §3.1.3.7 (ID-token validation) and RFC 9207 (`iss`), never from the code.
//!
//! * CSRF: a callback with a missing, foreign or replayed `state` is refused before anything else.
//! * Substitution: an ID token for another client, another issuer, another login's nonce, signed by another key,
//!   with `alg: none` or an HMAC algorithm, or expired / not yet valid is refused; an RFC 9207 `iss` naming
//!   another issuer is refused (mix-up).
//! * Step-up: a re-authentication must be fresh and prove the session's own identity.
//! * Accepted: RS256, ES256 and EdDSA tokens from the provider's JWKS.

use auth::oidc::{self, Callback, Jwks, LoginPurpose, OidcError, OidcProvider};
use auth::pkce;
use auth::secret::Secret;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use ring::rand::SystemRandom;
use ring::signature::{self, EcdsaKeyPair, Ed25519KeyPair, KeyPair, RsaKeyPair};
use serde_json::{Value, json};

const ISSUER: &str = "https://id.example.test";
const CLIENT: &str = "towhom-backend";
const REDIRECT: &str = "https://api.towhom.test/v1/auth/callback";
const NOW: i64 = 1_796_000_000;

/// Throwaway RSA-2048 test key (PKCS#1 RSAPrivateKey DER, generated for this test only).
const RSA_PKCS1_DER: &[&str] = &[
    "MIIEogIBAAKCAQEAgbF0sXKD4oLHugnBFjlrTyYGvBwH9Fs+vTwhGP1Vd25B0mPp6Z97k3TvDZ0YCudu5nXBT5LdkixAkfVq",
    "9/QlGywDIiIoc15RPwX27Y9Qoa4lZX9VvRGuVs87/Dajzslld75MtcPNA45BECzZfRclCddifgxy9CFWWWQX8nEyv9Q6wj8n",
    "ZESzZbWM2a+9+s/od6bZOuVA5EVpSuzWy3v3f1joBZ931/zUIXK78hYB7+OEyxmyMs7dd38MYRExyYGkV6A/B9OIlxTZiFig",
    "BbwH9VpjzeZ1I/bSRDnqY3JM4Wu+0Wt/+G0mgOkg1r55Eo+t/kpqpuNAX2/7vJ/kfIaqPwIDAQABAoIBAAYSb9s1ov/COGWj",
    "uprhb1O8/QhmQOfA3zbEOkHNl+hyjLmz8dSn9y+ChFqyey4E2IgJBVbwvQJF+MlHSzh2rBy8j8eo/78psEtvamMu7YspoxiV",
    "wJw3LV66bx2HgAiDcgZhg309wJB6Yt4bVhy+2P4VS8gzqazNDsTlTyBhCmDkFsLetXCtcxp/kQGcONJyTbp6N5GQV9aQ1o3J",
    "zOoILyvqSbrif1a6An6OvhOG6csiGTOqVPWiCDLS01FG71Lq0x+nrMLj58ks8JrbG+SrtrC1+6XWSLch19x1Py+Sjzg08VIs",
    "02dUufjNd5WyvF78qH1UFOlhOPDauuIca5ScKcECgYEAt14Mg4LmbgqfFvzrt8P//yAA7ufNYpNHNqBLGzk2rpBWh1taFAfv",
    "sAbmVigyxlNsagXkamHWTfUUVAyN+yb2FKTbTFvCojXddWb6hs8HPvlwxxfwIMhjqiwSA5NdDJUsZQ0SqDv4ELWJNkUedj90",
    "8uWrNQJCc/Yvydeh2ZM3TB8CgYEAtRCyp++zOVFoxD8rce0E55SrgGIQGnqnKtrhzmK0pp7Y+AacwNl6XTU6Kc5BPCndgSJp",
    "7iD72zkTzIpHJa695VDrWRSioO3S3270zJzjgVXaSUPcB6XsLhqteshC9kG4rHeMd5u9pYFVQprGonuUsqSL//wqdr820RHo",
    "2T0K3eECgYBUOz6yVro1SGnGLI63TrDU6EWleRPuuUrYPA/kRIbq72DgMsWROAgRq0m5wCN62S2PEn/XonPIQdGBvnamLUKT",
    "PxuB2xDwZKADYzeoH4frlLgKrONgm8y0iiQIQnRW6FuJW9T7NPkB6/JI3L1egk3dmkToR85w6GERbh1qDecz7wKBgAMEWDW8",
    "JLxbwuciNlMbo+1H6OOmvqXyTT7FjuWld2UfWHYphgsglI1hCasQqL2b5Pj13dX97rRkaxQJac4S708W3hUJ5vvPeqgGbUXL",
    "h27sQ0rdOplWBm1uPF3DYHpB9hXJmCmWCr7rPMRzV8P1UzD21O5bAUohPYSWS87y2W+BAoGAC1X5wtiAaCF65EznRlBEyx9s",
    "wP9TD5ZyI3WDpf8R85OxV+/mbzu4TlAIZMJ1rxxuRn6+BUp28HJ4ljo0xZyPhdSEJPBqTThneT8/qeyA95fqgV+UncA8CMqj",
    "rcwWecOO05ibjaAsS1pgDTXRusrQGeXe8xyWqBD4iZMwTcihzF8=",
];

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

enum Key {
    Rsa(RsaKeyPair),
    Ec(EcdsaKeyPair),
    Ed(Ed25519KeyPair),
}

impl Key {
    fn rsa() -> Self {
        let der = STANDARD.decode(RSA_PKCS1_DER.concat()).expect("rsa der");
        Key::Rsa(RsaKeyPair::from_der(&der).expect("rsa key"))
    }
    fn ec() -> Self {
        let rng = SystemRandom::new();
        let alg = &signature::ECDSA_P256_SHA256_FIXED_SIGNING;
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(alg, &rng).expect("ec gen");
        Key::Ec(EcdsaKeyPair::from_pkcs8(alg, pkcs8.as_ref(), &rng).expect("ec key"))
    }
    fn ed() -> Self {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).expect("ed gen");
        Key::Ed(Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("ed key"))
    }
    fn alg(&self) -> &'static str {
        match self {
            Key::Rsa(_) => "RS256",
            Key::Ec(_) => "ES256",
            Key::Ed(_) => "EdDSA",
        }
    }
    fn jwk(&self, kid: &str) -> Value {
        match self {
            Key::Rsa(k) => {
                let c: signature::RsaPublicKeyComponents<Vec<u8>> = k.public().into();
                json!({"kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256", "n": b64(&c.n), "e": b64(&c.e)})
            }
            Key::Ec(k) => {
                let p = k.public_key().as_ref();
                json!({"kty": "EC", "crv": "P-256", "kid": kid, "x": b64(&p[1..33]), "y": b64(&p[33..65])})
            }
            Key::Ed(k) => {
                json!({"kty": "OKP", "crv": "Ed25519", "kid": kid, "x": b64(k.public_key().as_ref())})
            }
        }
    }
    fn sign(&self, msg: &[u8]) -> Vec<u8> {
        let rng = SystemRandom::new();
        match self {
            Key::Rsa(k) => {
                let mut sig = vec![0; k.public().modulus_len()];
                k.sign(&signature::RSA_PKCS1_SHA256, &rng, msg, &mut sig)
                    .expect("rsa sign");
                sig
            }
            Key::Ec(k) => k.sign(&rng, msg).expect("ec sign").as_ref().to_vec(),
            Key::Ed(k) => k.sign(msg).as_ref().to_vec(),
        }
    }
}

fn jws(key: &Key, header: Value, claims: &Value) -> String {
    let h = b64(header.to_string().as_bytes());
    let p = b64(claims.to_string().as_bytes());
    let sig = key.sign(format!("{h}.{p}").as_bytes());
    format!("{h}.{p}.{}", b64(&sig))
}

fn token(key: &Key, kid: &str, claims: &Value) -> String {
    jws(
        key,
        json!({"alg": key.alg(), "typ": "JWT", "kid": kid}),
        claims,
    )
}

fn jwks(keys: &[(&Key, &str)]) -> Jwks {
    let doc = json!({"keys": keys.iter().map(|(k, kid)| k.jwk(kid)).collect::<Vec<_>>()});
    Jwks::from_json(&doc.to_string()).expect("jwks")
}

fn provider(iss_param: bool) -> OidcProvider {
    OidcProvider::new(
        ISSUER,
        CLIENT,
        "https://id.example.test/authorize",
        REDIRECT,
        iss_param,
    )
    .expect("provider")
}

fn query_param(url: &str, name: &str) -> Option<String> {
    let q = url.split_once('?')?.1;
    q.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == name).then(|| v.replace("%3A", ":").replace("%2F", "/"))
    })
}

/// A started login and the values the provider would see.
struct Started {
    url: String,
    pending: oidc::PendingLogin,
    state: String,
    nonce: String,
}

fn start(purpose: LoginPurpose) -> Started {
    let (url, pending) = oidc::begin(&provider(false), purpose, NOW).expect("begin");
    let state = query_param(&url, "state").expect("state");
    let nonce = query_param(&url, "nonce").expect("nonce");
    Started {
        url,
        pending,
        state,
        nonce,
    }
}

fn claims(nonce: &str) -> Value {
    json!({"iss": ISSUER, "sub": "user-1", "aud": CLIENT, "exp": NOW + 300, "iat": NOW, "nonce": nonce,
           "auth_time": NOW - 5})
}

fn complete(s: Started) -> oidc::CodeExchange {
    let state = s.state.clone();
    s.pending
        .complete(
            Callback {
                state: Some(&state),
                code: Some("idp-code"),
                iss: None,
                error: None,
            },
            NOW + 5,
        )
        .expect("callback")
}

#[test]
fn pkce_s256_matches_rfc7636_appendix_b() {
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    assert_eq!(
        pkce::challenge_s256(verifier),
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    );
    assert!(pkce::verify_s256(
        verifier,
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    ));
    assert!(!pkce::verify_s256(
        "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXj",
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    ));
    // plain (verifier == challenge) never passes; malformed verifiers never pass.
    assert!(!pkce::verify_s256(verifier, verifier));
    assert!(!pkce::is_valid_verifier("short"));
    assert!(!pkce::is_valid_verifier(&"a".repeat(129)));
    assert!(!pkce::is_valid_verifier(&format!("{}é", "a".repeat(43))));
    assert!(pkce::is_valid_verifier(&"a~.-_".repeat(9)));
    let v = pkce::generate_verifier().expect("rng");
    assert!(pkce::is_valid_verifier(v.expose()));
}

#[test]
fn secrets_are_redacted_and_distinct() {
    let a = Secret::generate("twa_").expect("rng");
    let b = Secret::generate("twa_").expect("rng");
    assert_ne!(a.expose(), b.expose());
    assert_eq!(a.expose().len(), 4 + 43);
    assert_eq!(format!("{a:?}"), "Secret(<redacted>)");
    assert!(!format!("{a:?}").contains(&a.expose()[4..]));
    assert_ne!(a.hash(), b.hash());
}

#[test]
fn authorization_url_carries_pkce_state_nonce_and_exact_redirect() {
    let s = start(LoginPurpose::SignIn);
    assert!(s.url.starts_with("https://id.example.test/authorize?"));
    assert_eq!(
        query_param(&s.url, "response_type").as_deref(),
        Some("code")
    );
    assert_eq!(query_param(&s.url, "client_id").as_deref(), Some(CLIENT));
    assert_eq!(
        query_param(&s.url, "redirect_uri").as_deref(),
        Some(REDIRECT)
    );
    assert_eq!(query_param(&s.url, "scope").as_deref(), Some("openid"));
    assert_eq!(
        query_param(&s.url, "code_challenge_method").as_deref(),
        Some("S256")
    );
    assert_eq!(
        query_param(&s.url, "code_challenge").map(|c| c.len()),
        Some(43)
    );
    assert_eq!(query_param(&s.url, "prompt"), None);
    assert!(s.state.len() >= 43 && s.nonce.len() >= 43 && s.state != s.nonce);
    // The token request sends the verifier whose S256 is the challenge, and the same exact redirect URI.
    let challenge = query_param(&s.url, "code_challenge").expect("challenge");
    let form = complete(s).token_request_form();
    let verifier = form
        .split('&')
        .find_map(|kv| kv.strip_prefix("code_verifier="))
        .expect("verifier");
    assert!(pkce::verify_s256(verifier, &challenge));
    assert!(form.contains("grant_type=authorization_code"));
    assert!(form.contains("redirect_uri=https%3A%2F%2Fapi.towhom.test%2Fv1%2Fauth%2Fcallback"));
    // Two logins never share state, nonce or challenge.
    let (a, b) = (start(LoginPurpose::SignIn), start(LoginPurpose::SignIn));
    assert_ne!(a.state, b.state);
    assert_ne!(a.nonce, b.nonce);
    assert_ne!(
        query_param(&a.url, "code_challenge"),
        query_param(&b.url, "code_challenge")
    );
    // Step-up forces a fresh authentication.
    let up = start(LoginPurpose::StepUp {
        subject: "user-1".into(),
    });
    assert_eq!(query_param(&up.url, "prompt").as_deref(), Some("login"));
    assert_eq!(query_param(&up.url, "max_age").as_deref(), Some("0"));
}

#[test]
fn provider_configuration_requires_https() {
    for (iss, auth, redirect) in [
        (
            "http://id.example.test",
            "https://id.example.test/a",
            REDIRECT,
        ),
        (ISSUER, "http://id.example.test/a", REDIRECT),
        (
            ISSUER,
            "https://id.example.test/a",
            "http://api.towhom.test/cb",
        ),
        (
            ISSUER,
            "https://id.example.test/a",
            "https://api.towhom.test/cb#frag",
        ),
        (
            "https://id.example.test?x=1",
            "https://id.example.test/a",
            REDIRECT,
        ),
    ] {
        assert!(
            matches!(
                OidcProvider::new(iss, CLIENT, auth, redirect, false),
                Err(OidcError::Config(_))
            ),
            "{iss} {auth} {redirect}"
        );
    }
    assert!(matches!(
        OidcProvider::new(ISSUER, "", "https://id.example.test/a", REDIRECT, false),
        Err(OidcError::Config(_))
    ));
}

#[test]
fn csrf_callback_state_must_be_this_logins() {
    let cb = |state: Option<&'static str>| Callback {
        state,
        code: Some("idp-code"),
        iss: None,
        error: None,
    };
    // Missing state.
    assert_eq!(
        start(LoginPurpose::SignIn)
            .pending
            .complete(cb(None), NOW)
            .unwrap_err(),
        OidcError::StateMismatch
    );
    // A forged state.
    assert_eq!(
        start(LoginPurpose::SignIn)
            .pending
            .complete(cb(Some("forged-state")), NOW)
            .unwrap_err(),
        OidcError::StateMismatch
    );
    // Another login's state (login CSRF: the attacker's own callback injected into the victim's browser).
    let attacker = start(LoginPurpose::SignIn);
    let victim = start(LoginPurpose::SignIn);
    let err = victim
        .pending
        .complete(
            Callback {
                state: Some(&attacker.state),
                code: Some("attacker-code"),
                iss: None,
                error: None,
            },
            NOW,
        )
        .unwrap_err();
    assert_eq!(err, OidcError::StateMismatch);
    // A forged callback that also carries an error is still a state mismatch (nothing else is evaluated).
    let s = start(LoginPurpose::SignIn);
    let err = s.pending.complete(
        Callback {
            state: Some("x"),
            code: None,
            iss: None,
            error: Some("access_denied"),
        },
        NOW,
    );
    assert_eq!(err.unwrap_err(), OidcError::StateMismatch);
    // A stale login.
    let s = start(LoginPurpose::SignIn);
    let state = s.state.clone();
    let err = s.pending.complete(
        Callback {
            state: Some(&state),
            code: Some("c"),
            iss: None,
            error: None,
        },
        NOW + 601,
    );
    assert_eq!(err.unwrap_err(), OidcError::LoginExpired);
    // No code; provider refusal (sanitized).
    let s = start(LoginPurpose::SignIn);
    let state = s.state.clone();
    assert_eq!(
        s.pending
            .complete(
                Callback {
                    state: Some(&state),
                    code: None,
                    iss: None,
                    error: None
                },
                NOW
            )
            .unwrap_err(),
        OidcError::MissingCode
    );
    let s = start(LoginPurpose::SignIn);
    let state = s.state.clone();
    let err = s.pending.complete(
        Callback {
            state: Some(&state),
            code: None,
            iss: None,
            error: Some("access_denied<script>"),
        },
        NOW,
    );
    assert_eq!(
        err.unwrap_err(),
        OidcError::ProviderDenied("access_deniedscript".into())
    );
}

#[test]
fn mix_up_rfc9207_iss_must_name_this_provider() {
    let (_, pending) = oidc::begin(&provider(true), LoginPurpose::SignIn, NOW).expect("begin");
    let state = pending.state().expose().to_owned();
    let cb = |iss| Callback {
        state: Some(&state),
        code: Some("c"),
        iss,
        error: None,
    };
    assert_eq!(
        pending
            .complete(cb(Some("https://evil.example.test")), NOW)
            .unwrap_err(),
        OidcError::CallbackIssuerMismatch
    );
    let (_, pending) = oidc::begin(&provider(true), LoginPurpose::SignIn, NOW).expect("begin");
    let state = pending.state().expose().to_owned();
    // Supported by the provider but missing: refused.
    let err = pending.complete(
        Callback {
            state: Some(&state),
            code: Some("c"),
            iss: None,
            error: None,
        },
        NOW,
    );
    assert_eq!(err.unwrap_err(), OidcError::CallbackIssuerMismatch);
    let (_, pending) = oidc::begin(&provider(true), LoginPurpose::SignIn, NOW).expect("begin");
    let state = pending.state().expose().to_owned();
    assert!(
        pending
            .complete(
                Callback {
                    state: Some(&state),
                    code: Some("c"),
                    iss: Some(ISSUER),
                    error: None
                },
                NOW
            )
            .is_ok()
    );
}

#[test]
fn valid_id_tokens_of_each_algorithm_are_accepted() {
    for key in [Key::rsa(), Key::ec(), Key::ed()] {
        let s = start(LoginPurpose::SignIn);
        let t = token(&key, "k1", &claims(&s.nonce));
        let id = complete(s)
            .verify_id_token(&t, &jwks(&[(&key, "k1")]), NOW + 10)
            .unwrap_or_else(|e| panic!("{}: {e:?}", key.alg()));
        assert_eq!(id.issuer, ISSUER);
        assert_eq!(id.subject, "user-1");
        assert_eq!(id.authenticated_at, NOW - 5);
    }
    // Multi-audience token with azp = this client.
    let key = Key::ed();
    let s = start(LoginPurpose::SignIn);
    let mut c = claims(&s.nonce);
    c["aud"] = json!([CLIENT, "other-api"]);
    c["azp"] = json!(CLIENT);
    assert!(
        complete(s)
            .verify_id_token(&token(&key, "k1", &c), &jwks(&[(&key, "k1")]), NOW)
            .is_ok()
    );
}

/// Runs one tampered token through a fresh login; returns the refusal.
fn refused(edit: impl FnOnce(&mut Value), key: &Key, keyset: &Jwks) -> OidcError {
    let s = start(LoginPurpose::SignIn);
    let mut c = claims(&s.nonce);
    edit(&mut c);
    complete(s)
        .verify_id_token(&token(key, "k1", &c), keyset, NOW + 10)
        .unwrap_err()
}

#[test]
fn substituted_or_invalid_id_tokens_are_refused() {
    let key = Key::ec();
    let set = jwks(&[(&key, "k1")]);
    assert_eq!(
        refused(
            |c| c["iss"] = json!("https://evil.example.test"),
            &key,
            &set
        ),
        OidcError::Issuer
    );
    assert_eq!(
        refused(|c| c["iss"] = json!("https://id.example.test/"), &key, &set),
        OidcError::Issuer
    );
    assert_eq!(
        refused(
            |c| {
                c.as_object_mut().unwrap().remove("iss");
            },
            &key,
            &set
        ),
        OidcError::Issuer
    );
    // A token minted for another client (substitution across relying parties).
    assert_eq!(
        refused(|c| c["aud"] = json!("another-client"), &key, &set),
        OidcError::Audience
    );
    assert_eq!(
        refused(
            |c| {
                c.as_object_mut().unwrap().remove("aud");
            },
            &key,
            &set
        ),
        OidcError::Audience
    );
    assert_eq!(
        refused(|c| c["aud"] = json!([CLIENT, "x"]), &key, &set),
        OidcError::AuthorizedParty
    );
    assert_eq!(
        refused(|c| c["azp"] = json!("another-client"), &key, &set),
        OidcError::AuthorizedParty
    );
    assert_eq!(
        refused(|c| c["exp"] = json!(NOW - 61), &key, &set),
        OidcError::Expired
    );
    assert_eq!(
        refused(
            |c| {
                c.as_object_mut().unwrap().remove("exp");
            },
            &key,
            &set
        ),
        OidcError::Expired
    );
    assert_eq!(
        refused(|c| c["iat"] = json!(NOW + 600), &key, &set),
        OidcError::NotYetValid
    );
    assert_eq!(
        refused(|c| c["nbf"] = json!(NOW + 600), &key, &set),
        OidcError::NotYetValid
    );
    assert_eq!(
        refused(|c| c["sub"] = json!(""), &key, &set),
        OidcError::Subject
    );
    assert_eq!(
        refused(|c| c["sub"] = json!("x".repeat(256)), &key, &set),
        OidcError::Subject
    );
    assert_eq!(
        refused(
            |c| {
                c.as_object_mut().unwrap().remove("nonce");
            },
            &key,
            &set
        ),
        OidcError::Nonce
    );
    // Another login's nonce: a token captured from (or injected into) a different login.
    let other = start(LoginPurpose::SignIn);
    let other_nonce = other.nonce.clone();
    assert_eq!(
        refused(|c| c["nonce"] = json!(other_nonce), &key, &set),
        OidcError::Nonce
    );
}

#[test]
fn forged_signatures_and_algorithms_are_refused() {
    let key = Key::ec();
    let set = jwks(&[(&key, "k1")]);
    let s = start(LoginPurpose::SignIn);
    let c = claims(&s.nonce);
    let ex = complete(s);
    // Signed by an attacker's key that claims the provider's kid.
    let attacker = Key::ec();
    assert_eq!(
        ex.verify_id_token(&token(&attacker, "k1", &c), &set, NOW)
            .unwrap_err(),
        OidcError::BadSignature
    );
    let check = |make: &dyn Fn(&Value) -> String| {
        let s = start(LoginPurpose::SignIn);
        let c = claims(&s.nonce);
        complete(s)
            .verify_id_token(&make(&c), &set, NOW)
            .unwrap_err()
    };
    // alg none, unsigned.
    assert_eq!(
        check(&|c| format!(
            "{}.{}.",
            b64(br#"{"alg":"none"}"#),
            b64(c.to_string().as_bytes())
        )),
        OidcError::UnsupportedAlgorithm
    );
    // HS256 (an attacker "signing" with the public key as HMAC secret).
    assert_eq!(
        check(&|c| jws(&key, json!({"alg": "HS256", "kid": "k1"}), c)),
        OidcError::UnsupportedAlgorithm
    );
    // Algorithm confusion: an ES256 key under an RS256 header.
    assert_eq!(
        check(&|c| jws(&key, json!({"alg": "RS256", "kid": "k1"}), c)),
        OidcError::UnknownKey
    );
    // Unknown kid.
    assert_eq!(check(&|c| token(&key, "k2", c)), OidcError::UnknownKey);
    // crit header the verifier does not understand.
    assert_eq!(
        check(&|c| jws(
            &key,
            json!({"alg": "ES256", "kid": "k1", "crit": ["exp"]}),
            c
        )),
        OidcError::UnsupportedAlgorithm
    );
    // Claims edited after signing.
    assert_eq!(
        check(&|c| {
            let t = token(&key, "k1", c);
            let mut parts: Vec<String> = t.split('.').map(str::to_owned).collect();
            let mut forged = c.clone();
            forged["sub"] = json!("admin");
            parts[1] = b64(forged.to_string().as_bytes());
            parts.join(".")
        }),
        OidcError::BadSignature
    );
    // Not a compact JWS.
    assert_eq!(check(&|_| "a.b".into()), OidcError::Malformed);
    assert_eq!(check(&|_| "a.b.c.d".into()), OidcError::Malformed);
    assert_eq!(
        check(&|c| format!("{}==.x.y", token(&key, "k1", c))),
        OidcError::Malformed
    );
    // A JWKS key declared for encryption is not a signing key.
    let enc = Jwks::from_json(
        &json!({"keys": [{"kty": "EC", "crv": "P-256", "kid": "k1", "use": "enc",
        "x": key.jwk("k1")["x"], "y": key.jwk("k1")["y"]}]})
        .to_string(),
    )
    .expect("jwks");
    let s = start(LoginPurpose::SignIn);
    let c = claims(&s.nonce);
    assert_eq!(
        complete(s)
            .verify_id_token(&token(&key, "k1", &c), &enc, NOW)
            .unwrap_err(),
        OidcError::UnknownKey
    );
}

#[test]
fn a_fresh_sign_in_refuses_an_old_authentication() {
    let key = Key::ed();
    let set = jwks(&[(&key, "k1")]);
    let run = |auth_time: Option<i64>| {
        let s = start(LoginPurpose::FreshSignIn);
        assert_eq!(query_param(&s.url, "prompt").as_deref(), Some("login"));
        assert_eq!(query_param(&s.url, "max_age").as_deref(), Some("0"));
        let mut c = claims(&s.nonce);
        match auth_time {
            Some(t) => c["auth_time"] = json!(t),
            None => {
                c.as_object_mut().unwrap().remove("auth_time");
            }
        }
        complete(s).verify_id_token(&token(&key, "k1", &c), &set, NOW + 10)
    };
    assert_eq!(run(Some(NOW + 3)).expect("fresh").authenticated_at, NOW + 3);
    assert_eq!(
        run(Some(NOW - 3600)).unwrap_err(),
        OidcError::AuthenticationNotFresh
    );
    // P20.15: a provider that names no authentication time has not confirmed one.
    assert_eq!(run(None).unwrap_err(), OidcError::AuthenticationNotFresh);
}

/// P20.15: an ordinary sign-in without a readable `auth_time` succeeds, but its authentication time is unknown: the
/// token's issue time says nothing about when the user typed a password.
#[test]
fn a_sign_in_without_an_authentication_time_is_never_a_recent_one() {
    let key = Key::ed();
    let set = jwks(&[(&key, "k1")]);
    let run = |auth_time: Option<serde_json::Value>| {
        let s = start(LoginPurpose::SignIn);
        let mut c = claims(&s.nonce);
        c.as_object_mut().unwrap().remove("auth_time");
        if let Some(t) = auth_time {
            c["auth_time"] = t;
        }
        complete(s)
            .verify_id_token(&token(&key, "k1", &c), &set, NOW + 10)
            .expect("signed in")
            .authenticated_at
    };
    for unreadable in [
        None,
        Some(json!(null)),
        Some(json!("yesterday")),
        Some(json!("")),
    ] {
        assert_eq!(run(unreadable.clone()), 0, "{unreadable:?}");
    }
    // A named time is kept, however old.
    assert_eq!(run(Some(json!(NOW - 3600))), NOW - 3600);
}

#[test]
fn step_up_must_be_fresh_and_the_same_identity() {
    let key = Key::ed();
    let set = jwks(&[(&key, "k1")]);
    let run = |sub: &str, auth_time: Option<i64>| {
        let s = start(LoginPurpose::StepUp {
            subject: "user-1".into(),
        });
        let mut c = claims(&s.nonce);
        c["sub"] = json!(sub);
        match auth_time {
            Some(t) => c["auth_time"] = json!(t),
            None => {
                c.as_object_mut().unwrap().remove("auth_time");
            }
        }
        complete(s).verify_id_token(&token(&key, "k1", &c), &set, NOW + 10)
    };
    let ok = run("user-1", Some(NOW + 3)).expect("fresh step-up");
    assert_eq!(ok.authenticated_at, NOW + 3);
    // An old authentication (the provider reused its session instead of re-authenticating).
    assert_eq!(
        run("user-1", Some(NOW - 3600)).unwrap_err(),
        OidcError::AuthenticationNotFresh
    );
    assert_eq!(
        run("user-1", None).unwrap_err(),
        OidcError::AuthenticationNotFresh
    );
    // Another identity re-authenticated (substitution during step-up).
    assert_eq!(
        run("user-2", Some(NOW + 3)).unwrap_err(),
        OidcError::IdentityMismatch
    );
}
