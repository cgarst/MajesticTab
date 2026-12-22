//! The one client of a search provider's API: the shape of the Invidious API, with tabs added in the same style. A single
//! search (`provider_step`), bulk search (`bulk_fill.rs`) and web access (`host.rs`) all go through `step`; the page
//! knows only how to tell such an address apart (`src/urlImport/providerApi.js`).
//!
//!   GET <base>/api/v1/search?q=<words>&type=video|tab   a list of matches
//!   GET <base>/api/v1/videos/<videoId>?local=true       a video's streams (adaptiveFormats)
//!   GET <base>/api/v1/tabs/<tabId>                      a tab's files (formats); not part of Invidious
//!
//! A server that has to make a file first answers a videos or tabs address with 202, Retry-After (seconds), an optional
//! Location to ask instead, and an optional {progress (0 to 1), label}. A provider's user name and password go as HTTP
//! Basic, and only under the provider's own address. What a server must do is written in docs/guide/provider-api.html.

use base64::Engine;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, LOCATION, RETRY_AFTER};
use reqwest::{Client, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

const SEARCH_PATH: &str = "/api/v1/search";
const MAX_MATCHES: usize = 12;
const MAX_FILE: u64 = 250 * 1024 * 1024; // MAX_AUDIO_BYTES in the page
const MAX_JSON: usize = 1024 * 1024;
const TRIES: u64 = 3;
const DEFAULT_WAIT: u64 = 2;
const MAX_WAIT: u64 = 30;
const TAB_EXTENSIONS: [&str; 8] = ["gp", "gp3", "gp4", "gp5", "gpx", "pdf", "txt", "mpak"];

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Provider {
    pub url_template: String,
    pub username: String,
    pub password: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Match {
    pub label: String,
    pub detail: String,
    pub value: String,
    pub address: String,
    /// A video's length, when the server gives it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub views: Option<u64>,
}

#[derive(Debug)]
pub enum Step {
    Matches { query: String, matches: Vec<Match> },
    Missing,
    Pending { progress: Option<f64>, label: String, retry_after: u64, address: String },
    File { bytes: Vec<u8>, filename: String, mime: String, source_url: String },
}

#[derive(Debug, PartialEq)]
pub enum ApiError {
    /// No connection or a refused login: a run of many songs stops.
    Fatal(String),
    Other(String),
}

impl ApiError {
    pub fn message(&self) -> &str {
        match self {
            ApiError::Fatal(m) | ApiError::Other(m) => m,
        }
    }
}

fn lost() -> ApiError {
    ApiError::Fatal("Lost contact with the service.".into())
}

pub fn client() -> Result<Client, String> {
    // reqwest drops Authorization on a redirect to another host
    Client::builder().connect_timeout(Duration::from_secs(20)).timeout(Duration::from_secs(300)).build().map_err(|e| e.to_string())
}

/// The API's base address from a provider's search address (with %s for the search words), or None when it is not of this shape.
pub fn api_base(template: &str) -> Option<Url> {
    let text = template.trim();
    if text.is_empty() {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    let text = if lower.starts_with("http://") || lower.starts_with("https://") { text.to_string() } else { format!("https://{text}") };
    let mut url = Url::parse(&text.replace("%s", "__words__")).ok()?;
    let path = url.path().trim_end_matches('/');
    let base = path.strip_suffix(SEARCH_PATH)?.to_string();
    if !url.query_pairs().any(|(k, v)| k == "q" && v == "__words__") {
        return None;
    }
    url.set_path(&base);
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

fn under(base: &Url, url: &Url) -> bool {
    url.origin() == base.origin() && url.path().starts_with(&format!("{}/", base.path().trim_end_matches('/')))
}

fn join(base: &Url, rest: &str) -> String {
    format!("{}{rest}", base.as_str().trim_end_matches('/'))
}

fn search_address(base: &Url, query: &str, kind: &str) -> Url {
    let mut url = Url::parse(&join(base, SEARCH_PATH)).expect("a base address takes a path");
    url.query_pairs_mut().append_pair("q", query).append_pair("type", kind);
    url
}

fn item_address(base: &Url, audio: bool, id: &str) -> String {
    let mut url = Url::parse(&join(base, "/api/v1")).expect("a base address takes a path");
    if let Ok(mut segments) = url.path_segments_mut() {
        segments.push(if audio { "videos" } else { "tabs" }).push(id);
    }
    if audio {
        url.query_pairs_mut().append_pair("local", "true");
    }
    url.into()
}

/// The 11-character id of a video link, or None.
fn video_id(text: &str) -> Option<&str> {
    let is_id = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    for marker in ["youtu.be/", "?v=", "&v=", "/shorts/", "/embed/", "/live/"] {
        if let Some(at) = text.find(marker) {
            let rest = &text[at + marker.len()..];
            let end = rest.find(|c| !is_id(c)).unwrap_or(rest.len());
            if end == 11 {
                return Some(&rest[..end]);
            }
        }
    }
    None
}

/// What to ask for `input`: an address of this provider's API as it is, else `input` as search words or a video link.
fn target(base: &Url, input: &str, audio: bool) -> Result<Url, ApiError> {
    let kind = if audio { "video" } else { "tab" };
    if let Ok(url) = Url::parse(input) {
        if under(base, &url) {
            if url.path().ends_with(SEARCH_PATH) {
                let query = url.query_pairs().find(|(k, _)| k == "q").map(|(_, v)| v.into_owned()).unwrap_or_default();
                return Ok(search_address(base, &query, kind));
            }
            return Ok(url);
        }
    }
    if audio {
        if let Some(id) = video_id(input) {
            return Url::parse(&item_address(base, true, id)).map_err(|e| ApiError::Other(e.to_string()));
        }
    }
    Ok(search_address(base, input.trim(), kind))
}

fn authorization(provider: &Provider) -> Option<String> {
    if provider.username.is_empty() && provider.password.is_empty() {
        return None;
    }
    let pair = format!("{}:{}", provider.username, provider.password);
    Some(format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(pair)))
}

async fn get(client: &Client, provider: &Provider, base: &Url, url: Url, accept: &str) -> Result<Response, ApiError> {
    let mine = under(base, &url) || url.origin() == base.origin();
    let mut request = client.get(url).header(ACCEPT, accept);
    if let (true, Some(value)) = (mine, authorization(provider)) {
        request = request.header(AUTHORIZATION, value);
    }
    request.send().await.map_err(|_| lost())
}

/// A JSON answer. An error status gives the server's own message.
async fn json_of(res: Response) -> Result<Value, ApiError> {
    let status = res.status();
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return Err(ApiError::Fatal("The service refused the user name or password.".into()));
    }
    let bytes = read(res, MAX_JSON as u64).await?;
    let body = serde_json::from_slice::<Value>(&bytes).ok();
    if let (true, Some(body)) = (status.is_success(), body.clone()) {
        return Ok(body);
    }
    let said = body.as_ref().and_then(|b| b.get("error")).and_then(Value::as_str).filter(|s| !s.is_empty());
    Err(ApiError::Other(said.map(str::to_string).unwrap_or_else(|| format!("The service answered {}.", status.as_u16()))))
}

async fn read(mut res: Response, max: u64) -> Result<Vec<u8>, ApiError> {
    let too_large = || ApiError::Other("That file is too large.".into());
    if res.content_length().is_some_and(|n| n > max) {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| ApiError::Other("The download stopped before the end.".into()))? {
        if (bytes.len() + chunk.len()) as u64 > max {
            return Err(too_large());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number(value: Option<&Value>) -> Option<u64> {
    value.and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
}

/// A video's title without "(Official Video)" and the like.
fn without_extras(title: &str) -> String {
    const WORDS: [&str; 11] = ["official", "video", "audio", "lyric", "lyrics", "visualizer", "visualiser", "remaster", "remastered", "hd", "4k"];
    let mut out = String::new();
    let mut rest = title;
    while let Some(open) = rest.find(['(', '[']) {
        let Some(close) = rest[open..].find([')', ']']).map(|n| open + n) else { break };
        let inside = rest[open + 1..close].to_lowercase();
        if inside.split(|c: char| !c.is_alphanumeric()).any(|w| WORDS.contains(&w)) {
            out.push_str(rest[..open].trim_end());
        } else {
            out.push_str(&rest[..=close]);
        }
        rest = &rest[close + 1..];
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// A video's song and artist, as far as its title and channel name say.
fn video_names(title: &str, author: &str) -> (String, String) {
    let title = without_extras(title);
    let mut channel = author.trim();
    let lower = channel.to_ascii_lowercase();
    for suffix in ["- topic", "vevo", " official"] {
        if lower.ends_with(suffix) {
            channel = channel[..channel.len() - suffix.len()].trim_end();
            break;
        }
    }
    // "Artist - Song" or the reverse: split only where the channel says which side is the artist
    let split = [" - ", " – ", " — "].iter().filter_map(|d| title.split_once(d)).min_by_key(|(left, _)| left.len());
    let is = |side: &str| side.trim().to_lowercase() == channel.to_lowercase();
    let label = match split {
        Some((left, right)) if is(left) => right.trim(),
        Some((left, right)) if is(right) => left.trim(),
        _ => title.as_str(),
    };
    (label.to_string(), channel.to_string())
}

fn matches_of(body: &Value, base: &Url, audio: bool) -> Vec<Match> {
    let key = if audio { "videoId" } else { "tabId" };
    body.as_array()
        .into_iter()
        .flatten()
        .filter(|m| if audio { text(m, "type") != "tab" && m.get("liveNow") != Some(&Value::Bool(true)) } else { text(m, "type") == "tab" })
        .filter_map(|m| {
            let id = m.get(key)?.as_str()?;
            let title = m.get("title")?.as_str()?;
            let (label, detail) = if audio { video_names(title, text(m, "author")) } else { (title.to_string(), text(m, "author").to_string()) };
            let seconds = if audio { number(m.get("lengthSeconds")).filter(|n| *n > 0) } else { None };
            Some(Match { label, detail, value: id.to_string(), address: item_address(base, audio, id), seconds, views: number(m.get("viewCount")) })
        })
        .take(MAX_MATCHES)
        .collect()
}

/// The audio stream to take: AAC in MP4, the video's own language, not level-compressed, the best bitrate.
fn pick_stream(formats: &Value) -> Option<&Value> {
    formats
        .as_array()?
        .iter()
        .filter(|f| {
            let kind = text(f, "type").to_ascii_lowercase();
            !text(f, "url").is_empty() && (kind.starts_with("audio/mp4") || kind.starts_with("audio/m4a")) && kind.contains("mp4a.40.2")
        })
        .max_by_key(|f| {
            let url = text(f, "url").to_ascii_lowercase().replace("%3d", "=");
            let compressed = url.split_once("xtags=").is_some_and(|(_, tags)| tags.split('&').next().is_some_and(|t| t.contains("drc")));
            let dubbed = f.get("audioTrack").is_some_and(|t| t.get("audioIsDefault") != Some(&Value::Bool(true)));
            (!compressed, !dubbed, number(f.get("bitrate")).unwrap_or(0))
        })
}

/// The tab file to take: the server lists them best first, so the first of a kind the app opens.
fn pick_tab(formats: &Value) -> Option<&Value> {
    formats.as_array()?.iter().find(|f| !text(f, "url").is_empty() && TAB_EXTENSIONS.contains(&text(f, "container").to_ascii_lowercase().as_str()))
}

fn clean_name(artist: &str, title: &str) -> String {
    let joined = [artist, title].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" - ");
    let safe: String = joined.chars().map(|c| if c.is_control() || "\\/:*?\"<>|".contains(c) { ' ' } else { c }).collect();
    safe.trim().chars().take(150).collect()
}

/// What a check of a provider found: "ok", "login" (it wants one, or refused it), "none" (something answers, but not this API)
/// or "unreachable". `tabs` and `audio` are false only when the server showed it has no such search.
#[derive(Debug, Serialize, PartialEq)]
pub struct Probe {
    pub access: &'static str,
    pub tabs: bool,
    pub audio: bool,
}

/// One search of each kind, to see whether an address is a provider before it is saved.
pub async fn probe(client: &Client, provider: &Provider) -> Probe {
    let only = |access| Probe { access, tabs: true, audio: true };
    let Some(base) = api_base(&provider.url_template) else { return only("none") };
    let (mut listed, mut down, mut has) = (false, 0, [true, true]);
    for (i, (kind, query)) in [("tab", "Carulli Duo No 2 In G Major"), ("video", "music")].into_iter().enumerate() {
        let Ok(res) = get(client, provider, &base, search_address(&base, query, kind), "application/json").await else { return only("unreachable") };
        match res.status() {
            StatusCode::UNAUTHORIZED => return only("login"),
            StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND => has[i] = false,
            StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT => down += 1,
            status if status.is_success() => match json_of(res).await.ok().as_ref().and_then(Value::as_array) {
                Some(list) => {
                    listed = true;
                    // A plain Invidious server answers a tab search with videos
                    if kind == "tab" && !list.is_empty() {
                        has[i] = list.iter().any(|m| text(m, "type") == "tab");
                    }
                }
                None => has[i] = false,
            },
            _ => has[i] = false,
        }
    }
    let access = if listed { "ok" } else if down > 0 { "unreachable" } else { "none" };
    Probe { access, tabs: has[0], audio: has[1] }
}

/// One step: the matches of a search, a finished file, or "not ready yet" (ask `address` again after `retry_after` seconds).
/// `input` is search words, a video link, or an address this returned. `audio` asks for sound rather than a tab.
pub async fn step(client: &Client, provider: &Provider, input: &str, audio: bool) -> Result<Step, ApiError> {
    let base = api_base(&provider.url_template).ok_or_else(|| ApiError::Other("That is not an API provider.".into()))?;
    let url = target(&base, input, audio)?;
    let searching = url.path().ends_with(SEARCH_PATH);
    let res = get(client, provider, &base, url.clone(), "application/json").await?;
    if res.status() == StatusCode::NOT_FOUND {
        return Ok(Step::Missing);
    }
    if searching {
        let query = url.query_pairs().find(|(k, _)| k == "q").map(|(_, v)| v.into_owned()).unwrap_or_default();
        let matches = matches_of(&json_of(res).await?, &base, audio);
        return Ok(if matches.is_empty() { Step::Missing } else { Step::Matches { query, matches } });
    }

    if res.status() == StatusCode::ACCEPTED {
        let header = |name| res.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
        let retry_after = header(RETRY_AFTER).and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_WAIT).clamp(1, MAX_WAIT);
        let address = header(LOCATION).and_then(|l| url.join(&l).ok()).filter(|next| under(&base, next)).unwrap_or_else(|| url.clone()).into();
        let body = read(res, MAX_JSON as u64).await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).unwrap_or(Value::Null);
        let progress = body.get("progress").and_then(Value::as_f64).map(|p| p.clamp(0.0, 1.0));
        return Ok(Step::Pending { progress, label: text(&body, "label").to_string(), retry_after, address });
    }

    let found = json_of(res).await?;
    let format = if audio { found.get("adaptiveFormats").and_then(pick_stream) } else { found.get("formats").and_then(pick_tab) };
    let Some(format) = format else {
        let message = if audio { "The service has no audio this app can play for that video." } else { "The service has no tab file this app can open." };
        return Err(ApiError::Other(message.into()));
    };
    let length = number(format.get("clen"));
    if length.is_some_and(|n| n > MAX_FILE) {
        return Err(ApiError::Other("That file is too large.".into()));
    }
    let file = url.join(text(format, "url")).map_err(|e| ApiError::Other(e.to_string()))?;
    let mut attempt = 1;
    let res = loop {
        let res = get(client, provider, &base, file.clone(), "*/*").await?;
        if res.status().is_success() {
            break res;
        }
        if attempt >= TRIES {
            return Err(ApiError::Other(format!("The service refused the file ({}).", res.status().as_u16())));
        }
        tokio::time::sleep(Duration::from_secs(2 * attempt)).await;
        attempt += 1;
    };
    let mime = if audio { "audio/mp4".to_string() } else { res.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string() };
    let bytes = read(res, MAX_FILE).await?;
    if length.is_some_and(|n| n != bytes.len() as u64) {
        return Err(ApiError::Other("The download stopped before the end.".into()));
    }
    let (title, artist) = if audio { video_names(text(&found, "title"), text(&found, "author")) } else { (text(&found, "title").into(), text(&found, "author").into()) };
    let extension = if audio { "m4a".to_string() } else { text(format, "container").to_ascii_lowercase() };
    let name = clean_name(&artist, &title);
    let name = if name.is_empty() { if audio { "audio".to_string() } else { "tab".to_string() } } else { name };
    // The item's own address: the one asked may carry what a server added to Location
    let mut source = url.clone();
    source.set_query(audio.then_some("local=true"));
    Ok(Step::File { bytes, filename: format!("{name}.{extension}"), mime, source_url: source.into() })
}

/// A step as the page reads it. A file is left out of the JSON: each way to the page carries the bytes its own way.
pub fn describe(step: &Step) -> Value {
    match step {
        Step::Matches { query, matches } => serde_json::json!({ "status": "matches", "query": query, "matches": matches }),
        Step::Missing => serde_json::json!({ "status": "missing" }),
        Step::Pending { progress, label, retry_after, address } => {
            serde_json::json!({ "status": "pending", "progress": progress, "label": label, "retryAfter": retry_after, "address": address })
        }
        Step::File { filename, mime, source_url, .. } => {
            serde_json::json!({ "status": "file", "filename": filename, "mime": mime, "sourceUrl": source_url })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn provider(template: &str) -> Provider {
        Provider { url_template: template.into(), username: "me".into(), password: "pässword".into() }
    }

    #[test]
    fn a_provider_is_told_apart_by_its_search_address() {
        assert_eq!(api_base("http://h.test/api/v1/search?q=%s").unwrap().as_str(), "http://h.test/");
        assert_eq!(api_base("h.test/sub/api/v1/search?q=%s&type=video").unwrap().as_str(), "https://h.test/sub");
        assert!(api_base("http://h.test/search?q=%s").is_none());
        assert!(api_base("http://h.test/api/v1/search?q=fixed").is_none());
    }

    #[test]
    fn what_is_asked_stays_under_the_provider() {
        let base = api_base("http://h.test/api/v1/search?q=%s").unwrap();
        let asked = |input: &str, audio| target(&base, input, audio).unwrap().to_string();
        assert_eq!(asked("A B", false), "http://h.test/api/v1/search?q=A+B&type=tab");
        assert_eq!(asked("http://h.test/api/v1/search?q=A+B", true), "http://h.test/api/v1/search?q=A+B&type=video");
        assert_eq!(asked("https://youtu.be/abcdefghijk", true), "http://h.test/api/v1/videos/abcdefghijk?local=true");
        // Another host's address is only ever search words
        assert!(asked("http://other.test/api/v1/tabs/1", false).starts_with("http://h.test/api/v1/search?q=http"));
    }

    #[test]
    fn a_video_title_gives_song_and_artist() {
        assert_eq!(video_names("Band - Song (Official Video)", "BandVEVO"), ("Song".into(), "Band".into()));
        assert_eq!(video_names("Song – Band [HD]", "Band - Topic"), ("Song".into(), "Band".into()));
        assert_eq!(video_names("Song (Live)", "Someone"), ("Song (Live)".into(), "Someone".into()));
    }

    #[test]
    fn the_stream_and_tab_file_taken() {
        let streams = serde_json::json!([
            { "url": "/opus", "type": "audio/webm; codecs=\"opus\"", "bitrate": "900" },
            { "url": "/drc?xtags=drc%3D1", "type": "audio/mp4; codecs=\"mp4a.40.2\"", "bitrate": "500" },
            { "url": "/low", "type": "audio/mp4; codecs=\"mp4a.40.2\"", "bitrate": "48" },
            { "url": "/high", "type": "audio/mp4; codecs=\"mp4a.40.2\"", "bitrate": "128" }
        ]);
        assert_eq!(text(pick_stream(&streams).unwrap(), "url"), "/high");
        // Some servers name the MP4 container by its extension
        let named = serde_json::json!([{ "url": "/m4a", "type": "audio/m4a; codecs=\"mp4a.40.2\"" }]);
        assert_eq!(text(pick_stream(&named).unwrap(), "url"), "/m4a");
        let tabs = serde_json::json!([{ "url": "/x", "container": "zip" }, { "url": "/y", "container": "GP5" }, { "url": "/z", "container": "pdf" }]);
        assert_eq!(text(pick_tab(&tabs).unwrap(), "url"), "/y");
    }

    #[test]
    fn a_check_says_what_a_server_offers() {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let port = server.server_addr().to_ip().unwrap().port();
        let serving = server.clone();
        let thread = std::thread::spawn(move || {
            for request in serving.incoming_requests() {
                let url = request.url().to_string();
                let answer = tiny_http::Response::from_string;
                let _ = if url.starts_with("/videos-only/api/v1/search") {
                    request.respond(answer(r#"[{"type":"video","videoId":"abcdefghijk","title":"Song"}]"#))
                } else if url.starts_with("/locked/") {
                    request.respond(answer("{}").with_status_code(401))
                } else {
                    request.respond(answer("<html></html>"))
                };
            }
        });
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let client = client().unwrap();
            let check = |folder: &str| provider(&format!("http://127.0.0.1:{port}{folder}/api/v1/search?q=%s"));
            assert_eq!(probe(&client, &check("/videos-only")).await, Probe { access: "ok", tabs: false, audio: true });
            assert_eq!(probe(&client, &check("/locked")).await.access, "login");
            assert_eq!(probe(&client, &check("/website")).await.access, "none");
        });
        server.unblock();
        thread.join().unwrap();
    }

    /// Search, wait, fetch against a stand-in server, with the login on every request.
    #[test]
    fn a_tab_is_searched_waited_for_and_downloaded() {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let port = server.server_addr().to_ip().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (serving, log) = (server.clone(), seen.clone());
        let thread = std::thread::spawn(move || {
            for request in serving.incoming_requests() {
                let url = request.url().to_string();
                let auth = request.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.to_string());
                log.lock().unwrap().push((url.clone(), auth));
                let header = |k: &str, v: &str| tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap();
                let answer = tiny_http::Response::from_string;
                let _ = match url.as_str() {
                    "/api/v1/search?q=Band+Song&type=tab" => request.respond(answer(
                        r#"[{"type":"video","videoId":"abcdefghijk","title":"Song"},{"type":"tab","tabId":"7","title":"Song","author":"Band"}]"#,
                    )),
                    "/api/v1/tabs/7" => request.respond(
                        answer(r#"{"progress":0.5,"label":"Making it"}"#).with_status_code(202)
                            .with_header(header("Retry-After", "1")).with_header(header("Location", "/api/v1/tabs/7?job=a")),
                    ),
                    "/api/v1/tabs/7?job=a" => request.respond(answer(
                        r#"{"title":"Song","author":"Band","formats":[{"url":"/files/7.gp5","container":"gp5","clen":"4"}]}"#,
                    )),
                    "/files/7.gp5" => request.respond(answer("data")),
                    _ => request.respond(answer("{}").with_status_code(404)),
                };
            }
        });
        let provider = provider(&format!("http://127.0.0.1:{port}/api/v1/search?q=%s"));
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let client = client().unwrap();
            let Step::Matches { matches, .. } = step(&client, &provider, "Band Song", false).await.unwrap() else { panic!("no matches") };
            assert_eq!(matches.len(), 1);
            let Step::Pending { address, progress, retry_after, .. } = step(&client, &provider, &matches[0].address, false).await.unwrap() else { panic!("not pending") };
            assert_eq!((progress, retry_after), (Some(0.5), 1));
            let Step::File { bytes, filename, source_url, .. } = step(&client, &provider, &address, false).await.unwrap() else { panic!("no file") };
            assert_eq!(source_url, matches[0].address);
            assert_eq!((bytes.as_slice(), filename.as_str()), (&b"data"[..], "Band - Song.gp5"));
        });
        server.unblock();
        thread.join().unwrap();
        let seen = seen.lock().unwrap();
        let expected = authorization(&provider);
        assert_eq!(seen.len(), 4);
        assert!(seen.iter().all(|(_, auth)| *auth == expected));
    }
}
