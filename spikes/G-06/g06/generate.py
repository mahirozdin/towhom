# SPDX-License-Identifier: AGPL-3.0-only
"""Deterministic synthetic corpus generator (seeded; same seed and version → byte-identical corpus).

English and Turkish cover every content stratum × form stratum cell; the other blueprint languages get
plain-form quality samples of four content strata. Senders are pooled per (language, content stratum) cell so
that senders, domains, threads and campaigns repeat the way real mail does — the split code has to keep them
apart. Organisation `j` of a cell always uses one opaque domain `o<hash>.<lang>.example` and organisation name j,
so a campaign's text never appears under two domains.
"""
import datetime as dt
import hashlib
import html
import random
import re

from . import taxonomy
from .templates import FILLERS, FORM_TEXT, SAMPLE_NAMES, SAMPLES, TEMPLATES

GENERATOR_VERSION = "g06-corpus-1"
SEED = 20261208
PER_CELL = 8            # messages per (EN/TR language, content stratum, form stratum)
SAMPLES_PER_CELL = 6    # messages per (sample language, content stratum)
ORGS_PER_CELL = 10
FREEMAIL = ("freemail.example", "posta.example")   # shared consumer domains: not a grouping key
REPLY_RATE = 0.3
START = dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc)
SPAN_SECONDS = 334 * 24 * 3600                      # 2026-01-01 … 2026-12-01
FOLLOW_UP = {"en": "Just following up on this.", "tr": "Bu konuyu tekrar hatırlatmak istedim."}
_SENTENCE_END = re.compile(r"(?<=[.?!。？！])\s+|(?<=[।。？！])")
_FREEMAIL_STRATA = {"personal", "ambiguous"}


def _slug(text):
    table = str.maketrans("çğıöşüÇĞİÖŞÜâÂ", "cgiosuCGIOSUaA")
    return re.sub(r"[^a-z0-9]+", ".", text.translate(table).lower()).strip(".")


def first_sentence(text):
    parts = [p for p in _SENTENCE_END.split(text.strip()) if p]
    return parts[0].strip() if parts else text.strip()


class _Cell:
    """Sender pool for one (language, content stratum) cell."""

    def __init__(self, lang, stratum, orgs):
        self.lang, self.stratum, self.orgs = lang, stratum, orgs
        self.names = FILLERS.get(lang, FILLERS["en"])["name"]

    def org(self, rng):
        j = rng.randrange(self.orgs)
        # Opaque domain: the stratum must not leak into the `from_domain` feature.
        code = hashlib.sha256(f"{self.lang}/{self.stratum}/{j}".encode()).hexdigest()[:8]
        return j, f"o{code}.{self.lang}.example"

    def sender(self, rng, sender_type):
        """→ (address, domain, display first name or None, org index or None)."""
        if sender_type == "human" and self.stratum in _FREEMAIL_STRATA:
            k = rng.randrange(len(self.names))  # one sender per name, so a sign-off never repeats across senders
            name, domain = self.names[k], FREEMAIL[k % 2]
            code = hashlib.sha256(f"{self.lang}/{self.stratum}/{k}".encode()).hexdigest()[:4]
            return f"{_slug(name)}.{code}@{domain}", domain, name.split()[0], None
        j, domain = self.org(rng)
        if sender_type == "human":
            name = self.names[(j + rng.randrange(3)) % len(self.names)]
            return f"{_slug(name)}@{domain}", domain, name.split()[0], j
        return f"no-reply@{domain}", domain, None, j


def _fill(text, lang, rng, org_index):
    f = FILLERS.get(lang, FILLERS["en"])
    org = f["org"][org_index % len(f["org"])] if org_index is not None else rng.choice(f["org"])
    values = {
        "name": rng.choice(f["name"]), "first": rng.choice(f["first"]), "org": org,
        "product": rng.choice(f["product"]), "day": rng.choice(f["day"]), "city": rng.choice(f["city"]),
        "code": f"{rng.randrange(10000, 99999)}", "amount": f"{rng.randrange(20, 4000)}.{rng.randrange(100):02d}",
    }
    return re.sub(r"\{(\w+)\}", lambda m: values[m.group(1)], text)


def _ts(rng, base=None, max_hours=None):
    t = base + dt.timedelta(hours=rng.randrange(1, max_hours)) if base else \
        START + dt.timedelta(seconds=rng.randrange(SPAN_SECONDS))
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def _headers(labels, sender_type, domain):
    bulk = labels["marketing"]
    return {"list_unsubscribe": bulk, "list_id": bulk, "precedence": "bulk" if bulk else None,
            "auto_submitted": sender_type == "automated", "reply_to_differs": labels["phishing_suspected"],
            "from_domain": domain}


def _apply_form(form, lang, subject, body, signoff, rng, counterpart, campaign_domain):
    """→ (subject, body_text, body_html, languages)."""
    langs = [lang]
    text = body + (f"\n\n{signoff}" if signoff else "")
    ft = FORM_TEXT[lang]
    if form == "html_only":
        foot = (f'<p style="font-size:11px"><a href="https://{campaign_domain}/unsubscribe">unsubscribe</a></p>'
                if campaign_domain else "")
        paras = "".join(f"<p>{html.escape(p)}</p>" for p in text.split("\n\n"))
        return subject, None, f'<html><body><table role="presentation"><tr><td>{paras}{foot}</td></tr></table></body></html>', langs
    if form == "very_short":
        return subject, first_sentence(body) + (f"\n\n{signoff}" if signoff else ""), None, langs
    if form == "very_long":
        filler = ft["filler"] * rng.randrange(18, 30)
        middle = rng.random() < 0.5            # the point sits in the middle half the time (head+tail truncation trap)
        cut = len(filler) // 2
        text = (filler[:cut] + "\n\n" + text + "\n\n" + filler[cut:]) if middle else (text + "\n\n" + filler)
        return subject, text, None, langs
    if form == "deep_quoted":
        names = FILLERS[lang]["name"]
        quoted = []
        for depth in range(1, rng.randrange(6, 10)):        # 5…8 quote levels
            hdr = ft["quote_header"].format(date=f"2026-{rng.randrange(1, 12):02d}-{rng.randrange(1, 28):02d}",
                                            name=rng.choice(names))
            quoted.append("\n".join(">" * depth + " " + line for line in (hdr, ft["filler"].strip())))
        return ft["reply_prefix"] + subject, text + "\n\n" + "\n".join(quoted), None, langs
    if form == "mixed_language":
        other = "tr" if lang == "en" else "en"
        return subject, text + "\n\n" + first_sentence(counterpart), None, [lang, other]
    return subject, text, None, langs


def _record(rid, lang, stratum, form, tpl_id, tpl, rng, cell, counterpart, original=None):
    """`original` = (record, sender tuple): build the same sender's follow-up nudge in that thread instead."""
    labels = dict(tpl["labels"], category=list(tpl["labels"]["category"]))
    taxonomy.validate_gold(labels)
    st = labels["sender_type"]
    sender = original[1] if original else cell.sender(rng, st)
    address, domain, first, org_index = sender
    if original:
        prev = original[0]
        prefix = FORM_TEXT[lang]["reply_prefix"]
        subject = prev["subject"] if prev["subject"].startswith(prefix) else prefix + prev["subject"]
        quoted = prev["body_text"].split("\n\n")[0]
        body = FOLLOW_UP[lang] + "\n\n" + "\n".join("> " + line for line in quoted.split("\n"))
    else:
        subject = _fill(tpl["subject"], lang, rng, org_index)
        body = _fill(tpl["body"], lang, rng, org_index)
    if counterpart is not None:
        counterpart = _fill(counterpart, "tr" if lang == "en" else "en", rng, org_index)
    base_ts = dt.datetime.strptime(original[0]["sent_at"], "%Y-%m-%dT%H:%M:%SZ").replace(
        tzinfo=dt.timezone.utc) if original else None
    sent_at = _ts(rng, base_ts, 48) if base_ts else _ts(rng)
    campaign = f"{domain}/{tpl_id}/{sent_at[:7]}" if tpl["campaign"] else None
    subject, text, body_html, langs = _apply_form(form, lang, subject, body, first if st == "human" else None,
                                                  rng, counterpart, domain if tpl["campaign"] else None)
    return {
        "id": rid, "template_id": tpl_id, "language": lang, "languages": langs,
        "content_stratum": stratum, "form": form, "sender": address, "sender_domain": domain,
        "thread_id": original[0]["thread_id"] if original else f"t-{rid}", "campaign_id": campaign, "sent_at": sent_at,
        "headers": _headers(labels, st, domain), "subject": subject, "body_text": text, "body_html": body_html,
        "labels": labels, "taxonomy_version": taxonomy.TAXONOMY_VERSION,
    }, sender


def generate(seed=SEED):
    """→ list of message records sorted by id."""
    rng, out = random.Random(seed), []
    for lang in taxonomy.PRIMARY_LANGUAGES:
        other = "tr" if lang == "en" else "en"
        for stratum in taxonomy.CONTENT_STRATA:
            cell = _Cell(lang, stratum, ORGS_PER_CELL)
            idx = [i for i, t in enumerate(TEMPLATES[lang]) if t["stratum"] == stratum]
            for form in taxonomy.FORM_STRATA:
                for n in range(PER_CELL):
                    ti = idx[n % len(idx)]
                    tpl, tpl_id = TEMPLATES[lang][ti], f"{lang}-{ti:02d}"
                    rid = f"{lang}-{stratum}-{form}-{n:02d}"
                    rec, sender = _record(rid, lang, stratum, form, tpl_id, tpl, rng, cell, TEMPLATES[other][ti]["body"])
                    out.append(rec)
                    if (tpl["labels"]["sender_type"] == "human" and form in ("plain", "deep_quoted")
                            and rng.random() < REPLY_RATE):
                        out.append(_record(rid + "-r", lang, stratum, "plain", tpl_id, tpl, rng, cell, None,
                                           original=(rec, sender))[0])
    for lang in taxonomy.SAMPLE_LANGUAGES:
        for ti, tpl in enumerate(SAMPLES[lang]):
            cell = _Cell(lang, tpl["stratum"], 3)
            for n in range(SAMPLES_PER_CELL):
                rid = f"{lang}-{tpl['stratum']}-plain-{n:02d}"
                labels = tpl["labels"]
                taxonomy.validate_gold(labels)
                address, domain, _, _ = cell.sender(rng, labels["sender_type"])
                sent_at = _ts(rng)
                code = f"{rng.randrange(10000, 99999)}"
                # Human samples sign with a native name; automated ones carry the sender's domain as a footer.
                sign = rng.choice(SAMPLE_NAMES[lang]) if labels["sender_type"] == "human" else domain
                body = tpl["body"].replace("{code}", code) + f"\n\n{sign}"
                out.append({
                    "id": rid, "template_id": f"{lang}-{ti:02d}", "language": lang, "languages": [lang],
                    "content_stratum": tpl["stratum"], "form": "plain", "sender": address, "sender_domain": domain,
                    "thread_id": f"t-{rid}",
                    "campaign_id": f"{domain}/{lang}-{ti:02d}/{sent_at[:7]}" if tpl["campaign"] else None,
                    "sent_at": sent_at, "headers": _headers(labels, labels["sender_type"], domain),
                    "subject": tpl["subject"].replace("{code}", code), "body_text": body, "body_html": None,
                    "labels": dict(labels, category=list(labels["category"])),
                    "taxonomy_version": taxonomy.TAXONOMY_VERSION,
                })
    out.sort(key=lambda r: r["id"])
    return out
