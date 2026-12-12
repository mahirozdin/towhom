// SPDX-License-Identifier: AGPL-3.0-only
//! P10.03 acceptance: the custom box definition contract (`contracts/box-schema/`, `domain::smart_box`).
//!
//! * The contract example parses for its owner, re-serializes canonically and round-trips.
//! * The Rust allowlist ([`PREDICATES`], fields, operators, limits) equals the JSON Schema file (drift test).
//! * Every forbidden shape is rejected with its code: unknown keys (`sql`, `organization_id`), operators
//!   (`regex`, `matches`, `like`), fields (`subject`, `body`), actions other than `view_only`, patterns and
//!   wildcards, out-of-range values, limits on size, nesting, predicates, list values and labels, duplicate keys
//!   (no last-key-wins smuggling), and accounts outside the caller's tenant (same error as an unknown account).
//! * Fuzz (deterministic SplitMix64 seeds, like tests/properties.rs): generated valid definitions are accepted
//!   and round-trip; byte-level mutations of valid texts never panic, stay fast, and whatever is accepted is
//!   valid JSON for serde_json, round-trips and only references granted accounts within the limits.

use domain::id::{MailboxAccountId, OrganizationId};
use domain::smart_box::{
    BoxDefinition, BoxErrorKind, Field, Filter, MAX_DEFINITION_BYTES, MAX_FILTER_DEPTH,
    MAX_JSON_DEPTH, MAX_LABEL_CHARS, MAX_LAST_DAYS, MAX_LIST_VALUES, MAX_NAME_CHARS,
    MAX_PREDICATES, MAX_SEMANTIC_LABELS, MAX_SORT_KEYS, Op, PREDICATES, TenantScope, Value,
    ValueKind,
};
use std::collections::HashSet;
use std::path::PathBuf;
use std::time::{Duration, Instant};

const ORG_A: &str = "0193d3c2-7a10-7000-8000-00000000a000";
const ORG_B: &str = "0193d3c2-7a10-7000-8000-00000000b000";
const ACC_A1: &str = "0193d3c2-7a10-7000-8000-000000000001";
const ACC_A2: &str = "0193d3c2-7a10-7000-8000-000000000002";
/// Tenant B's account: exists, but is never granted to tenant A.
const ACC_B1: &str = "0193d3c2-7a10-7000-8000-0000000000b1";

fn scope_a() -> TenantScope {
    TenantScope::new(
        ORG_A.parse().unwrap(),
        [ACC_A1, ACC_A2].map(|a| a.parse::<MailboxAccountId>().unwrap()),
    )
}

fn scope_b() -> TenantScope {
    TenantScope::new(
        ORG_B.parse().unwrap(),
        [ACC_B1.parse::<MailboxAccountId>().unwrap()],
    )
}

fn contracts() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../contracts/box-schema")
}

fn read(name: &str) -> String {
    std::fs::read_to_string(contracts().join(name)).expect("read contract file")
}

fn parse(text: &str) -> Result<BoxDefinition, BoxErrorKind> {
    BoxDefinition::parse(text, &scope_a()).map_err(|e| e.kind())
}

/// A minimal valid definition with `filters` spliced in.
fn with_filters(filters: &str) -> String {
    format!(
        r#"{{"name":"Box","version":1,"semantic":[{{"label":"invoice to pay","min_score":0.8}}],"filters":{filters},"action":"view_only"}}"#
    )
}

fn pred(field: &str, op: &str, value: &str) -> String {
    format!(r#"{{"field":"{field}","op":"{op}","value":{value}}}"#)
}

#[test]
fn contract_example_parses_for_its_owner_and_round_trips() {
    let def = BoxDefinition::parse(&read("examples/customer-invoices.json"), &scope_a()).unwrap();
    assert_eq!(def.organization(), ORG_A.parse::<OrganizationId>().unwrap());
    assert_eq!(def.name(), "Customer invoices awaiting payment");
    assert_eq!(def.version(), 1);
    assert_eq!(def.action(), "view_only");
    assert_eq!(def.semantic().len(), 1);
    assert_eq!(def.semantic()[0].min_score(), 0.8);
    let Some(Filter::All(children)) = def.filters() else {
        panic!("expected an all node")
    };
    assert_eq!(children.len(), 3);
    let Filter::Predicate(p) = &children[0] else {
        panic!("expected a predicate")
    };
    assert_eq!(
        (p.field, p.op, &p.value),
        (Field::ReceivedAt, Op::LastDays, &Value::Days(30))
    );
    let canonical = def.to_canonical_json();
    let again = BoxDefinition::parse(&canonical, &scope_a()).unwrap();
    assert_eq!(again, def);
    assert_eq!(again.to_canonical_json(), canonical);
    serde_json::from_str::<serde_json::Value>(&canonical).expect("canonical form is JSON");
}

#[test]
fn another_tenant_cannot_use_the_definition() {
    // The same text sent by tenant B names tenant A's account: rejected, and the box is never A's.
    let err =
        BoxDefinition::parse(&read("examples/customer-invoices.json"), &scope_b()).unwrap_err();
    assert_eq!(err.kind(), BoxErrorKind::AccountNotGranted);
    assert_eq!(err.path(), "/filters/all/1/value/0");
}

#[test]
fn ungranted_and_unknown_accounts_fail_alike() {
    let foreign = with_filters(&pred("account_id", "in", &format!(r#"["{ACC_B1}"]"#)));
    let unknown = with_filters(&pred(
        "account_id",
        "in",
        r#"["0193d3c2-7a10-7000-8000-00000000ffff"]"#,
    ));
    let malformed = with_filters(&pred("account_id", "in", r#"["acc_01"]"#));
    let errs: Vec<_> = [foreign, unknown, malformed]
        .iter()
        .map(|t| BoxDefinition::parse(t, &scope_a()).unwrap_err())
        .collect();
    assert!(errs.iter().all(|e| *e == errs[0]), "{errs:?}");
    assert_eq!(errs[0].kind(), BoxErrorKind::AccountNotGranted);
    // not_in may not name a foreign account either: the definition would otherwise probe its existence.
    let not_in = with_filters(&pred("account_id", "not_in", &format!(r#"["{ACC_B1}"]"#)));
    assert_eq!(parse(&not_in).unwrap_err(), BoxErrorKind::AccountNotGranted);
}

#[test]
fn schema_file_matches_the_rust_allowlist_and_limits() {
    let schema: serde_json::Value =
        serde_json::from_str(&read("box-definition.v1.schema.json")).unwrap();
    let defs = &schema["$defs"];
    let mut from_schema = HashSet::new();
    for p in defs["predicate"]["oneOf"].as_array().unwrap() {
        let props = &p["properties"];
        let kind = props["value"]["$ref"]
            .as_str()
            .unwrap()
            .trim_start_matches("#/$defs/");
        from_schema.insert((
            props["field"]["const"].as_str().unwrap().to_owned(),
            props["op"]["const"].as_str().unwrap().to_owned(),
            kind.to_owned(),
        ));
        assert!(defs.get(kind).is_some(), "value type {kind} defined");
    }
    let from_rust: HashSet<_> = PREDICATES
        .iter()
        .map(|(f, o, k)| {
            (
                f.as_str().to_owned(),
                o.as_str().to_owned(),
                k.as_str().to_owned(),
            )
        })
        .collect();
    assert_eq!(from_schema, from_rust);
    assert_eq!(
        from_rust.len(),
        PREDICATES.len(),
        "no duplicate allowlist rows"
    );

    let limits = &schema["x-towhom-limits"];
    let lim = |k: &str| limits[k].as_u64().unwrap() as usize;
    assert_eq!(lim("max_definition_bytes"), MAX_DEFINITION_BYTES);
    assert_eq!(lim("max_json_depth"), MAX_JSON_DEPTH);
    assert_eq!(lim("max_filter_depth"), MAX_FILTER_DEPTH);
    assert_eq!(lim("max_predicates"), MAX_PREDICATES);
    assert_eq!(lim("max_list_values"), MAX_LIST_VALUES);
    assert_eq!(lim("max_semantic_labels"), MAX_SEMANTIC_LABELS);
    assert_eq!(lim("max_label_chars"), MAX_LABEL_CHARS);
    assert_eq!(lim("max_name_chars"), MAX_NAME_CHARS);
    assert_eq!(lim("max_sort_keys"), MAX_SORT_KEYS);
    assert_eq!(lim("max_last_days"), MAX_LAST_DAYS as usize);

    let props = &schema["properties"];
    assert_eq!(props["action"]["const"], "view_only");
    assert_eq!(schema["additionalProperties"], false);
    assert_eq!(
        props["semantic"]["maxItems"].as_u64().unwrap() as usize,
        MAX_SEMANTIC_LABELS
    );
    assert_eq!(
        props["semantic"]["items"]["properties"]["label"]["maxLength"]
            .as_u64()
            .unwrap() as usize,
        MAX_LABEL_CHARS
    );
    assert_eq!(
        props["name"]["maxLength"].as_u64().unwrap() as usize,
        MAX_NAME_CHARS
    );
    assert_eq!(
        props["sort"]["maxItems"].as_u64().unwrap() as usize,
        MAX_SORT_KEYS
    );
    assert_eq!(
        defs["days"]["maximum"].as_u64().unwrap(),
        u64::from(MAX_LAST_DAYS)
    );
    for list in ["address_list", "domain_list", "account_list"] {
        assert_eq!(
            defs[list]["maxItems"].as_u64().unwrap() as usize,
            MAX_LIST_VALUES,
            "{list}"
        );
    }
    // No pattern, regex or code construct anywhere in the contract.
    let text = read("box-definition.v1.schema.json");
    for banned in [
        "\"pattern\"",
        "\"regex\"",
        "\"sql\"",
        "\"script\"",
        "patternProperties",
    ] {
        assert!(!text.contains(banned), "schema contains {banned}");
    }
}

#[test]
fn forbidden_shapes_are_rejected_with_their_code() {
    use BoxErrorKind::*;
    let deep_filter = {
        let mut f = pred("unread", "eq", "true");
        for _ in 0..=MAX_FILTER_DEPTH {
            f = format!(r#"{{"not":{f}}}"#);
        }
        with_filters(&f)
    };
    let many_preds = with_filters(&format!(
        r#"{{"any":[{}]}}"#,
        vec![pred("unread", "eq", "true"); MAX_PREDICATES + 1].join(",")
    ));
    let many_values = with_filters(&pred(
        "sender_domain",
        "in",
        &format!(
            "[{}]",
            (0..=MAX_LIST_VALUES)
                .map(|i| format!("\"d{i}.example\""))
                .collect::<Vec<_>>()
                .join(",")
        ),
    ));
    let json_deep = format!(
        "{}{}",
        "[".repeat(MAX_JSON_DEPTH + 1),
        "]".repeat(MAX_JSON_DEPTH + 1)
    );
    let too_large = with_filters(&pred(
        "sender_address",
        "eq",
        &format!("\"{}@x.com\"", "a".repeat(MAX_DEFINITION_BYTES)),
    ));
    let labels = |n: usize| {
        format!(
            r#"{{"name":"B","version":1,"semantic":[{}],"action":"view_only"}}"#,
            (0..n)
                .map(|i| format!(r#"{{"label":"label {i}","min_score":0.5}}"#))
                .collect::<Vec<_>>()
                .join(",")
        )
    };
    let base = |extra: &str| {
        format!(r#"{{"name":"B","version":1,"semantic":[{{"label":"x","min_score":0.5}}]{extra}}}"#)
    };
    let cases: Vec<(&str, String, BoxErrorKind)> = vec![
        ("raw sql key", base(r#","action":"view_only","sql":"1=1""#), UnknownKey),
        ("owner from client", base(r#","action":"view_only","organization_id":"x""#), UnknownKey),
        ("missing action", base(""), MissingKey),
        ("delete action", base(r#","action":"delete""#), ActionNotAllowed),
        ("move action", base(r#","action":"move""#), ActionNotAllowed),
        ("action smuggled by duplicate key", base(r#","action":"view_only","action":"delete""#), DuplicateKey),
        ("regex op", with_filters(&pred("sender_address", "regex", "\".*@x.com\"")), UnknownOperator),
        ("matches op", with_filters(&pred("sender_domain", "matches", "\"x\"")), UnknownOperator),
        ("like op", with_filters(&pred("sender_domain", "like", "\"%x\"")), UnknownOperator),
        ("body field", with_filters(&pred("body", "eq", "\"x\"")), UnknownField),
        ("subject field", with_filters(&pred("subject", "eq", "\"x\"")), UnknownField),
        ("wrong op for field", with_filters(&pred("unread", "in", "[true]")), OperatorNotAllowed),
        ("code in a node", with_filters(r#"{"field":"unread","op":"eq","value":true,"script":"x"}"#), InvalidNode),
        ("combinator plus predicate", with_filters(r#"{"all":[],"field":"unread"}"#), InvalidNode),
        ("empty node", with_filters("{}"), InvalidNode),
        ("empty all", with_filters(r#"{"all":[]}"#), EmptyList),
        ("empty list value", with_filters(&pred("sender_domain", "in", "[]")), EmptyList),
        ("wildcard domain", with_filters(&pred("sender_domain", "eq", "\"*.example.com\"")), InvalidValue),
        ("sql in domain", with_filters(&pred("sender_domain", "eq", "\"x' OR 1=1 --\"")), InvalidValue),
        ("pattern domain", with_filters(&pred("sender_domain", "eq", "\"exa.*mple\"")), InvalidValue),
        ("address without at", with_filters(&pred("sender_address", "eq", "\"alice\"")), InvalidValue),
        ("wildcard address", with_filters(&pred("sender_address", "eq", "\"*@x.com\"")), InvalidValue),
        ("zero days", with_filters(&pred("received_at", "last_days", "0")), InvalidValue),
        ("too many days", with_filters(&pred("received_at", "last_days", "3651")), InvalidValue),
        ("fractional days", with_filters(&pred("received_at", "last_days", "1.5")), InvalidValue),
        ("days as text", with_filters(&pred("received_at", "last_days", "\"30\"")), WrongType),
        ("not a leap day", with_filters(&pred("received_at", "after", "\"2026-02-29T00:00:00Z\"")), InvalidValue),
        ("local time", with_filters(&pred("received_at", "after", "\"2026-02-01T00:00:00+03:00\"")), InvalidValue),
        ("duplicate list value", with_filters(&pred("sender_domain", "in", r#"["X.com","x.com"]"#)), DuplicateValue),
        ("filter too deep", deep_filter, FilterTooDeep),
        ("too many predicates", many_preds, TooManyPredicates),
        ("too many values", many_values, TooManyValues),
        ("json too deep", json_deep, JsonTooDeep),
        ("too large", too_large, TooLarge),
        ("no label", labels(0), LabelCount),
        ("too many labels", labels(MAX_SEMANTIC_LABELS + 1), LabelCount),
        ("semantic smuggled by duplicate key", base(r#","action":"view_only","semantic":[]"#), DuplicateKey),
        ("label too long", format!(r#"{{"name":"B","version":1,"semantic":[{{"label":"{}","min_score":0.5}}],"action":"view_only"}}"#, "é".repeat(MAX_LABEL_CHARS + 1)), TextTooLong),
        ("control char in name", r#"{"name":"a\u0007b","version":1,"semantic":[{"label":"x","min_score":0.5}],"action":"view_only"}"#.to_owned(), InvalidText),
        ("blank name", r#"{"name":"   ","version":1,"semantic":[{"label":"x","min_score":0.5}],"action":"view_only"}"#.to_owned(), InvalidText),
        ("score above 1", r#"{"name":"B","version":1,"semantic":[{"label":"x","min_score":1.5}],"action":"view_only"}"#.to_owned(), InvalidValue),
        ("duplicate label", r#"{"name":"B","version":1,"semantic":[{"label":"Pay","min_score":0.5},{"label":"pay","min_score":0.6}],"action":"view_only"}"#.to_owned(), DuplicateValue),
        ("version zero", r#"{"name":"B","version":0,"semantic":[{"label":"x","min_score":0.5}],"action":"view_only"}"#.to_owned(), InvalidValue),
        ("huge number", r#"{"name":"B","version":1e400,"semantic":[{"label":"x","min_score":0.5}],"action":"view_only"}"#.to_owned(), Syntax),
        ("lone surrogate", r#"{"name":"\ud800","version":1,"semantic":[{"label":"x","min_score":0.5}],"action":"view_only"}"#.to_owned(), Syntax),
        ("trailing garbage", format!("{} DROP TABLE", base(r#","action":"view_only""#)), Syntax),
        ("sort by sql", base(r#","action":"view_only","sort":[{"field":"1; DROP","direction":"asc"}]"#), UnknownField),
        ("sort twice", base(r#","action":"view_only","sort":[{"field":"score","direction":"asc"},{"field":"score","direction":"desc"}]"#), DuplicateValue),
        ("not an object", "[]".to_owned(), WrongType),
    ];
    for (name, text, want) in cases {
        assert_eq!(parse(&text).err(), Some(want), "case: {name}");
    }
}

#[test]
fn every_allowlisted_predicate_and_multilingual_text_is_accepted() {
    let cases = [
        pred("account_id", "in", &format!(r#"["{ACC_A1}","{ACC_A2}"]"#)),
        pred("account_id", "not_in", &format!(r#"["{ACC_A2}"]"#)),
        pred("received_at", "last_days", "3650"),
        pred("received_at", "after", "\"2024-02-29T23:59:59.5Z\""),
        pred("received_at", "before", "\"1970-01-01T00:00:00Z\""),
        pred("sender_address", "eq", "\"Ayşe.Yılmaz@Şirket.com.tr\""),
        pred("sender_address", "in", r#"["a@x.com","b@x.com"]"#),
        pred("sender_address", "not_in", r#"["a@x.com"]"#),
        pred("sender_domain", "eq", "\"İSTANBUL.example\""),
        pred("sender_domain", "in", r#"["例え.jp","xn--r8jz45g.jp"]"#),
        pred("sender_domain", "not_in", r#"["x.com"]"#),
        pred("has_attachment", "eq", "false"),
        pred("unread", "eq", "true"),
    ];
    assert_eq!(cases.len(), PREDICATES.len());
    for p in &cases {
        let def = parse(&with_filters(p)).unwrap_or_else(|e| panic!("{p}: {e:?}"));
        assert_eq!(parse(&def.to_canonical_json()).unwrap(), def, "{p}");
    }
    let def = parse(&with_filters(&cases[5])).unwrap();
    let Some(Filter::Predicate(p)) = def.filters() else {
        panic!()
    };
    assert_eq!(p.value, Value::Text("ayşe.yılmaz@şirket.com.tr".into()));
    let def = parse(&with_filters(&cases[3])).unwrap();
    assert!(def.to_canonical_json().contains("2024-02-29T23:59:59.500Z"));
    let tr = r#"{"name":"Ödenecek faturalar","version":3,"semantic":[{"label":"müşteri ödeme istiyor","min_score":0},{"label":"支払いの請求書","min_score":1}],"action":"view_only"}"#;
    let def = parse(tr).unwrap();
    assert_eq!(def.semantic()[1].text(), "支払いの請求書");
    assert!(def.filters().is_none());
    assert_eq!(def.sort().len(), 1, "absent sort means newest first");
}

#[test]
fn errors_and_debug_never_echo_user_text() {
    let canary = "CANARY-7f3a-secret-subject";
    let texts = [
        format!(
            r#"{{"name":"{canary}","version":1,"semantic":[{{"label":"{canary}","min_score":0.5}}],"action":"view_only","{canary}":1}}"#
        ),
        with_filters(&pred("sender_domain", "eq", &format!("\"*{canary}\""))),
        with_filters(&pred(canary, "eq", "true")),
        with_filters(&pred("unread", canary, "true")),
    ];
    for t in &texts {
        let e = BoxDefinition::parse(t, &scope_a()).unwrap_err();
        assert!(!format!("{e} {e:?}").contains(canary), "{e}");
    }
    let ok = format!(
        r#"{{"name":"{canary}","version":1,"semantic":[{{"label":"{canary}","min_score":0.5}}],"action":"view_only"}}"#
    );
    let def = BoxDefinition::parse(&ok, &scope_a()).unwrap();
    assert!(!format!("{def:?}").contains(canary));
}

// ── Fuzz ──────────────────────────────────────────────────────────────────────────────────────────────────────

/// SplitMix64: deterministic; a failure names its seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[self.below(xs.len())]
    }
}

fn gen_value(r: &mut Rng, kind: ValueKind) -> String {
    let addrs = [
        "a@x.com",
        "Bob@Example.ORG",
        "ç@şirket.tr",
        "z+tag@sub.x.io",
    ];
    let doms = ["x.com", "Example.ORG", "şirket.com.tr", "例え.jp", "a-b.c"];
    let list = |r: &mut Rng, pool: &[&str]| {
        let n = 1 + r.below(pool.len());
        format!(
            "[{}]",
            pool[..n]
                .iter()
                .map(|s| format!("\"{s}\""))
                .collect::<Vec<_>>()
                .join(",")
        )
    };
    match kind {
        ValueKind::Bool => r.pick(&["true", "false"]).to_string(),
        ValueKind::Days => (1 + r.below(MAX_LAST_DAYS as usize)).to_string(),
        ValueKind::Instant => format!(
            "\"20{:02}-0{}-1{}T0{}:3{}:0{}Z\"",
            r.below(30),
            1 + r.below(9),
            r.below(9),
            r.below(10),
            r.below(10),
            r.below(10)
        ),
        ValueKind::Address => format!("\"{}\"", r.pick(&addrs)),
        ValueKind::AddressList => list(r, &addrs),
        ValueKind::Domain => format!("\"{}\"", r.pick(&doms)),
        ValueKind::DomainList => list(r, &doms),
        ValueKind::AccountList => {
            if r.below(2) == 0 {
                format!(r#"["{ACC_A1}"]"#)
            } else {
                format!(r#"["{ACC_A2}","{ACC_A1}"]"#)
            }
        }
    }
}

/// A valid node within the limits; `budget` = predicates still allowed.
fn gen_node(r: &mut Rng, depth: usize, budget: &mut usize) -> String {
    if depth >= MAX_FILTER_DEPTH || *budget <= 1 || r.below(3) == 0 {
        *budget -= 1;
        let (f, o, k) = *r.pick(PREDICATES);
        return pred(f.as_str(), o.as_str(), &gen_value(r, k));
    }
    match r.below(3) {
        0 => format!(r#"{{"not":{}}}"#, gen_node(r, depth + 1, budget)),
        k => {
            let n = 1 + r.below(4.min(*budget));
            let mut kids = Vec::new();
            while kids.len() < n && *budget > 0 {
                kids.push(gen_node(r, depth + 1, budget));
            }
            format!(
                r#"{{"{}":[{}]}}"#,
                if k == 1 { "all" } else { "any" },
                kids.join(", ")
            )
        }
    }
}

fn gen_definition(r: &mut Rng) -> String {
    let mut budget = MAX_PREDICATES;
    let labels: Vec<_> = (0..1 + r.below(MAX_SEMANTIC_LABELS))
        .map(|i| {
            format!(
                r#"{{"label":"label {i} öğe","min_score":0.{}}}"#,
                r.below(10)
            )
        })
        .collect();
    let filters = if r.below(4) == 0 {
        String::new()
    } else {
        format!(r#","filters":{}"#, gen_node(r, 0, &mut budget))
    };
    let sort = match r.below(3) {
        0 => String::new(),
        1 => r#","sort":[{"field":"score","direction":"desc"}]"#.to_owned(),
        _ => r#","sort":[{"field":"received_at","direction":"asc"},{"field":"score","direction":"desc"}]"#.to_owned(),
    };
    format!(
        r#"{{ "name" : "Box {}", "version":{},"semantic":[{}]{filters}{sort},"action":"view_only"}}"#,
        r.below(1000),
        1 + r.below(1000),
        labels.join(",")
    )
}

/// Structural invariants every accepted definition must satisfy, whatever the input was.
fn check_invariants(def: &BoxDefinition, scope: &TenantScope) {
    fn walk(f: &Filter, depth: usize, count: &mut usize, scope: &TenantScope) {
        match f {
            Filter::All(c) | Filter::Any(c) => {
                assert!(!c.is_empty());
                assert!(depth < MAX_FILTER_DEPTH);
                c.iter().for_each(|x| walk(x, depth + 1, count, scope));
            }
            Filter::Not(c) => {
                assert!(depth < MAX_FILTER_DEPTH);
                walk(c, depth + 1, count, scope)
            }
            Filter::Predicate(p) => {
                *count += 1;
                assert!(
                    PREDICATES
                        .iter()
                        .any(|(f, o, _)| *f == p.field && *o == p.op)
                );
                match &p.value {
                    Value::Accounts(a) => {
                        assert!(!a.is_empty() && a.len() <= MAX_LIST_VALUES);
                        assert!(
                            a.iter().all(|id| scope.grants(*id)),
                            "ungranted account accepted"
                        );
                    }
                    Value::TextList(v) => assert!(!v.is_empty() && v.len() <= MAX_LIST_VALUES),
                    Value::Days(d) => assert!((1..=MAX_LAST_DAYS).contains(d)),
                    _ => {}
                }
            }
        }
    }
    assert_eq!(def.action(), "view_only");
    assert_eq!(def.organization(), scope.organization());
    assert!((1..=MAX_SEMANTIC_LABELS).contains(&def.semantic().len()));
    assert!(def.semantic().iter().all(
        |l| (0.0..=1.0).contains(&l.min_score()) && l.text().chars().count() <= MAX_LABEL_CHARS
    ));
    assert!(def.name().chars().count() <= MAX_NAME_CHARS);
    if let Some(f) = def.filters() {
        let mut count = 0;
        walk(f, 0, &mut count, scope);
        assert!(count <= MAX_PREDICATES);
    }
}

#[test]
fn fuzz_generated_valid_definitions_are_accepted_and_round_trip() {
    for seed in 0..1_500u64 {
        let mut r = Rng(seed);
        let text = gen_definition(&mut r);
        let def = BoxDefinition::parse(&text, &scope_a())
            .unwrap_or_else(|e| panic!("seed {seed}: {e}\n{text}"));
        check_invariants(&def, &scope_a());
        let canonical = def.to_canonical_json();
        assert_eq!(
            BoxDefinition::parse(&canonical, &scope_a()).unwrap(),
            def,
            "seed {seed}"
        );
        serde_json::from_str::<serde_json::Value>(&text)
            .unwrap_or_else(|e| panic!("seed {seed}: serde rejects {e}"));
        // Tenant B never gets a definition that names A's accounts.
        if text.contains(ACC_A1) {
            assert!(
                BoxDefinition::parse(&text, &scope_b()).is_err(),
                "seed {seed}"
            );
        }
    }
}

#[test]
fn fuzz_mutated_inputs_never_panic_and_accepted_ones_stay_valid() {
    let tokens: &[&[u8]] = &[
        b"{",
        b"}",
        b"[",
        b"]",
        b",",
        b":",
        b"\"",
        b"\\",
        b"\\u",
        b"\\ud83d",
        b"0",
        b"-",
        b"1e9",
        b"null",
        b"true",
        b"\"regex\"",
        b"\"sql\"",
        b"\"not\":",
        b"\"all\":[",
        b"\"organization_id\":",
        ACC_B1.as_bytes(),
        b"\xff",
        "ş".as_bytes(),
        b"\x00",
        b" ",
        b"\"action\":\"delete\"",
    ];
    let seeds: Vec<String> = std::iter::once(read("examples/customer-invoices.json"))
        .chain((0..40).map(|s| gen_definition(&mut Rng(10_000 + s))))
        .collect();
    let scope = scope_a();
    let mut accepted = 0;
    let mut slowest = Duration::ZERO;
    for case in 0..6_000u64 {
        let mut r = Rng(case.wrapping_mul(0x2545_f491_4f6c_dd1d));
        let mut bytes = r.pick(&seeds).clone().into_bytes();
        for _ in 0..1 + r.below(4) {
            let at = r.below(bytes.len() + 1);
            match r.below(4) {
                0 if at < bytes.len() => bytes[at] = r.next() as u8,
                1 if at < bytes.len() => {
                    let end = (at + 1 + r.below(8)).min(bytes.len());
                    bytes.drain(at..end);
                }
                2 => bytes
                    .splice(at..at, r.pick(tokens).iter().copied())
                    .for_each(drop),
                _ => bytes.truncate(at),
            }
        }
        let t0 = Instant::now();
        let result = BoxDefinition::parse_bytes(&bytes, &scope);
        slowest = slowest.max(t0.elapsed());
        if let Ok(def) = result {
            accepted += 1;
            check_invariants(&def, &scope);
            let text = std::str::from_utf8(&bytes).expect("accepted input is UTF-8");
            serde_json::from_str::<serde_json::Value>(text).unwrap_or_else(|e| {
                panic!("case {case}: accepted but serde_json rejects: {e}\n{text}")
            });
            assert_eq!(
                BoxDefinition::parse(&def.to_canonical_json(), &scope).unwrap(),
                def,
                "case {case}"
            );
        }
    }
    assert!(
        accepted > 0,
        "mutations never produced a valid definition: the fuzz is not reaching the decoder"
    );
    assert!(
        slowest < Duration::from_millis(250),
        "slowest parse {slowest:?}"
    );
}

#[test]
fn worst_case_inputs_are_bounded() {
    let scope = scope_a();
    let huge = vec![b'['; 10 * 1024 * 1024];
    let t0 = Instant::now();
    assert_eq!(
        BoxDefinition::parse_bytes(&huge, &scope)
            .unwrap_err()
            .kind(),
        BoxErrorKind::TooLarge
    );
    let near_limit = [
        "[".repeat(MAX_DEFINITION_BYTES),
        format!("\"{}\"", "\\u00e9".repeat((MAX_DEFINITION_BYTES - 2) / 6)),
        format!("[{}0]", "0,".repeat((MAX_DEFINITION_BYTES - 3) / 2)),
        format!(
            "{{{}\"z\":0}}",
            (0..1500).map(|i| format!("\"{i}\":0,")).collect::<String>()
        ),
    ];
    for t in &near_limit {
        assert!(t.len() <= MAX_DEFINITION_BYTES);
        assert!(BoxDefinition::parse(t, &scope).is_err());
    }
    assert!(t0.elapsed() < Duration::from_secs(2), "{:?}", t0.elapsed());
}
