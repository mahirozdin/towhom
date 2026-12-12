// SPDX-License-Identifier: AGPL-3.0-only
//! Typed output schemas (blueprint §11.4 step 4 "validate the output schema", §11.5 "model output is a structured
//! candidate validated by typed schema").
//!
//! A deliberately small JSON Schema subset, checked before any model call ([`check_schema`]) and against the
//! candidate after it ([`conforms`]). Anything outside the subset is refused up front, so a schema can never be
//! looser than it reads:
//!
//! * `type`: `object`, `string`, `integer`, `number`, `boolean`, `array` (exactly one); the root is an object;
//! * objects: `properties`, `required` (each named property must exist), `additionalProperties` (`false` only;
//!   unknown keys are always refused, so it may be left out);
//! * strings: `enum` (strings), `minLength`, `maxLength` (characters);
//! * arrays: `items` (required), `maxItems`;
//! * annotations: `description`, `title`;
//! * at most [`MAX_DEPTH`] levels and [`MAX_PROPERTIES`] properties per object.
//!
//! A candidate conforms when it has exactly the declared shape: every required property present, no undeclared
//! property, every value of its declared type (`integer` = a whole number), strings and arrays within bounds.

use serde_json::Value;

/// Deepest nesting of a schema.
pub const MAX_DEPTH: usize = 8;
/// Most properties of one object schema.
pub const MAX_PROPERTIES: usize = 64;

const KEYWORDS: &[&str] = &[
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "enum",
    "minLength",
    "maxLength",
    "maxItems",
    "description",
    "title",
];

/// Why a schema is refused. Content-free.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SchemaError {
    /// The root is not an object schema.
    RootNotObject,
    /// A keyword outside the supported subset, or a keyword on a type it does not apply to.
    Unsupported,
    /// A keyword with a value of the wrong shape.
    Malformed,
    /// Deeper than [`MAX_DEPTH`] or more than [`MAX_PROPERTIES`] properties.
    TooLarge,
}

fn uint(v: &Value) -> Result<u64, SchemaError> {
    v.as_u64().ok_or(SchemaError::Malformed)
}

fn check(schema: &Value, depth: usize) -> Result<(), SchemaError> {
    if depth > MAX_DEPTH {
        return Err(SchemaError::TooLarge);
    }
    let obj = schema.as_object().ok_or(SchemaError::Malformed)?;
    if obj.keys().any(|k| !KEYWORDS.contains(&k.as_str())) {
        return Err(SchemaError::Unsupported);
    }
    for k in ["description", "title"] {
        if obj.get(k).is_some_and(|v| !v.is_string()) {
            return Err(SchemaError::Malformed);
        }
    }
    let ty = obj
        .get("type")
        .and_then(Value::as_str)
        .ok_or(SchemaError::Malformed)?;
    let allowed: &[&str] = match ty {
        "object" => &["properties", "required", "additionalProperties"],
        "string" => &["enum", "minLength", "maxLength"],
        "array" => &["items", "maxItems"],
        "integer" | "number" | "boolean" => &[],
        _ => return Err(SchemaError::Unsupported),
    };
    let annotations = ["type", "description", "title"];
    if obj
        .keys()
        .any(|k| !annotations.contains(&k.as_str()) && !allowed.contains(&k.as_str()))
    {
        return Err(SchemaError::Unsupported);
    }
    match ty {
        "object" => {
            let empty = serde_json::Map::new();
            let props = match obj.get("properties") {
                None => &empty,
                Some(p) => p.as_object().ok_or(SchemaError::Malformed)?,
            };
            if props.len() > MAX_PROPERTIES {
                return Err(SchemaError::TooLarge);
            }
            for p in props.values() {
                check(p, depth + 1)?;
            }
            if let Some(req) = obj.get("required") {
                let names = req.as_array().ok_or(SchemaError::Malformed)?;
                for n in names {
                    let n = n.as_str().ok_or(SchemaError::Malformed)?;
                    if !props.contains_key(n) {
                        return Err(SchemaError::Malformed);
                    }
                }
            }
            if let Some(a) = obj.get("additionalProperties")
                && a != &Value::Bool(false)
            {
                return Err(SchemaError::Unsupported);
            }
        }
        "string" => {
            if let Some(e) = obj.get("enum") {
                let list = e.as_array().ok_or(SchemaError::Malformed)?;
                if list.is_empty() || list.iter().any(|v| !v.is_string()) {
                    return Err(SchemaError::Malformed);
                }
            }
            let min = obj.get("minLength").map(uint).transpose()?;
            let max = obj.get("maxLength").map(uint).transpose()?;
            if let (Some(a), Some(b)) = (min, max)
                && a > b
            {
                return Err(SchemaError::Malformed);
            }
        }
        "array" => {
            check(obj.get("items").ok_or(SchemaError::Malformed)?, depth + 1)?;
            obj.get("maxItems").map(uint).transpose()?;
        }
        _ => {}
    }
    Ok(())
}

/// Checks that `schema` stays inside the supported subset (module docs).
pub fn check_schema(schema: &Value) -> Result<(), SchemaError> {
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        return Err(SchemaError::RootNotObject);
    }
    check(schema, 1)
}

/// Whether `value` has exactly the shape `schema` declares. `schema` must have passed [`check_schema`]; anything
/// else never conforms.
pub fn conforms(schema: &Value, value: &Value) -> bool {
    let Some(ty) = schema.get("type").and_then(Value::as_str) else {
        return false;
    };
    let count = |v: Option<&Value>| v.and_then(Value::as_u64);
    match ty {
        "object" => {
            let Some(obj) = value.as_object() else {
                return false;
            };
            let empty = serde_json::Map::new();
            let props = schema
                .get("properties")
                .and_then(Value::as_object)
                .unwrap_or(&empty);
            let required = schema
                .get("required")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default();
            required
                .iter()
                .filter_map(Value::as_str)
                .all(|n| obj.contains_key(n))
                && obj
                    .iter()
                    .all(|(k, v)| props.get(k).is_some_and(|s| conforms(s, v)))
        }
        "string" => {
            let Some(s) = value.as_str() else {
                return false;
            };
            let chars = s.chars().count() as u64;
            schema
                .get("enum")
                .and_then(Value::as_array)
                .is_none_or(|list| list.iter().any(|v| v.as_str() == Some(s)))
                && count(schema.get("minLength")).is_none_or(|m| chars >= m)
                && count(schema.get("maxLength")).is_none_or(|m| chars <= m)
        }
        "integer" => value.is_i64() || value.is_u64(),
        "number" => value.is_number(),
        "boolean" => value.is_boolean(),
        "array" => {
            let (Some(list), Some(items)) = (value.as_array(), schema.get("items")) else {
                return false;
            };
            count(schema.get("maxItems")).is_none_or(|m| list.len() as u64 <= m)
                && list.iter().all(|v| conforms(items, v))
        }
        _ => false,
    }
}
