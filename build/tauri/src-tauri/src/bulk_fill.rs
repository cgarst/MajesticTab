//! Native bulk tab/audio search (`Tools > Bulk search`): runs the automated HTTP search, OpenAPI `x-async-job` polling,
//! and file downloads on a background Tokio task under the platform's background task (`library_task.rs`), staging
//! downloaded files on disk so mobile backgrounding never stalls the run.

use library_read::task::Outcome;
use reqwest::header::{ACCEPT, CONTENT_DISPOSITION, CONTENT_TYPE, LINK};
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);

struct Running;
impl Running {
    fn take() -> Option<Running> {
        (!RUNNING.swap(true, Ordering::SeqCst)).then_some(Running)
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FillTarget {
    pub source_id: String,
    pub source_name: String,
    pub url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FillSong {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub targets: Vec<FillTarget>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FillSongResult {
    pub song_id: String,
    pub state: String, // "downloaded" | "pick" | "missing" | "failed"
    pub label: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub staged_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choose: Option<Value>,
}

#[tauri::command]
pub fn bulk_fill_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub async fn bulk_fill_cleanup(path: String) -> Result<(), String> {
    let _ = fs::remove_dir_all(&path);
    Ok(())
}

fn is_cancelled(sink: &mut dyn library_read::task::TaskSink) -> bool {
    if CANCEL.load(Ordering::SeqCst) {
        return true;
    }
    if sink.cancelled() {
        CANCEL.store(true, Ordering::SeqCst);
        return true;
    }
    false
}

fn link_with_rel(link_header: Option<&str>, base: &Url, wanted: &str) -> Option<Url> {
    let hdr = link_header?;
    for part in hdr.split(',') {
        let mut segs = part.split(';');
        let raw_url = segs.next()?.trim();
        let inner = raw_url.strip_prefix('<')?.strip_suffix('>')?;
        let has_rel = segs.any(|p| {
            let p = p.trim();
            if let Some(rest) = p.strip_prefix("rel=").or_else(|| p.strip_prefix("REL=")) {
                let val = rest.trim_matches('"').trim_matches('\'');
                val.split_whitespace().any(|r| r.eq_ignore_ascii_case(wanted))
            } else {
                false
            }
        });
        if has_rel {
            if let Ok(u) = base.join(inner) {
                return Some(u);
            }
        }
    }
    None
}

fn resolve_ref<'a>(spec: &'a Value, node: &'a Value) -> &'a Value {
    let Some(r) = node.get("$ref").and_then(|v| v.as_str()) else { return node; };
    let Some(ptr) = r.strip_prefix('#') else { return node; };
    let mut cur = spec;
    for seg in ptr.split('/').skip(1) {
        let key = seg.replace("~1", "/").replace("~0", "~");
        if let Some(next) = cur.get(&key) {
            cur = next;
        } else {
            return node;
        }
    }
    cur
}

fn read_pointer<'a>(doc: &'a Value, ptr: &str) -> Option<&'a Value> {
    if ptr.is_empty() {
        return Some(doc);
    }
    if !ptr.starts_with('/') {
        return None;
    }
    let mut cur = doc;
    for raw in ptr.split('/').skip(1) {
        let key = raw.replace("~1", "/").replace("~0", "~");
        cur = match cur {
            Value::Object(m) => m.get(&key)?,
            Value::Array(a) => a.get(key.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(cur)
}

fn match_path_template(template: &str, path: &str) -> bool {
    let t_parts: Vec<&str> = template.trim_matches('/').split('/').filter(|s| !s.is_empty()).collect();
    let p_parts: Vec<&str> = path.trim_matches('/').split('/').filter(|s| !s.is_empty()).collect();
    if t_parts.len() != p_parts.len() {
        return false;
    }
    t_parts
        .iter()
        .zip(p_parts.iter())
        .all(|(t, p)| (t.starts_with('{') && t.ends_with('}')) || t == p)
}

fn find_operation<'a>(spec: &'a Value, target: &Url) -> Option<(&'a Value, &'a Value)> {
    let paths = spec.get("paths")?.as_object()?;
    let target_path = target.path();
    // Exact match first, then template match, then suffix match (reverse-proxy prefix)
    for (tmpl, item) in paths {
        if tmpl == target_path {
            if let Some(op) = item.get("get") {
                return Some((item, op));
            }
        }
    }
    for (tmpl, item) in paths {
        if match_path_template(tmpl, target_path) {
            if let Some(op) = item.get("get") {
                return Some((item, op));
            }
        }
    }
    for (tmpl, item) in paths {
        if target_path.ends_with(tmpl.as_str()) {
            if let Some(op) = item.get("get") {
                return Some((item, op));
            }
        }
    }
    None
}

fn operation_prefix<'a>(spec: &Value, target: &'a Url) -> &'a str {
    let Some(paths) = spec.get("paths").and_then(|v| v.as_object()) else { return ""; };
    let target_path = target.path();
    if paths.contains_key(target_path) || paths.keys().any(|t| match_path_template(t, target_path)) {
        return "";
    }
    for tmpl in paths.keys() {
        if let Some(prefix) = target_path.strip_suffix(tmpl.as_str()) {
            return prefix.trim_end_matches('/');
        }
    }
    ""
}

#[derive(Clone, Debug)]
struct AsyncMapping {
    state: String,
    states: HashMap<String, Vec<String>>,
    status_link: String,
    result_link: String,
    progress_percent: Option<String>,
    progress_step: Option<String>,
    progress_steps: Option<String>,
    progress_label: Option<String>,
    error_ptr: Option<String>,
}

fn parse_async_mapping(op: &Value) -> Result<Option<AsyncMapping>, String> {
    let Some(ext) = op.get("x-async-job") else { return Ok(None); };
    let state = ext.get("state").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let status_link = ext.get("statusLink").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let result_link = ext.get("resultLink").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if state.is_empty() || status_link.is_empty() || result_link.is_empty() {
        return Err("This service described its job incompletely.".into());
    }
    let mut states = HashMap::new();
    if let Some(obj) = ext.get("states").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            let list = match v {
                Value::Array(arr) => arr.iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
                Value::String(s) => vec![s.clone()],
                _ => vec![],
            };
            states.insert(k.clone(), list);
        }
    }
    let p = ext.get("progress");
    Ok(Some(AsyncMapping {
        state,
        states,
        status_link,
        result_link,
        progress_percent: p.and_then(|x| x.get("percent")).and_then(|v| v.as_str()).map(str::to_string),
        progress_step: p.and_then(|x| x.get("step")).and_then(|v| v.as_str()).map(str::to_string),
        progress_steps: p.and_then(|x| x.get("steps")).and_then(|v| v.as_str()).map(str::to_string),
        progress_label: p.and_then(|x| x.get("label")).and_then(|v| v.as_str()).map(str::to_string),
        error_ptr: ext.get("error").and_then(|v| v.as_str()).map(str::to_string),
    }))
}

fn auth_of(spec: &Value, op: &Value) -> (Option<String>, Vec<String>) {
    let sec = op.get("security").or_else(|| spec.get("security")).and_then(|v| v.as_array());
    let Some(schemes) = spec.get("components").and_then(|c| c.get("securitySchemes")).and_then(|v| v.as_object()) else {
        return (None, vec![]);
    };
    let mut query_name = None;
    let mut strip = Vec::new();
    if let Some(reqs) = sec {
        for req in reqs {
            if let Some(obj) = req.as_object() {
                for name in obj.keys() {
                    if let Some(s) = schemes.get(name) {
                        if s.get("type").and_then(|v| v.as_str()) == Some("apiKey")
                            && s.get("in").and_then(|v| v.as_str()) == Some("query")
                        {
                            if let Some(qn) = s.get("name").and_then(|v| v.as_str()) {
                                if query_name.is_none() {
                                    query_name = Some(qn.to_string());
                                }
                                strip.push(qn.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    (query_name, strip)
}

fn link_address(spec: &Value, op: &Value, link_name: &str, body: &Value, origin: &Url) -> Option<String> {
    let responses = op.get("responses")?.as_object()?;
    let prefix = operation_prefix(spec, origin);
    for (code, resp) in responses {
        if !code.starts_with('2') && code != "default" {
            continue;
        }
        let resp = resolve_ref(spec, resp);
        if let Some(links) = resp.get("links").and_then(|v| v.as_object()) {
            if let Some(link_obj) = links.get(link_name).map(|l| resolve_ref(spec, l)) {
                let op_id = link_obj.get("operationId").and_then(|v| v.as_str())?;
                // Find path for operationId
                for (tmpl, item) in spec.get("paths")?.as_object()? {
                    if let Some(target_op) = item.get("get") {
                        if target_op.get("operationId").and_then(|v| v.as_str()) == Some(op_id) {
                            let mut path = format!("{prefix}{tmpl}");
                            let mut query_params: Vec<(String, String)> = Vec::new();
                            if let Some(params) = link_obj.get("parameters").and_then(|v| v.as_object()) {
                                for (k, expr) in params {
                                    let val = if let Some(s) = expr.as_str() {
                                        if let Some(ptr) = s.strip_prefix("$response.body#") {
                                            read_pointer(body, ptr).and_then(|v| match v {
                                                Value::String(st) => Some(st.clone()),
                                                Value::Number(n) => Some(n.to_string()),
                                                _ => None,
                                            })
                                        } else {
                                            Some(s.to_string())
                                        }
                                    } else {
                                        None
                                    };
                                    if let Some(v) = val {
                                        let placeholder = format!("{{{k}}}");
                                        if path.contains(&placeholder) {
                                            path = path.replace(&placeholder, &v);
                                        } else {
                                            query_params.push((k.clone(), v));
                                        }
                                    }
                                }
                            }
                            if let Ok(mut u) = origin.join(&path) {
                                if !query_params.is_empty() {
                                    let mut qp = u.query_pairs_mut();
                                    for (k, v) in query_params {
                                        qp.append_pair(&k, &v);
                                    }
                                }
                                return Some(u.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

fn with_token(address: &str, auth: &Option<(String, String)>) -> String {
    let Some((qn, tok)) = auth else { return address.to_string(); };
    if let Ok(mut u) = Url::parse(address) {
        if !u.query_pairs().any(|(k, _)| k == *qn) {
            u.query_pairs_mut().append_pair(qn, tok);
        }
        return u.to_string();
    }
    address.to_string()
}

fn strip_params(address: &str, names: &[String]) -> String {
    if names.is_empty() {
        return address.to_string();
    }
    if let Ok(mut u) = Url::parse(address) {
        let kept: Vec<(String, String)> = u
            .query_pairs()
            .filter(|(k, _)| !names.iter().any(|n| n == k.as_ref()))
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        u.query_pairs_mut().clear();
        for (k, v) in kept {
            u.query_pairs_mut().append_pair(&k, &v);
        }
        if u.query() == Some("") {
            u.set_query(None);
        }
        return u.to_string();
    }
    address.to_string()
}

fn fold_text(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn confident_choice<'a>(options: &'a [Value], song: &FillSong) -> Option<&'a Value> {
    let want_title = fold_text(&song.title);
    let want_artist = fold_text(&song.artist);
    let hits: Vec<&Value> = options
        .iter()
        .filter(|o| {
            let t = o.get("label").and_then(|v| v.as_str()).map(fold_text).unwrap_or_default();
            let a = o.get("detail").and_then(|v| v.as_str()).map(fold_text).unwrap_or_default();
            t == want_title && (want_artist.is_empty() || a == want_artist)
        })
        .collect();
    if hits.len() == 1 { Some(hits[0]) } else { None }
}

fn filename_from_headers(url: &Url, content_disp: Option<&str>) -> String {
    if let Some(cd) = content_disp {
        for part in cd.split(';') {
            let p = part.trim();
            if let Some(rest) = p.strip_prefix("filename=").or_else(|| p.strip_prefix("FILENAME=")) {
                let clean = rest.trim_matches('"').trim_matches('\'').trim();
                if !clean.is_empty() {
                    return clean.to_string();
                }
            }
        }
    }
    url.path_segments()
        .and_then(|mut s| s.next_back())
        .filter(|s| !s.is_empty())
        .unwrap_or("download")
        .to_string()
}

fn sniff_tab_ext(bytes: &[u8], content_type: &str) -> Option<&'static str> {
    if bytes.starts_with(b"%PDF") { return Some("pdf"); }
    if bytes.starts_with(b"BCFZ") || bytes.starts_with(b"BCFS") { return Some("gpx"); }
    if bytes.starts_with(b"PK") {
        // Check if manifest.json is in the central directory/local headers
        if bytes.windows(13).any(|w| w == b"manifest.json") {
            return Some("mpak");
        }
        return Some("gp");
    }
    if bytes.first() == Some(&0) && bytes.len() > 30 {
        let head = String::from_utf8_lossy(&bytes[1..40.min(bytes.len())]);
        if head.contains("FICHIER GUITAR PRO v3") { return Some("gp3"); }
        if head.contains("FICHIER GUITAR PRO v4") { return Some("gp4"); }
        if head.contains("FICHIER GUITAR PRO v5") { return Some("gp5"); }
    }
    if content_type.to_ascii_lowercase().starts_with("text/plain") {
        return Some("txt");
    }
    None
}

fn is_audio_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".m4a", ".mp4", ".aac", ".mp3", ".ogg", ".opus", ".flac", ".wav", ".webm"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn is_tab_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".gp", ".gp3", ".gp4", ".gp5", ".gpx", ".pdf", ".txt", ".mpak"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

async fn load_spec(client: &Client, cache: &mut HashMap<String, Value>, spec_url: &Url) -> Result<Value, String> {
    let key = spec_url.as_str().to_string();
    if let Some(v) = cache.get(&key) {
        return Ok(v.clone());
    }
    let res = client
        .get(spec_url.clone())
        .header(ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| format!("Could not read service description: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("Service description answered {}", res.status().as_u16()));
    }
    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > 512 * 1024 {
        return Err("Service description is too large.".into());
    }
    let v: Value = serde_json::from_slice(&bytes).map_err(|e| format!("Invalid service description: {e}"))?;
    cache.insert(key, v.clone());
    Ok(v)
}

enum ProbeOutcome {
    Missing,
    File { bytes: Vec<u8>, filename: String, mime: String, source_url: String },
    Choose { title: String, query: String, options: Vec<Value>, addresses: HashMap<String, String> },
}

enum ProbeError {
    Fatal(String),
    Other(String),
}

async fn probe_and_fetch(
    client: &Client,
    spec_cache: &mut HashMap<String, Value>,
    address: &str,
    song: &FillSong,
    audio: bool,
    sink: &mut dyn library_read::task::TaskSink,
    on_progress: &mut (dyn FnMut(Option<f64>, &str) + Send),
) -> Result<ProbeOutcome, ProbeError> {
    let url = Url::parse(address).map_err(|e| ProbeError::Other(e.to_string()))?;
    let res = client
        .get(url.clone())
        .header(ACCEPT, "*/*")
        .send()
        .await
        .map_err(|_| ProbeError::Fatal("Lost contact with the service.".into()))?;

    let status = res.status();
    let link = link_with_rel(res.headers().get(LINK).and_then(|v| v.to_str().ok()), &url, "service-desc");
    let same_origin_link = link.filter(|l| l.origin() == url.origin());

    if !status.is_success() {
        if (status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN) && same_origin_link.is_some() {
            return Err(ProbeError::Fatal("This service needs an access token. Add it to the address.".into()));
        }
        if status == StatusCode::NOT_FOUND {
            return Ok(ProbeOutcome::Missing);
        }
        if let Some(spec_url) = same_origin_link {
            let body_bytes = res.bytes().await.unwrap_or_default();
            let body: Option<Value> = if body_bytes.len() <= 256 * 1024 {
                serde_json::from_slice(&body_bytes).ok()
            } else {
                None
            };
            if let Ok(spec) = load_spec(client, spec_cache, &spec_url).await {
                if let Some((_item, op)) = find_operation(&spec, &url) {
                    if parse_async_mapping(op).ok().flatten().is_some() {
                        let status_key = status.as_u16().to_string();
                        let choices_cfg = op
                            .get("responses")
                            .and_then(|r| r.get(&status_key))
                            .map(|r| resolve_ref(&spec, r))
                            .and_then(|r| r.get("x-choices"))
                            .or_else(|| op.get("x-choices").and_then(|c| c.get(&status_key)));
                        if let Some(choices_cfg) = choices_cfg {
                            if let Some(b) = body.as_ref() {
                                let ptr = choices_cfg.get("items").and_then(|v| v.as_str()).unwrap_or("");
                                let val_ptr = choices_cfg.get("value").and_then(|v| v.as_str()).unwrap_or("");
                                let lbl_ptr = choices_cfg.get("label").and_then(|v| v.as_str()).unwrap_or("");
                                let det_ptr = choices_cfg.get("detail").and_then(|v| v.as_str()).unwrap_or("");
                                let param_name = choices_cfg
                                    .get("parameter")
                                    .or_else(|| choices_cfg.get("param"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("id");
                                let replaces = choices_cfg.get("replaces").and_then(|v| v.as_str());
                                if let Some(arr) = read_pointer(b, ptr).and_then(|v| v.as_array()) {
                                    let mut options = Vec::new();
                                    let mut addresses = HashMap::new();
                                    for item in arr {
                                        let val = read_pointer(item, val_ptr).and_then(|v| match v {
                                            Value::String(s) => Some(s.clone()),
                                            Value::Number(n) => Some(n.to_string()),
                                            _ => None,
                                        });
                                        if let Some(v_str) = val {
                                            let lbl = read_pointer(item, lbl_ptr).and_then(|v| v.as_str()).unwrap_or(&v_str).to_string();
                                            let det = read_pointer(item, det_ptr).and_then(|v| v.as_str()).unwrap_or("").to_string();
                                            let mut next_u = url.clone();
                                            let kept: Vec<(String, String)> = next_u
                                                .query_pairs()
                                                .filter(|(k, _)| k.as_ref() != param_name && replaces.map_or(true, |r| k.as_ref() != r))
                                                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                                                .collect();
                                            next_u.query_pairs_mut().clear();
                                            for (k, v) in kept {
                                                next_u.query_pairs_mut().append_pair(&k, &v);
                                            }
                                            next_u.query_pairs_mut().append_pair(param_name, &v_str);
                                            addresses.insert(v_str.clone(), next_u.to_string());
                                            options.push(json!({ "value": v_str, "label": lbl, "detail": det }));
                                        }
                                    }
                                    if !options.is_empty() {
                                        if let Some(pick) = confident_choice(&options, song) {
                                            if let Some(val) = pick.get("value").and_then(|v| v.as_str()) {
                                                if let Some(next_addr) = addresses.get(val).cloned() {
                                                    if next_addr != address {
                                                        return Box::pin(probe_and_fetch(
                                                            client,
                                                            spec_cache,
                                                            &next_addr,
                                                            song,
                                                            audio,
                                                            sink,
                                                            on_progress,
                                                        ))
                                                        .await;
                                                    }
                                                }
                                            }
                                        }
                                        let title = spec.get("info").and_then(|i| i.get("title")).and_then(|v| v.as_str()).unwrap_or("").to_string();
                                        let query = b.get("query").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                        return Ok(ProbeOutcome::Choose { title, query, options, addresses });
                                    }
                                }
                            }
                        }
                        let msg = body
                            .as_ref()
                            .and_then(|b| b.get("error"))
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("The service answered {}.", status.as_u16()));
                        return Err(ProbeError::Other(msg));
                    }
                }
            }
        }
        return Ok(ProbeOutcome::Missing);
    }

    let ctype = res.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let cdisp = res.headers().get(CONTENT_DISPOSITION).and_then(|v| v.to_str().ok()).map(str::to_string);
    let lower_ct = ctype.to_ascii_lowercase();
    if lower_ct.starts_with("text/html") || lower_ct.starts_with("application/xhtml") {
        return Ok(ProbeOutcome::Missing);
    }

    if lower_ct.contains("json") {
        let Some(spec_url) = same_origin_link else { return Ok(ProbeOutcome::Missing); };
        let body_bytes = res.bytes().await.map_err(|e| ProbeError::Other(e.to_string()))?;
        if body_bytes.len() > 256 * 1024 {
            return Ok(ProbeOutcome::Missing);
        }
        let Ok(mut body) = serde_json::from_slice::<Value>(&body_bytes) else {
            return Ok(ProbeOutcome::Missing);
        };
        let spec = load_spec(client, spec_cache, &spec_url).await.map_err(ProbeError::Other)?;
        let Some((_item, op)) = find_operation(&spec, &url) else { return Ok(ProbeOutcome::Missing); };
        let mapping = parse_async_mapping(op).map_err(ProbeError::Other)?;
        let Some(mapping) = mapping else { return Ok(ProbeOutcome::Missing); };
        let (qname, strip) = auth_of(&spec, op);
        let token = qname
            .as_ref()
            .and_then(|qn| url.query_pairs().find(|(k, _)| k == qn).map(|(_, v)| v.into_owned()));
        let auth = match (qname, token) {
            (Some(qn), Some(t)) => Some((qn, t)),
            _ => None,
        };

        // Poll job
        let mut delay_ms = 1500u64;
        let mut failures = 0u8;
        let mut status_url = String::new();
        let mut peak: Option<f64> = None;
        let result_url = loop {
            if is_cancelled(sink) {
                return Err(ProbeError::Other("Cancelled.".into()));
            }
            let raw_state = read_pointer(&body, &mapping.state).and_then(|v| v.as_str()).unwrap_or("");
            let mut jstate = "unknown";
            for name in ["pending", "running", "done", "failed"] {
                if mapping.states.get(name).is_some_and(|v| v.iter().any(|s| s == raw_state)) {
                    jstate = name;
                    break;
                }
            }
            if let Some(next_st) = link_address(&spec, op, &mapping.status_link, &body, &url) {
                status_url = next_st;
            }
            if jstate == "done" {
                break link_address(&spec, op, &mapping.result_link, &body, &url)
                    .ok_or_else(|| ProbeError::Other("The service finished but gave no file address.".into()))?;
            }
            if jstate == "failed" {
                let msg = mapping
                    .error_ptr
                    .as_ref()
                    .and_then(|p| read_pointer(&body, p))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("The service could not make that file.")
                    .to_string();
                return Err(ProbeError::Other(msg));
            }
            if jstate == "unknown" {
                return Err(ProbeError::Other("The service reported a state this app does not know.".into()));
            }
            let pct = mapping.progress_percent.as_ref().and_then(|p| read_pointer(&body, p)).and_then(|v| v.as_f64());
            let step = mapping.progress_step.as_ref().and_then(|p| read_pointer(&body, p)).and_then(|v| v.as_f64());
            let steps = mapping.progress_steps.as_ref().and_then(|p| read_pointer(&body, p)).and_then(|v| v.as_f64());
            let label = mapping.progress_label.as_ref().and_then(|p| read_pointer(&body, p)).and_then(|v| v.as_str()).unwrap_or("");
            let frac = if jstate == "running" {
                let v = if let (Some(st), Some(sts)) = (step, steps) {
                    if sts > 0.0 && st >= 1.0 {
                        Some(((st - 1.0) + pct.unwrap_or(0.0).clamp(0.0, 100.0) / 100.0) / sts)
                    } else {
                        pct.map(|p| p / 100.0)
                    }
                } else {
                    pct.map(|p| p / 100.0)
                };
                if let Some(f) = v {
                    let clamped = f.clamp(0.0, 1.0);
                    peak = Some(peak.map_or(clamped, |p| p.max(clamped)));
                }
                peak
            } else {
                None
            };
            on_progress(frac, label);
            if status_url.is_empty() {
                return Err(ProbeError::Other("The service gave no address to check the job.".into()));
            }
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            delay_ms = ((delay_ms as f64 * 1.15).round() as u64).min(4000);

            let poll_url = with_token(&status_url, &auth);
            match client.get(&poll_url).header(ACCEPT, "application/json").send().await {
                Ok(r) => {
                    let st = r.status();
                    if st == StatusCode::UNAUTHORIZED || st == StatusCode::FORBIDDEN {
                        return Err(ProbeError::Fatal("The service refused the access token.".into()));
                    }
                    if st == StatusCode::NOT_FOUND {
                        return Err(ProbeError::Fatal("The service no longer has that job.".into()));
                    }
                    if !st.is_success() {
                        failures += 1;
                        if failures >= 3 {
                            return Err(ProbeError::Other(format!("The service answered {}.", st.as_u16())));
                        }
                        continue;
                    }
                    match r.json::<Value>().await {
                        Ok(j) => {
                            body = j;
                            failures = 0;
                        }
                        Err(_) => {
                            failures += 1;
                            if failures >= 3 {
                                return Err(ProbeError::Other("Lost contact with the service.".into()));
                            }
                        }
                    }
                }
                Err(_) => {
                    failures += 1;
                    if failures >= 3 {
                        return Err(ProbeError::Other("Lost contact with the service.".into()));
                    }
                }
            }
        };

        // Download finished result
        let dl_url = with_token(&result_url, &auth);
        let dl_res = client
            .get(&dl_url)
            .header(ACCEPT, "*/*")
            .send()
            .await
            .map_err(|_| ProbeError::Fatal("Lost contact with the service.".into()))?;
        if !dl_res.status().is_success() {
            return Err(ProbeError::Other(format!("That address answered {}.", dl_res.status().as_u16())));
        }
        let dl_mime = dl_res.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        let dl_cd = dl_res.headers().get(CONTENT_DISPOSITION).and_then(|v| v.to_str().ok()).map(str::to_string);
        let dl_parsed = Url::parse(&dl_url).unwrap_or_else(|_| url.clone());
        let filename = filename_from_headers(&dl_parsed, dl_cd.as_deref());
        let bytes = dl_res.bytes().await.map_err(|e| ProbeError::Other(e.to_string()))?.to_vec();
        let source_url = strip_params(address, &strip);
        return Ok(ProbeOutcome::File { bytes, filename, mime: dl_mime, source_url });
    }

    // Direct binary response
    let bytes = res.bytes().await.map_err(|e| ProbeError::Other(e.to_string()))?.to_vec();
    let mut name = filename_from_headers(&url, cdisp.as_deref());
    if audio {
        if !is_audio_filename(&name) {
            if !lower_ct.starts_with("audio/") {
                return Ok(ProbeOutcome::Missing);
            }
            let stem = name.rsplit_once('.').map(|(s, _)| s).filter(|s| !s.is_empty()).unwrap_or("audio");
            let ext = if lower_ct.contains("mpeg") { "mp3" } else { "m4a" };
            name = format!("{stem}.{ext}");
        }
    } else if !is_tab_filename(&name) {
        let Some(ext) = sniff_tab_ext(&bytes, &ctype) else {
            return Ok(ProbeOutcome::Missing);
        };
        let stem = name.rsplit_once('.').map(|(s, _)| s).filter(|s| !s.is_empty()).unwrap_or("tab-from-url");
        name = format!("{stem}.{ext}");
    }
    Ok(ProbeOutcome::File {
        bytes,
        filename: name,
        mime: ctype,
        source_url: address.to_string(),
    })
}

#[tauri::command]
pub async fn bulk_fill_run(
    app: AppHandle,
    mode: String,
    songs: Vec<FillSong>,
    on_event: Channel<Value>,
) -> Result<Value, String> {
    let guard = Running::take().ok_or_else(|| "A search is already running".to_string())?;
    CANCEL.store(false, Ordering::SeqCst);

    let staging_dir: PathBuf = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("bulk-fill-staging");
    let _ = fs::remove_dir_all(&staging_dir);
    fs::create_dir_all(&staging_dir).map_err(|e| e.to_string())?;

    let audio = mode == "audio";
    let title = if audio { "Searching for audio" } else { "Searching for tabs" };
    let mut sink = crate::library_task::sink_with_id(&app, "bulk-fill");
    let total = songs.len();
    sink.begin(title, &format!("0 of {total}"));

    let client = Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;

    let mut spec_cache: HashMap<String, Value> = HashMap::new();
    let mut results: Vec<FillSongResult> = Vec::with_capacity(total);
    let mut fatal_error: Option<String> = None;

    for (idx, song) in songs.iter().enumerate() {
        let _keep = &guard;
        if is_cancelled(sink.as_mut()) {
            break;
        }
        let n = idx + 1;
        let pct = ((n * 100) / total.max(1)).min(100) as u8;
        sink.update(&format!("{n} of {total} · {}", song.title), pct, false);

        let mut settled: Option<FillSongResult> = None;
        let mut last_error = String::new();

        for (src_idx, target) in song.targets.iter().enumerate() {
            if is_cancelled(sink.as_mut()) {
                break;
            }
            let _ = on_event.send(json!({
                "type": "song",
                "songId": song.id,
                "state": "searching",
                "label": target.source_name,
                "sourceId": target.source_id,
                "fraction": Value::Null,
            }));

            let mut on_prog = |frac: Option<f64>, lbl: &str| {
                let label = if lbl.is_empty() { target.source_name.as_str() } else { lbl };
                let _ = on_event.send(json!({
                    "type": "song",
                    "songId": song.id,
                    "state": "searching",
                    "label": label,
                    "sourceId": target.source_id,
                    "fraction": frac,
                }));
            };

            match probe_and_fetch(&client, &mut spec_cache, &target.url, song, audio, sink.as_mut(), &mut on_prog).await {
                Ok(ProbeOutcome::Missing) => continue,
                Ok(ProbeOutcome::File { bytes, filename, mime, source_url }) => {
                    let safe_id: String = song.id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
                    let safe_fn: String = filename.chars().map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c }).collect();
                    let file_path = staging_dir.join(format!("{safe_id}_{safe_fn}"));
                    if let Err(e) = fs::write(&file_path, &bytes) {
                        last_error = format!("Could not save downloaded file: {e}");
                        continue;
                    }
                    let res = FillSongResult {
                        song_id: song.id.clone(),
                        state: "downloaded".into(),
                        label: filename.clone(),
                        message: String::new(),
                        staged_path: Some(file_path.to_string_lossy().into_owned()),
                        filename: Some(filename),
                        mime: Some(mime),
                        source_url: Some(source_url),
                        choose: None,
                    };
                    let _ = on_event.send(json!({ "type": "settled", "result": res }));
                    settled = Some(res);
                    break;
                }
                Ok(ProbeOutcome::Choose { title, query, options, addresses }) => {
                    let res = FillSongResult {
                        song_id: song.id.clone(),
                        state: "pick".into(),
                        label: String::new(),
                        message: String::new(),
                        staged_path: None,
                        filename: None,
                        mime: None,
                        source_url: None,
                        choose: Some(json!({
                            "title": title,
                            "query": query,
                            "options": options,
                            "sourceIndex": src_idx,
                            "sourceId": target.source_id,
                            "addresses": addresses,
                        })),
                    };
                    let _ = on_event.send(json!({ "type": "settled", "result": res }));
                    settled = Some(res);
                    break;
                }
                Err(ProbeError::Fatal(msg)) => {
                    fatal_error = Some(msg);
                    break;
                }
                Err(ProbeError::Other(msg)) => {
                    if msg == "Cancelled." {
                        break;
                    }
                    last_error = msg;
                }
            }
        }

        if fatal_error.is_some() || is_cancelled(sink.as_mut()) {
            break;
        }
        if let Some(res) = settled {
            results.push(res);
        } else {
            let res = FillSongResult {
                song_id: song.id.clone(),
                state: if last_error.is_empty() { "missing".into() } else { "failed".into() },
                label: String::new(),
                message: last_error,
                staged_path: None,
                filename: None,
                mime: None,
                source_url: None,
                choose: None,
            };
            let _ = on_event.send(json!({ "type": "settled", "result": res }));
            results.push(res);
        }
    }

    if let Some(err) = fatal_error {
        sink.end(Outcome::Error, &err);
        return Ok(json!({
            "status": "error",
            "error": err,
            "stagingDir": staging_dir.to_string_lossy(),
            "results": results,
        }));
    }
    if is_cancelled(sink.as_mut()) {
        sink.end(Outcome::Cancelled, "Search cancelled");
        return Ok(json!({
            "status": "cancelled",
            "stagingDir": staging_dir.to_string_lossy(),
            "results": results,
        }));
    }

    let found = results.iter().filter(|r| r.state == "downloaded").count();
    sink.end(Outcome::Done, &format!("Found {found} {}", if found == 1 { "file" } else { "files" }));
    Ok(json!({
        "status": "done",
        "stagingDir": staging_dir.to_string_lossy(),
        "results": results,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_song(title: &str, artist: &str) -> FillSong {
        FillSong {
            id: "s1".into(),
            title: title.into(),
            artist: artist.into(),
            targets: vec![],
        }
    }

    #[test]
    fn tab_confident_choice_requires_single_exact_match() {
        let song = test_song("Pull Me Under", "Dream Theater");
        let single = vec![
            json!({ "label": "Pull Me Under", "detail": "Dream Theater", "value": "1" }),
            json!({ "label": "Pull Me Under (Live)", "detail": "Dream Theater", "value": "2" }),
        ];
        assert_eq!(confident_choice(&single, &song).and_then(|v| v.get("value")).and_then(|v| v.as_str()), Some("1"));

        let dup = vec![
            json!({ "label": "Pull Me Under", "detail": "Dream Theater", "value": "1" }),
            json!({ "label": "Pull Me Under", "detail": "Dream Theater", "value": "3" }),
        ];
        assert!(confident_choice(&dup, &song).is_none());
    }

    #[test]
    fn link_address_adds_query_parameters_and_prefix() {
        let spec = json!({
            "paths": {
                "/api/audio": {
                    "get": {
                        "responses": {
                            "202": {
                                "links": {
                                    "status": { "$ref": "#/components/links/JobStatus" }
                                }
                            }
                        }
                    }
                },
                "/api/job": {
                    "get": { "operationId": "getJob" }
                }
            },
            "components": {
                "links": {
                    "JobStatus": {
                        "operationId": "getJob",
                        "parameters": {
                            "id": "$response.body#/id",
                            "output": "$response.body#/output"
                        }
                    }
                }
            }
        });
        let origin = Url::parse("http://svc.test:8080/proxy/gp/api/audio?q=x").unwrap();
        let (_, op) = find_operation(&spec, &origin).unwrap();
        let body = json!({ "id": "vAAAAAAAAAAA", "output": "best" });
        let url = link_address(&spec, op, "status", &body, &origin).unwrap();
        let parsed = Url::parse(&url).unwrap();
        assert_eq!(parsed.path(), "/proxy/gp/api/job");
        let pairs: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        assert_eq!(pairs.get("id").map(String::as_str), Some("vAAAAAAAAAAA"));
        assert_eq!(pairs.get("output").map(String::as_str), Some("best"));
    }
}
