//! Naming and fingerprint rules of the song-folder layout: a port of src/storage/layoutNames.js and the string rules the reconcile
//! depends on. JavaScript compares, sorts and hashes strings by UTF-16 code unit, Rust by UTF-8 byte; the two orders differ for a
//! character outside the Basic Multilingual Plane against one in U+E000..U+FFFF, so every comparison here goes through `cmp16`.

use std::cmp::Ordering;
use unicode_normalization::{is_nfc, UnicodeNormalization};

/// JavaScript's default string order (UTF-16 code units).
pub fn cmp16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

pub fn sort16(items: &mut [String]) {
    items.sort_by(|a, b| cmp16(a, b));
}

/// `string.length` in JavaScript.
pub fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The characters JavaScript's `trim`, `trimEnd` and `\s` treat as white space. Not Rust's `char::is_whitespace`:
/// that has U+0085 and lacks U+FEFF.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | '\u{20}' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `foldName`: NFC, then lower case.
pub fn fold_name(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

pub fn base_of(path: &str) -> &str {
    &path[path.rfind('/').map_or(0, |i| i + 1)..]
}

/// The folder part of a path, "" at the top.
pub fn parent_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

/// The extension after the last dot (lower case), "" when there is none or the dot is first.
pub fn ext_of(name: &str) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 => name[i + 1..].to_lowercase(),
        _ => String::new(),
    }
}

/// Files no reader or fingerprint sees: a writer's temporary file and the file managers' own droppings.
pub fn is_invisible_file(path: &str) -> bool {
    let name = base_of(path);
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".part") || name.starts_with("._") || matches!(lower.as_str(), ".ds_store" | "thumbs.db" | "desktop.ini")
}

const MAX_NAME_CHARS: usize = 100;
const MAX_NAME_BYTES: usize = 240;

fn is_invalid_char(c: char) -> bool {
    matches!(c, '\\' | '/' | '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
        | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}' | '\u{fffe}' | '\u{ffff}')
}

fn is_reserved_windows_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("");
    let stem = stem.trim_end_matches(is_js_space).to_ascii_lowercase();
    if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul" | "conin$" | "conout$") {
        return true;
    }
    let mut chars = stem.chars();
    let head: String = chars.by_ref().take(3).collect();
    matches!(head.as_str(), "com" | "lpt") && matches!((chars.next(), chars.next()), (Some('0'..='9' | '¹' | '²' | '³'), None))
}

/// What is wrong with `name` as one segment of the layout, as the codes layoutNames.js uses (empty when it is fine).
pub fn layout_name_problems(name: &str, folder: bool) -> Vec<&'static str> {
    let mut out = Vec::new();
    if name.trim_matches(is_js_space).is_empty() {
        out.push("empty");
        return out;
    }
    if name.chars().any(is_invalid_char) {
        out.push("invalid-character");
    }
    if !is_nfc(name) {
        out.push("not-nfc");
    }
    if name.ends_with(' ') || name.ends_with('.') {
        out.push("trailing-space-or-dot");
    }
    if name.starts_with(is_js_space) {
        out.push("leading-space");
    }
    if name.starts_with('.') {
        out.push("leading-dot");
    }
    if is_reserved_windows_name(name) {
        out.push("reserved-windows-name");
    }
    if len16(name) > MAX_NAME_CHARS || name.len() > MAX_NAME_BYTES {
        out.push("too-long");
    }
    if folder && name.to_ascii_lowercase().ends_with(".mpak") {
        out.push("mpak-suffix");
    }
    out
}

/// What `checkStorePath` (contract.js) refuses, with its message; None for a safe path.
pub fn check_store_path(path: &str) -> Option<String> {
    if path.is_empty() {
        return Some("Path is empty".into());
    }
    if len16(path) > 900 {
        let head: Vec<u16> = path.encode_utf16().take(40).collect();
        return Some(format!("Path is too long: {}…", String::from_utf16_lossy(&head)));
    }
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Some(format!("Unsafe path: {path}"));
        }
        if seg.chars().any(|c| matches!(c, '\\' | '\u{0}'..='\u{1f}' | '\u{7f}' | ':' | '*' | '?' | '"' | '<' | '>' | '|')) {
            return Some(format!("Unsafe character in path: {path}"));
        }
        if len16(seg) > 200 {
            return Some(format!("Path segment is too long: {path}"));
        }
        if seg.ends_with(' ') || seg.ends_with('.') {
            return Some(format!("Path segment ends in a space or dot: {path}"));
        }
    }
    None
}

/// cyrb53, as layoutNames.js: a 53-bit change detector over UTF-16 code units (not a content hash).
pub fn cyrb53(s: &str) -> String {
    let (mut h1, mut h2) = (0xdead_beefu32 as i32, 0x41c6_ce57u32 as i32);
    for ch in s.encode_utf16() {
        h1 = (h1 ^ ch as i32).wrapping_mul(2654435761u32 as i32);
        h2 = (h2 ^ ch as i32).wrapping_mul(1597334677u32 as i32);
    }
    h1 = (h1 ^ ((h1 as u32) >> 16) as i32).wrapping_mul(2246822507u32 as i32) ^ (h2 ^ ((h2 as u32) >> 13) as i32).wrapping_mul(3266489909u32 as i32);
    h2 = (h2 ^ ((h2 as u32) >> 16) as i32).wrapping_mul(2246822507u32 as i32) ^ (h1 ^ ((h1 as u32) >> 13) as i32).wrapping_mul(3266489909u32 as i32);
    let n = 4294967296u64 * (2097151 & h2) as u64 + h1 as u32 as u64;
    to_base36(n)
}

fn to_base36(mut n: u64) -> String {
    if n == 0 {
        return "0".into();
    }
    let mut digits = Vec::new();
    while n > 0 {
        digits.push(char::from_digit((n % 36) as u32, 36).unwrap());
        n /= 36;
    }
    digits.iter().rev().collect()
}

/// `listingFingerprint`: path, size and version of each visible file in a fixed order, so any change gives another value.
pub fn listing_fingerprint<'a>(entries: impl Iterator<Item = (&'a str, u64, &'a str)>) -> String {
    let mut lines: Vec<String> = entries.filter(|(p, _, _)| !is_invisible_file(p)).map(|(p, size, version)| format!("{p}\n{size}\n{version}")).collect();
    sort16(&mut lines);
    format!("{}:{}", lines.len(), cyrb53(&lines.join("\u{0}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_order_differs_from_utf8_order() {
        // U+1D11E is a surrogate pair (D834 DD1E) in UTF-16, so it sorts before U+FF71; in UTF-8 it sorts after
        assert_eq!(cmp16("\u{1d11e}", "\u{ff71}"), Ordering::Less);
        assert_eq!("\u{1d11e}".cmp("\u{ff71}"), Ordering::Greater);
    }

    #[test]
    fn name_problems() {
        assert_eq!(layout_name_problems("CON.txt", false), vec!["reserved-windows-name"]);
        assert_eq!(layout_name_problems("COM1", false), vec!["reserved-windows-name"]);
        assert_eq!(layout_name_problems("COM10", false), Vec::<&str>::new());
        assert_eq!(layout_name_problems(" ", false), vec!["empty"]);
        assert_eq!(layout_name_problems("a.mpak", true), vec!["mpak-suffix"]);
        assert_eq!(layout_name_problems("e\u{301}", false), vec!["not-nfc"]);
        assert_eq!(layout_name_problems("\u{feff}x", false), vec!["invalid-character", "leading-space"]);
    }

    #[test]
    fn store_path_messages() {
        assert_eq!(check_store_path("a/b?.gp").as_deref(), Some("Unsafe character in path: a/b?.gp"));
        assert_eq!(check_store_path("a/b ").as_deref(), Some("Path segment ends in a space or dot: a/b "));
        assert_eq!(check_store_path("a/b.gp"), None);
    }
}
