//! JavaScript's view of a parsed JSON value, so the checks written for JavaScript give the same answers: what `Number.isInteger` and
//! `typeof` say, and what a value becomes inside a template string.

use serde_json::{Map, Value};

pub type Obj = Map<String, Value>;

pub fn is_obj(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Object(_)))
}
pub fn is_str(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::String(_)))
}
/// A JSON number as the page's number type: a value written `1.0` or `1e2` is an integer there.
pub fn as_f64(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64(),
        _ => None,
    }
}
/// `typeof v === 'number' && Number.isFinite(v)`
pub fn is_num(v: Option<&Value>) -> bool {
    as_f64(v).is_some_and(f64::is_finite)
}
/// `Number.isInteger(v)`
pub fn is_int(v: Option<&Value>) -> bool {
    as_f64(v).is_some_and(|f| f.is_finite() && f.fract() == 0.0)
}
pub fn num_eq(v: Option<&Value>, n: f64) -> bool {
    as_f64(v) == Some(n)
}

/// `String(number)` in JavaScript.
pub fn number_to_string(f: f64) -> String {
    if f == 0.0 {
        return "0".into();
    }
    if !f.is_finite() {
        return if f.is_nan() { "NaN".into() } else if f > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    let abs = f.abs();
    if (1e-6..1e21).contains(&abs) {
        return format!("{f}");
    }
    // exponent form: 1e-7, 1.5e+21
    let e = format!("{f:e}");
    match e.split_once('e') {
        Some((m, exp)) if !exp.starts_with('-') => format!("{m}e+{exp}"),
        _ => e,
    }
}

/// What a value is when put in a template string: `${value}`.
pub fn to_js_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => number_to_string(n.as_f64().unwrap_or(0.0)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().map(|x| if x.is_null() { String::new() } else { to_js_string(Some(x)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// JavaScript truthiness of a parsed value (`if (data)`).
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// Names every object has in JavaScript (`'toString' in {}` is true). A value that is one of these where the checks look a name up in an
/// object makes the JavaScript answer differently; such a file is left to the JavaScript code.
pub fn is_object_prototype_name(s: &str) -> bool {
    matches!(
        s,
        "constructor" | "hasOwnProperty" | "isPrototypeOf" | "propertyIsEnumerable" | "toLocaleString" | "toString" | "valueOf" | "__proto__" | "__defineGetter__" | "__defineSetter__" | "__lookupGetter__" | "__lookupSetter__"
    )
}

/// The keys of an object in the order JavaScript lists them: names that are array indices ("0", "17") first, ascending, then the rest in
/// the order they were written. (serde_json keeps the written order with `preserve_order`.)
pub fn js_keys(o: &Obj) -> Vec<&String> {
    let index = |k: &str| -> Option<u32> {
        let canonical = k == "0" || (!k.starts_with('0') && !k.is_empty() && k.bytes().all(|b| b.is_ascii_digit()));
        if canonical { k.parse::<u32>().ok().filter(|n| *n != u32::MAX) } else { None }
    };
    let mut numeric: Vec<(u32, &String)> = o.keys().filter_map(|k| index(k).map(|n| (n, k))).collect();
    numeric.sort_by_key(|x| x.0);
    numeric.into_iter().map(|x| x.1).chain(o.keys().filter(|k| index(k).is_none())).collect()
}

/// `Object.entries(o)`
pub fn js_entries(o: &Obj) -> Vec<(&String, &Value)> {
    js_keys(o).into_iter().map(|k| (k, &o[k])).collect()
}
