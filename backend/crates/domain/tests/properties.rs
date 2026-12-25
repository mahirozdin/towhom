// SPDX-License-Identifier: AGPL-3.0-only
//! P5.01 acceptance: property and contract tests for the domain model.
//!
//! Properties run over a deterministic SplitMix64 generator (fixed seeds, many cases) so a failure
//! reproduces exactly; the failing seed and case are in the panic message. No external crate is used
//! (the domain crate stays std-only; see tests/architecture.rs).

use std::collections::HashSet;
use std::num::NonZeroU32;

use domain::capability::{ArchiveSemantics, Capabilities, Capability, MailboxModel};
use domain::command::{
    ACTION_STATES, ActionState, Actor, Approval, IdempotencyKey, MailCommand, Mutation, Risk,
    SEND_STATES, SendState,
};
use domain::error::{
    API_ERROR_CODES, ApiErrorCode, DomainError, PROVIDER_ERROR_KINDS, ProviderErrorKind,
    RecoveryPolicy,
};
use domain::id::{
    Clock, Entropy, FolderId, IdError, MAX_UNIX_MS, MailboxAccountId, MessageId, OperationId,
    OrganizationId, ThreadId, UserId, Uuid, UuidV7Generator,
};
use domain::mail::{
    KnownThread, MessageFlags, MessageMeta, Revision, Thread, ThreadConfidence, ThreadStatus,
    ThreadingInput, Timestamp, match_thread, normalize_message_id, normalize_subject,
};
use domain::provider::{ImapKey, JmapKey, OpaqueCursor, OpaqueId, ProviderKey, ProviderValueError};

const CASES: u64 = 2_000;

/// SplitMix64: tiny, deterministic, good enough to drive property tests.
struct Rng(u64);

impl Rng {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn u128(&mut self) -> u128 {
        (u128::from(self.next_u64()) << 64) | u128::from(self.next_u64())
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next_u64() % n
    }
    fn bool(&mut self) -> bool {
        self.next_u64() & 1 == 1
    }
    fn pick<T: Copy>(&mut self, items: &[T]) -> T {
        items[self.below(items.len() as u64) as usize]
    }
}

/// Runs `body` for `CASES` cases with a per-case RNG; reports the seed of a failing case.
fn forall(name: &str, mut body: impl FnMut(&mut Rng)) {
    for case in 0..CASES {
        let seed = 0x5eed_0000 ^ case.wrapping_mul(0x1000_0001);
        let mut rng = Rng(seed);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| body(&mut rng)));
        if let Err(e) = result {
            panic!("property `{name}` failed at case {case} (seed {seed:#x}): {e:?}");
        }
    }
}

fn uuid(rng: &mut Rng) -> Uuid {
    Uuid::v7(rng.next_u64(), rng.u128())
}

fn message_id(rng: &mut Rng) -> MessageId {
    MessageId::from_uuid(uuid(rng))
}

fn folder_id(rng: &mut Rng) -> FolderId {
    FolderId::from_uuid(uuid(rng))
}

fn command(rng: &mut Rng) -> MailCommand {
    let message = message_id(rng);
    match rng.below(7) {
        0 => MailCommand::SetSeen {
            message,
            seen: rng.bool(),
        },
        1 => MailCommand::SetFlagged {
            message,
            flagged: rng.bool(),
        },
        2 => MailCommand::SetLabel {
            message,
            label: folder_id(rng),
            present: rng.bool(),
        },
        3 => MailCommand::Move {
            message,
            to: folder_id(rng),
        },
        4 => MailCommand::Archive { message },
        5 => MailCommand::Trash { message },
        _ => MailCommand::Submit { draft: message },
    }
}

// ── IDs ─────────────────────────────────────────────────────────────────────────────────────────────

#[test]
fn uuid_v7_layout_and_text_round_trip() {
    forall("uuid round trip", |rng| {
        let ms = rng.next_u64() & MAX_UNIX_MS;
        let rand = rng.u128();
        let id = Uuid::v7(ms, rand);
        assert_eq!(id.version(), 7);
        assert_eq!(id.as_bytes()[8] >> 6, 0b10, "RFC 9562 variant");
        assert_eq!(id.unix_ms(), ms);
        assert_eq!(id.rand_bits(), rand & ((1u128 << 74) - 1));
        let text = id.to_string();
        assert_eq!(text.len(), 36);
        assert_eq!(text, text.to_lowercase(), "canonical text is lowercase");
        assert_eq!(text.parse::<Uuid>(), Ok(id));
        assert_eq!(
            text.to_uppercase().parse::<Uuid>(),
            Ok(id),
            "uppercase input is accepted"
        );
        assert_eq!(Uuid::from_bytes(*id.as_bytes()), Ok(id));
    });
}

#[test]
fn uuid_order_follows_time() {
    forall("uuid time order", |rng| {
        let a = rng.next_u64() & MAX_UNIX_MS;
        let b = rng.next_u64() & MAX_UNIX_MS;
        if a != b {
            assert_eq!(a < b, Uuid::v7(a, rng.u128()) < Uuid::v7(b, rng.u128()));
        }
    });
}

#[test]
fn invalid_id_text_is_rejected() {
    let good = Uuid::v7(1_700_000_000_000, 42).to_string();
    assert_eq!("".parse::<Uuid>(), Err(IdError::Layout));
    assert_eq!(good[..35].parse::<Uuid>(), Err(IdError::Layout));
    assert_eq!(good.replace('-', "").parse::<Uuid>(), Err(IdError::Layout));
    assert_eq!(format!("{good} ").parse::<Uuid>(), Err(IdError::Layout));
    let mut bad = good.clone().into_bytes();
    bad[0] = b'g';
    assert_eq!(
        String::from_utf8(bad).unwrap().parse::<Uuid>(),
        Err(IdError::Hex)
    );
    assert_eq!(
        "00000000-0000-0000-0000-000000000000".parse::<Uuid>(),
        Err(IdError::Nil)
    );
    // Version 4 and a wrong variant are not ToWhom IDs.
    assert_eq!(
        "6f9619ff-8b86-4011-b42d-00c04fc964ff".parse::<Uuid>(),
        Err(IdError::NotV7)
    );
    assert_eq!(
        "017f22e2-79b0-7cc3-18c4-dc0c0c07398f".parse::<Uuid>(),
        Err(IdError::NotV7)
    );
    // Multi-byte input of the right byte length must not panic.
    assert!("ğğğğğğğğğğğğğğğğğğ".parse::<Uuid>().is_err());
    forall("arbitrary text never panics", |rng| {
        let alphabet = ['0', '7', 'a', 'F', 'z', '-', 'ü', ' '];
        let len = rng.below(40) as usize;
        let s: String = (0..len).map(|_| rng.pick(&alphabet)).collect();
        if let Ok(id) = s.parse::<Uuid>() {
            assert_eq!(id.to_string(), s.to_lowercase());
        }
    });
}

#[test]
fn typed_ids_round_trip_and_do_not_mix() {
    forall("typed id", |rng| {
        let u = uuid(rng);
        let m = MessageId::from_uuid(u);
        assert_eq!(m.to_string().parse::<MessageId>(), Ok(m));
        assert_eq!(m.uuid(), u);
        assert!(format!("{m:?}").starts_with("MessageId("));
    });
}

struct ScriptClock(Vec<u64>, usize);
impl Clock for ScriptClock {
    fn now_unix_ms(&mut self) -> u64 {
        let v = self.0[self.1 % self.0.len()];
        self.1 += 1;
        v
    }
}
struct ScriptEntropy(Rng, bool);
impl Entropy for ScriptEntropy {
    fn next_u128(&mut self) -> u128 {
        // `true` → always the maximum random value, to force counter overflow.
        if self.1 { u128::MAX } else { self.0.u128() }
    }
}

#[test]
fn generator_is_strictly_monotonic_under_any_clock() {
    forall("generator monotonic", |rng| {
        // Clock that repeats, stands still and jumps backwards.
        let base = 1_700_000_000_000 + rng.below(1 << 20);
        let ticks: Vec<u64> = (0..16)
            .map(|_| base + rng.below(8) - rng.below(8).min(base))
            .collect();
        let saturate = rng.below(4) == 0;
        let mut g = UuidV7Generator::new(
            ScriptClock(ticks, 0),
            ScriptEntropy(Rng(rng.next_u64()), saturate),
        );
        let mut last = g.next_id();
        let mut seen = HashSet::from([last]);
        for _ in 0..64 {
            let next = g.next_id();
            assert!(next > last, "{next:?} must be > {last:?}");
            assert_eq!(next.version(), 7);
            assert!(seen.insert(next));
            last = next;
        }
    });
}

// ── Provider identity ───────────────────────────────────────────────────────────────────────────────

#[test]
fn imap_key_staleness_follows_uidvalidity() {
    forall("uidvalidity", |rng| {
        let v1 = NonZeroU32::new(rng.below(u32::MAX as u64) as u32 + 1).unwrap();
        let v2 = NonZeroU32::new(rng.below(u32::MAX as u64) as u32 + 1).unwrap();
        let key = ImapKey {
            account: MailboxAccountId::from_uuid(uuid(rng)),
            folder: folder_id(rng),
            uidvalidity: v1,
            uid: NonZeroU32::new(1).unwrap(),
            gm_msgid: None,
        };
        assert_eq!(key.is_stale(v2), v1 != v2);
        assert!(!key.is_stale(v1));
    });
}

#[test]
fn opaque_values_are_validated_and_cursors_redacted() {
    assert_eq!(OpaqueId::new(""), Err(ProviderValueError::Empty));
    assert_eq!(OpaqueId::new("a\nb"), Err(ProviderValueError::Control));
    assert_eq!(
        OpaqueId::new("x".repeat(1025)),
        Err(ProviderValueError::TooLong)
    );
    assert_eq!(OpaqueId::new("M1a2b3").unwrap().as_str(), "M1a2b3");
    let cursor = OpaqueCursor::new("state-SECRET-1234").unwrap();
    assert_eq!(cursor.expose(), "state-SECRET-1234");
    assert!(
        !format!("{cursor:?}").contains("SECRET"),
        "provider cursor leaked in Debug (I-03)"
    );
}

// ── Mail and threads ────────────────────────────────────────────────────────────────────────────────

fn thread(id: ThreadId, account: MailboxAccountId) -> Thread {
    Thread {
        id,
        account,
        provider_thread: None,
        confidence: ThreadConfidence::High,
        status: ThreadStatus::Open,
        last_activity: Timestamp(0),
        revision: Revision::INITIAL,
    }
}

#[test]
fn message_meta_enforces_account_and_thread() {
    let mut rng = Rng(7);
    let account = MailboxAccountId::from_uuid(uuid(&mut rng));
    let other = MailboxAccountId::from_uuid(uuid(&mut rng));
    let t = thread(ThreadId::from_uuid(uuid(&mut rng)), account);
    let jmap = |account| {
        ProviderKey::Jmap(JmapKey {
            account,
            email_id: OpaqueId::new("Me1").unwrap(),
        })
    };
    let msg = MessageMeta {
        id: message_id(&mut rng),
        account,
        provider_key: jmap(account),
        thread: t.id,
        locations: vec![folder_id(&mut rng)],
        flags: MessageFlags::default(),
        received_at: Timestamp(1),
        size: 10,
        revision: Revision::INITIAL,
    };
    assert_eq!(msg.validate(&t), Ok(()));
    assert_eq!(
        MessageMeta {
            provider_key: jmap(other),
            ..msg.clone()
        }
        .validate(&t),
        Err(DomainError::AccountMismatch)
    );
    let foreign = thread(t.id, other);
    assert_eq!(msg.validate(&foreign), Err(DomainError::CrossAccountThread));
    let elsewhere = thread(ThreadId::from_uuid(uuid(&mut rng)), account);
    assert_eq!(msg.validate(&elsewhere), Err(DomainError::ThreadMismatch));
}

#[test]
fn normalize_subject_strips_prefixes_and_is_idempotent() {
    assert_eq!(
        normalize_subject("Re: Re: FWD:  Quarterly   report "),
        "quarterly report"
    );
    assert_eq!(normalize_subject("AW: WG: Angebot"), "angebot");
    assert_eq!(normalize_subject("YNT: İLT: Toplantı"), "toplantı");
    assert_eq!(normalize_subject("Re[3]: plan"), "plan");
    assert_eq!(normalize_subject("Re(2): plan"), "plan");
    assert_eq!(
        normalize_subject("Ticket: 42"),
        "ticket: 42",
        "a non-prefix colon stays"
    );
    assert_eq!(normalize_subject("Re:"), "");
    assert_eq!(normalize_subject(""), "");
    let words = [
        "Re:",
        "re :",
        "Fwd:",
        "YNT:",
        "İLT:",
        "Re[2]:",
        "plan",
        "İstanbul",
        "ÇAĞRI",
        "x:y",
        " ",
        "\t",
        "ß",
    ];
    forall("normalize idempotent", |rng| {
        let n = rng.below(8) as usize;
        let s: String = (0..n)
            .map(|_| rng.pick(&words))
            .collect::<Vec<_>>()
            .join(" ");
        let once = normalize_subject(&s);
        assert_eq!(normalize_subject(&once), once, "input {s:?}");
        assert_eq!(
            normalize_subject(&format!("Re: {s}")),
            once,
            "adding Re: changes nothing for {s:?}"
        );
    });
}

#[test]
fn threading_order_and_account_isolation() {
    forall("threading", |rng| {
        let account = MailboxAccountId::from_uuid(uuid(rng));
        let other = MailboxAccountId::from_uuid(uuid(rng));
        let pt = OpaqueId::new(format!("T{}", rng.below(1000))).unwrap();
        let subject = rng.pick(&["Budget", "Re: Budget", "Lunch"]).to_string();
        let mk = |rng: &mut Rng,
                  account,
                  provider_thread: Option<OpaqueId>,
                  ids: Vec<String>,
                  subj: &str| KnownThread {
            id: ThreadId::from_uuid(uuid(rng)),
            account,
            provider_thread,
            message_ids: ids,
            normalized_subject: normalize_subject(subj),
        };
        // Same keys in a foreign account come first: they must never match.
        let foreign = mk(rng, other, Some(pt.clone()), vec!["<a@x>".into()], &subject);
        let by_subject = mk(rng, account, None, vec![], &subject);
        let by_refs = mk(rng, account, None, vec!["<a@x>".into()], "unrelated");
        let by_provider = mk(rng, account, Some(pt.clone()), vec![], "other");
        let mut known = vec![
            foreign.clone(),
            by_subject.clone(),
            by_refs.clone(),
            by_provider.clone(),
        ];
        let input = ThreadingInput {
            provider_thread: rng.bool().then(|| pt.clone()),
            message_id: Some("<b@x>".into()),
            in_reply_to: if rng.bool() {
                vec!["<a@x>".into()]
            } else {
                vec![]
            },
            references: vec![],
            subject: subject.clone(),
        };
        let got = match_thread(account, &input, &known);
        let expected = if input.provider_thread.is_some() {
            Some((by_provider.id, ThreadConfidence::High))
        } else if !input.in_reply_to.is_empty() {
            Some((by_refs.id, ThreadConfidence::Medium))
        } else {
            Some((by_subject.id, ThreadConfidence::Low))
        };
        assert_eq!(got, expected);
        // Only the foreign account's threads: never a match.
        known.retain(|t| t.account == other);
        assert_eq!(match_thread(account, &input, &known), None);
    });
}

// ── Commands ────────────────────────────────────────────────────────────────────────────────────────

#[test]
fn desired_state_commands_are_idempotent() {
    forall("apply twice == once", |rng| {
        let flags = MessageFlags {
            seen: rng.bool(),
            flagged: rng.bool(),
            answered: rng.bool(),
            draft: rng.bool(),
        };
        let cmd = command(rng);
        let once = cmd.apply_flags(flags);
        assert_eq!(cmd.apply_flags(once), once, "{cmd:?}");
        match cmd {
            MailCommand::SetSeen { seen, .. } => assert_eq!(once.seen, seen),
            MailCommand::SetFlagged { flagged, .. } => assert_eq!(once.flagged, flagged),
            _ => assert_eq!(once, flags),
        }
        assert_eq!(once.answered, flags.answered);
        assert_eq!(once.draft, flags.draft);
    });
}

#[test]
fn canonical_bytes_are_injective() {
    forall("canonical bytes", |rng| {
        let a = command(rng);
        let b = if rng.bool() { a } else { command(rng) };
        assert_eq!(
            a == b,
            a.canonical_bytes() == b.canonical_bytes(),
            "{a:?} vs {b:?}"
        );
        // Flipping the desired value must change the payload.
        if let MailCommand::SetSeen { message, seen } = a {
            assert_ne!(
                a.canonical_bytes(),
                MailCommand::SetSeen {
                    message,
                    seen: !seen
                }
                .canonical_bytes()
            );
        }
    });
}

fn mutation(rng: &mut Rng, actor: Actor, cmd: MailCommand) -> Mutation {
    Mutation {
        organization: OrganizationId::from_uuid(uuid(rng)),
        account: MailboxAccountId::from_uuid(uuid(rng)),
        operation: OperationId::from_uuid(uuid(rng)),
        idempotency_key: IdempotencyKey::new("k-1").unwrap(),
        actor,
        command: cmd,
        approval: None,
    }
}

#[test]
fn human_gate_for_moves_deletes_and_sends() {
    forall("I-08 gate", |rng| {
        let user = UserId::from_uuid(uuid(rng));
        let cmd = command(rng);
        let actor = rng.pick(&[
            Actor::User(user),
            Actor::Agent(user),
            Actor::Automation,
            Actor::System,
        ]);
        let mut m = mutation(rng, actor, cmd);
        let risky = cmd.risk() != Risk::Low;
        let expect = if actor.is_human() || !risky {
            Ok(())
        } else {
            Err(DomainError::ApprovalRequired)
        };
        assert_eq!(m.check_human_gate(), expect, "{actor:?} {cmd:?}");
        // An approval bound to another operation does not count.
        m.approval = Some(Approval {
            approved_by: user,
            operation: OperationId::from_uuid(uuid(rng)),
        });
        assert_eq!(m.check_human_gate(), expect);
        m.approval = Some(Approval {
            approved_by: user,
            operation: m.operation,
        });
        assert_eq!(m.check_human_gate(), Ok(()));
    });
    let mut rng = Rng(1);
    let draft = message_id(&mut rng);
    assert_eq!(MailCommand::Submit { draft }.risk(), Risk::HighRisk);
    assert_eq!(
        MailCommand::Trash { message: draft }.risk(),
        Risk::HumanAction
    );
}

#[test]
fn idempotency_replay_and_conflict() {
    forall("idempotency", |rng| {
        let cmd = command(rng);
        let a = mutation(rng, Actor::System, cmd);
        let same = Mutation {
            operation: OperationId::from_uuid(uuid(rng)),
            ..a.clone()
        };
        assert_eq!(same.is_replay_of(&a), Ok(true));
        let other_cmd = command(rng);
        let changed = Mutation {
            command: other_cmd,
            ..a.clone()
        };
        let expect = if other_cmd == a.command {
            Ok(true)
        } else {
            Err(DomainError::IdempotencyConflict)
        };
        assert_eq!(changed.is_replay_of(&a), expect);
        // Keys are scoped per tenant and account.
        let other_org = Mutation {
            organization: OrganizationId::from_uuid(uuid(rng)),
            ..changed.clone()
        };
        assert_eq!(other_org.is_replay_of(&a), Ok(false));
    });
    assert!(IdempotencyKey::new("").is_err());
    assert!(IdempotencyKey::new("a b").is_err());
    assert!(IdempotencyKey::new("x".repeat(256)).is_err());
    assert!(
        IdempotencyKey::new("ğ".repeat(255)).is_ok(),
        "length counts characters"
    );
}

#[test]
fn unsupported_capability_is_refused() {
    let mut rng = Rng(3);
    let message = message_id(&mut rng);
    let label = MailCommand::SetLabel {
        message,
        label: folder_id(&mut rng),
        present: true,
    };
    let folders = Capabilities::default();
    assert_eq!(
        label.check_supported(&folders),
        Err(DomainError::Unsupported(Capability::Labels))
    );
    let labels = Capabilities {
        mailbox_model: MailboxModel::Labels,
        ..folders
    };
    assert_eq!(label.check_supported(&labels), Ok(()));
    let archive = MailCommand::Archive { message };
    assert_eq!(
        archive.check_supported(&folders),
        Err(DomainError::Unsupported(Capability::Archive))
    );
    let archiving = Capabilities {
        archive: ArchiveSemantics::ArchiveFolder,
        ..folders
    };
    assert_eq!(archive.check_supported(&archiving), Ok(()));
    assert_eq!(
        MailCommand::Submit { draft: message }.check_supported(&folders),
        Err(DomainError::Unsupported(Capability::Drafts))
    );
    assert!(folders.attachment_fits(u64::MAX));
    let limited = Capabilities {
        attachment_size_limit: Some(25),
        ..folders
    };
    assert!(limited.attachment_fits(25) && !limited.attachment_fits(26));
}

#[test]
fn action_state_machine_walks() {
    use ActionState::*;
    // The happy path of ADR-0006.
    let mut s = Created;
    for next in [Queued, InFlight, Accepted, Reconciled] {
        s = s.transition(next).unwrap();
    }
    assert_eq!(
        Created.transition(Reconciled),
        Err(DomainError::InvalidTransition)
    );
    assert!(
        !InFlight.can_transition(Reconciled),
        "accepted is a separate state from reconciled"
    );
    for t in ACTION_STATES {
        assert_eq!(
            t.is_terminal(),
            ACTION_STATES.iter().all(|&n| !t.can_transition(n)),
            "{t:?}"
        );
    }
    forall("action walk", |rng| {
        let mut s = Created;
        let mut via_accepted = false;
        for _ in 0..20 {
            let next = rng.pick(&ACTION_STATES);
            match s.transition(next) {
                Ok(n) => {
                    if n == Reconciled {
                        assert!(via_accepted, "reconciled only after accepted");
                    }
                    via_accepted |= n == Accepted;
                    s = n;
                }
                Err(e) => assert_eq!(e, DomainError::InvalidTransition),
            }
        }
    });
}

#[test]
fn send_state_machine_never_resends_after_unknown_outcome() {
    use SendState::*;
    let mut s = LocalDraft;
    for next in [
        ProviderDraft,
        PendingUndo,
        Submitting,
        Accepted,
        SentReconciled,
    ] {
        s = s.transition(next).unwrap();
    }
    // P8 review r2: an ambiguous submission is never resent; its only exit is the reconciliation against Sent.
    assert_eq!(
        SEND_STATES
            .iter()
            .filter(|&&n| UnknownOutcome.can_transition(n))
            .collect::<Vec<_>>(),
        vec![&SentReconciled],
        "ambiguous submission is never resent"
    );
    assert!(
        !Submitting.can_transition(Cancelled),
        "cancel is only possible before submission starts"
    );
    for t in SEND_STATES {
        assert_eq!(
            t.is_terminal(),
            SEND_STATES.iter().all(|&n| !t.can_transition(n)),
            "{t:?}"
        );
    }
    forall("send walk", |rng| {
        let mut s = LocalDraft;
        for _ in 0..30 {
            let next = rng.pick(&SEND_STATES);
            if let Ok(n) = s.transition(next) {
                if n == Cancelled {
                    assert_ne!(s, Submitting);
                }
                assert!(s != SentReconciled);
                assert!(s != UnknownOutcome || n == SentReconciled);
                s = n;
            }
        }
    });
}

// ── Error taxonomy ──────────────────────────────────────────────────────────────────────────────────

#[test]
fn provider_error_taxonomy_is_the_blueprint_set() {
    let names: Vec<_> = PROVIDER_ERROR_KINDS.iter().map(|k| k.as_str()).collect();
    assert_eq!(
        names,
        [
            "unauthorized",
            "permission_denied",
            "rate_limited",
            "cursor_invalid",
            "not_found",
            "conflict",
            "transient",
            "unsupported",
            "ambiguous_submission",
            "message_too_large",
            "permanent"
        ]
    );
    for k in PROVIDER_ERROR_KINDS {
        assert_eq!(ProviderErrorKind::parse(k.as_str()), Some(k));
        let api = k.api_error();
        assert_eq!(api.retryable, k.recovery().retries_automatically(), "{k}");
        assert_eq!(DomainError::from(k).api_error(), api);
    }
    assert_eq!(ProviderErrorKind::parse("timeout"), None);
    // P21.06: sending the same message again cannot help.
    let size = ProviderErrorKind::MessageTooLarge;
    assert_eq!(size.recovery(), RecoveryPolicy::Fail);
    assert_eq!(size.api_error().code, ApiErrorCode::TooLarge);
    let ambiguous = ProviderErrorKind::AmbiguousSubmission;
    assert_eq!(ambiguous.recovery(), RecoveryPolicy::Reconcile);
    assert!(
        !ambiguous.api_error().retryable,
        "no blind resend of an ambiguous submission"
    );
    assert_eq!(
        ProviderErrorKind::RateLimited.api_error().code,
        ApiErrorCode::RateLimited
    );
    assert!(ProviderErrorKind::Transient.api_error().retryable);
    // A provider-side auth failure is not the caller's 401.
    assert_eq!(
        ProviderErrorKind::Unauthorized.api_error().code,
        ApiErrorCode::ProviderUnavailable
    );
    assert_eq!(
        ProviderErrorKind::Unauthorized.recovery(),
        RecoveryPolicy::Reauthenticate
    );
}

#[test]
fn domain_errors_map_to_the_rest_contract() {
    let stale = DomainError::StaleRevision {
        current: Revision(3),
        expected: Revision(2),
    };
    assert_eq!(Revision(3).check(Revision(2)), Err(stale));
    assert_eq!(Revision(3).check(Revision(3)), Ok(()));
    assert_eq!(Revision::INITIAL.next(), Revision(2));
    assert_eq!(stale.api_error().code, ApiErrorCode::Conflict);
    assert_eq!(
        DomainError::IdempotencyConflict
            .api_error()
            .code
            .http_status(),
        409
    );
    assert_eq!(
        DomainError::ApprovalRequired.api_error().code.http_status(),
        403
    );
    assert_eq!(
        DomainError::from(IdError::Hex).api_error().code,
        ApiErrorCode::BadRequest
    );
}

/// `ApiErrorCode` must equal `contracts/openapi.yaml` `ErrorCode` (enum and `x-status`), I-16.
#[test]
fn api_error_codes_match_the_openapi_contract() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../contracts/openapi.yaml"
    );
    let yaml = std::fs::read_to_string(path).expect("contracts/openapi.yaml");
    let lines: Vec<&str> = yaml.lines().collect();
    let start = lines
        .iter()
        .position(|l| l.trim_end() == "    ErrorCode:")
        .expect("ErrorCode schema");
    let block: Vec<&str> = lines[start + 1..]
        .iter()
        .take_while(|l| l.starts_with("      ") || l.is_empty())
        .copied()
        .collect();
    let status_at = block
        .iter()
        .position(|l| l.trim() == "x-status:")
        .expect("x-status");
    let enum_at = block
        .iter()
        .position(|l| l.trim() == "enum:")
        .expect("enum");
    let enum_codes: Vec<String> = block[enum_at + 1..]
        .iter()
        .take_while(|l| l.trim_start().starts_with("- "))
        .map(|l| l.trim().trim_start_matches("- ").to_string())
        .collect();
    let statuses: Vec<(String, u16)> = block[status_at + 1..]
        .iter()
        .filter_map(|l| l.trim().split_once(": "))
        .map(|(k, v)| (k.to_string(), v.parse().expect("status")))
        .collect();
    let ours: Vec<String> = API_ERROR_CODES
        .iter()
        .map(|c| c.as_str().to_string())
        .collect();
    assert_eq!(ours, enum_codes, "ApiErrorCode drifted from the contract");
    for c in API_ERROR_CODES {
        assert!(
            statuses.contains(&(c.as_str().to_string(), c.http_status())),
            "{c:?}"
        );
    }
    assert_eq!(statuses.len(), API_ERROR_CODES.len());
}

#[test]
fn normalize_message_id_drops_brackets_and_whitespace_and_case() {
    // P8 review r2 (P8-R2-3): one normalized form for the keyed hash and every provider lookup.
    for id in [
        "m8@example.test",
        "M8@Example.TEST",
        " <m8@EXAMPLE.test> ",
        "<M8@example.test>",
    ] {
        assert_eq!(normalize_message_id(id), "m8@example.test", "{id:?}");
    }
    assert_ne!(
        normalize_message_id("m8@example.test"),
        normalize_message_id("m9@example.test")
    );
    assert_eq!(normalize_message_id("<İd@örnek.tr>"), "i\u{307}d@örnek.tr");
    assert_eq!(normalize_message_id("<>"), "");
}
