// SPDX-License-Identifier: AGPL-3.0-only
//! Language tag of extracted text (P7.02): trigram/script statistics (`whatlang`), no model inference and no
//! network. A reliable detection wins; otherwise a well-formed declared `lang` is used; otherwise none.

/// Where a [`LanguageTag`] came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LanguageSource {
    /// Detected from the text.
    Detected,
    /// Declared by the message (`lang` on `<html>`/`<body>`).
    Declared,
}

/// A BCP 47 language tag (shortest form: ISO 639-1 where one exists, else ISO 639-3; declared tags keep their
/// region, lower-cased primary subtag).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct LanguageTag {
    /// The tag, e.g. `tr`, `en`, `ja`, `en-GB`.
    pub tag: String,
    /// Detected or declared.
    pub source: LanguageSource,
}

/// Text inspected for detection (a prefix; detection cost stays bounded).
const SAMPLE_BYTES: usize = 16 * 1024;

/// Detects the language of `text`, falling back to `declared`.
pub fn detect_language(text: &str, declared: Option<&str>) -> Option<LanguageTag> {
    let sample = &text[..text.floor_char_boundary(SAMPLE_BYTES)];
    if let Some(info) = whatlang::detect(sample).filter(whatlang::Info::is_reliable) {
        let code = info.lang().code();
        return Some(LanguageTag {
            tag: iso639_1(code).unwrap_or(code).to_string(),
            source: LanguageSource::Detected,
        });
    }
    declared
        .and_then(normalize_declared)
        .map(|tag| LanguageTag {
            tag,
            source: LanguageSource::Declared,
        })
}

/// A declared tag reduced to `language[-REGION]` when well-formed (RFC 5646 shape), else `None`.
fn normalize_declared(raw: &str) -> Option<String> {
    let raw = raw.trim().replace('_', "-");
    let mut parts = raw.split('-');
    let primary = parts.next()?.to_ascii_lowercase();
    if !(2..=3).contains(&primary.len()) || !primary.bytes().all(|b| b.is_ascii_lowercase()) {
        return None;
    }
    match parts.next() {
        Some(region) if region.len() == 2 && region.bytes().all(|b| b.is_ascii_alphabetic()) => {
            Some(format!("{primary}-{}", region.to_ascii_uppercase()))
        }
        _ => Some(primary),
    }
}

fn iso639_1(code: &str) -> Option<&'static str> {
    Some(match code {
        "afr" => "af",
        "aka" => "ak",
        "amh" => "am",
        "ara" => "ar",
        "aze" => "az",
        "bel" => "be",
        "ben" => "bn",
        "bul" => "bg",
        "cat" => "ca",
        "ces" => "cs",
        "cmn" => "zh",
        "cym" => "cy",
        "dan" => "da",
        "deu" => "de",
        "ell" => "el",
        "eng" => "en",
        "epo" => "eo",
        "est" => "et",
        "fin" => "fi",
        "fra" => "fr",
        "guj" => "gu",
        "heb" => "he",
        "hin" => "hi",
        "hrv" => "hr",
        "hun" => "hu",
        "hye" => "hy",
        "ind" => "id",
        "ita" => "it",
        "jav" => "jv",
        "jpn" => "ja",
        "kan" => "kn",
        "kat" => "ka",
        "khm" => "km",
        "kor" => "ko",
        "lat" => "la",
        "lav" => "lv",
        "lit" => "lt",
        "mal" => "ml",
        "mar" => "mr",
        "mkd" => "mk",
        "mya" => "my",
        "nep" => "ne",
        "nld" => "nl",
        "nob" => "nb",
        "ori" => "or",
        "pan" => "pa",
        "pes" => "fa",
        "pol" => "pl",
        "por" => "pt",
        "ron" => "ro",
        "rus" => "ru",
        "sin" => "si",
        "slk" => "sk",
        "slv" => "sl",
        "sna" => "sn",
        "spa" => "es",
        "srp" => "sr",
        "swe" => "sv",
        "tam" => "ta",
        "tel" => "te",
        "tgl" => "tl",
        "tha" => "th",
        "tuk" => "tk",
        "tur" => "tr",
        "ukr" => "uk",
        "urd" => "ur",
        "uzb" => "uz",
        "vie" => "vi",
        "yid" => "yi",
        "zul" => "zu",
        _ => return None,
    })
}
