//! Native bulk tab/audio search (`Tools > Bulk search`): runs the searches and downloads (provider_api.rs) on a background Tokio task under the platform's background task (`library_task.rs`), staging
//! downloaded files on disk so mobile backgrounding never stalls the run.

use crate::provider_api::{self, ApiError, Match, Provider, Step};
use library_read::task::Outcome;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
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
    pub provider: Provider,
    /// Search words, a video link or an item's address (provider_api::step).
    pub input: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FillSong {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub targets: Vec<FillTarget>,
    /// How long the song's tabs play, in seconds (src/bulkFill/tabLength.js).
    #[serde(default)]
    pub lengths: Vec<f64>,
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

fn fold_text(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// As LENGTH_TOLERANCE_S in src/bulkFill/fetchForSong.js.
const LENGTH_TOLERANCE_S: f64 = 15.0;

/// The one match with the song's title and artist. Of several, the one as long as a tab plays; of several that long and as
/// long as each other, the most viewed.
fn confident_choice<'a>(options: &'a [Match], song: &FillSong) -> Option<&'a Match> {
    let want_title = fold_text(&song.title);
    let want_artist = fold_text(&song.artist);
    let hits: Vec<&Match> = options
        .iter()
        .filter(|o| fold_text(&o.label) == want_title && (want_artist.is_empty() || fold_text(&o.detail) == want_artist))
        .collect();
    if hits.len() < 2 {
        return hits.first().copied();
    }
    let as_long = |o: &&Match| o.seconds.is_some_and(|n| song.lengths.iter().any(|s| (n as f64 - s).abs() <= LENGTH_TOLERANCE_S));
    let close: Vec<&Match> = hits.into_iter().filter(as_long).collect();
    if close.len() < 2 {
        return close.first().copied();
    }
    let lengths = close.iter().filter_map(|o| o.seconds);
    if lengths.clone().max()? - lengths.min()? > LENGTH_TOLERANCE_S as u64 {
        return None;
    }
    // The first of equals, as the server lists the best first
    close.into_iter().rev().max_by_key(|o| o.views).filter(|o| o.views.is_some_and(|n| n > 0))
}

/// Asks one provider for one song: searches, takes the match that is plainly this song, and waits while the server makes the file.
async fn fetch(
    client: &Client,
    target: &FillTarget,
    song: &FillSong,
    audio: bool,
    sink: &mut dyn library_read::task::TaskSink,
    on_progress: &mut (dyn FnMut(Option<f64>, &str) + Send),
) -> Result<Step, ApiError> {
    let cancelled = || ApiError::Other("Cancelled.".into());
    let mut input = target.input.clone();
    let mut peak: Option<f64> = None;
    loop {
        if is_cancelled(sink) {
            return Err(cancelled());
        }
        match provider_api::step(client, &target.provider, &input, audio).await? {
            Step::Matches { query, matches } => match confident_choice(&matches, song) {
                Some(pick) => input = pick.address.clone(),
                None => return Ok(Step::Matches { query, matches }),
            },
            Step::Pending { progress, label, retry_after, address } => {
                peak = progress.map(|p| peak.map_or(p, |q| q.max(p))).or(peak);
                on_progress(peak, &label);
                input = address;
                for _ in 0..retry_after * 4 {
                    if is_cancelled(sink) {
                        return Err(cancelled());
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
            done => return Ok(done),
        }
    }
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

    let client = provider_api::client()?;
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

            match fetch(&client, target, song, audio, sink.as_mut(), &mut on_prog).await {
                // Matches and pending are settled inside `fetch`
                Ok(Step::Missing | Step::Pending { .. }) => continue,
                Ok(Step::File { bytes, filename, mime, source_url }) => {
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
                Ok(Step::Matches { query, matches }) => {
                    let addresses: serde_json::Map<String, Value> = matches.iter().map(|m| (m.value.clone(), json!(m.address))).collect();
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
                            "title": "",
                            "query": query,
                            "options": matches,
                            "sourceIndex": src_idx,
                            "sourceId": target.source_id,
                            "addresses": addresses,
                        })),
                    };
                    let _ = on_event.send(json!({ "type": "settled", "result": res }));
                    settled = Some(res);
                    break;
                }
                Err(ApiError::Fatal(msg)) => {
                    fatal_error = Some(msg);
                    break;
                }
                Err(ApiError::Other(msg)) => {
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

    #[test]
    fn confident_choice_requires_a_single_exact_match() {
        let song = FillSong { id: "s1".into(), title: "Pull Me Under".into(), artist: "Dream Theater".into(), targets: vec![], lengths: vec![] };
        let of = |label: &str, value: &str| Match { label: label.into(), detail: "Dream Theater".into(), value: value.into(), address: String::new(), seconds: None, views: None };
        let single = [of("Pull Me Under", "1"), of("Pull Me Under (Live)", "2")];
        assert_eq!(confident_choice(&single, &song).map(|m| m.value.as_str()), Some("1"));
        assert!(confident_choice(&[of("Pull Me Under", "1"), of("Pull Me Under", "3")], &song).is_none());

        // Two of the same name: the tab's playing time decides, when it fits only one
        let both = [Match { seconds: Some(481), ..of("Pull Me Under", "1") }, Match { seconds: Some(301), ..of("Pull Me Under", "3") }];
        let timed = |lengths: Vec<f64>| FillSong { lengths, ..FillSong { id: "s1".into(), title: "Pull Me Under".into(), artist: "Dream Theater".into(), targets: vec![], lengths: vec![] } };
        assert_eq!(confident_choice(&both, &timed(vec![474.0])).map(|m| m.value.as_str()), Some("1"));
        assert!(confident_choice(&both, &timed(vec![200.0])).is_none());
        assert!(confident_choice(&both, &timed(vec![474.0, 300.0])).is_none());
        let twins = [
            Match { seconds: Some(481), views: Some(10), ..of("Pull Me Under", "1") },
            Match { seconds: Some(480), views: Some(900), ..of("Pull Me Under", "3") },
        ];
        assert_eq!(confident_choice(&twins, &timed(vec![474.0])).map(|m| m.value.as_str()), Some("3"));
    }
}
