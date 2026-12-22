use super::*;

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("mt-split-{name}-{}", new_token()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// A queue with no worker behind it.
fn shared(library: &Path, config: &Path) -> Shared {
    let dir = config.join("split");
    for sub in ["work", "results", "uploads"] {
        fs::create_dir_all(dir.join(sub)).unwrap();
    }
    Shared { library: library.canonicalize().unwrap(), models: config.join("models"), dir, state: Mutex::default(), wake: Condvar::new(), cancel: AtomicBool::new(false), child: Mutex::new(None) }
}

fn job(id: &str) -> Value {
    json!({ "id": id, "mixAudioId": "a", "name": "song.mp3", "path": "/library/song.mp3", "origin": "/library/song.mp3" })
}

fn finish(shared: &Shared, id: &str, made: u64) -> String {
    let job_id = new_token()[..16].to_string();
    let mut job: Job = serde_json::from_value(job(id)).unwrap();
    job.job = job_id.clone();
    let folder = shared.dir.join("results").join(&job_id);
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("bass.m4a"), b"stem").unwrap();
    fs::write(folder.join("result.json"), serde_json::to_vec(&Done { job, frames: 1, made, parts: Vec::new() }).unwrap()).unwrap();
    job_id
}

#[test]
fn a_song_is_queued_once_and_the_queue_is_kept() {
    let (library, config) = (temp("library"), temp("config"));
    fs::write(library.join("song.mp3"), b"x").unwrap();
    let splits = shared(&library, &config);
    let ask = serde_json::to_vec(&json!({ "songs": [job("one"), job("one"), job("two")] })).unwrap();
    splits.ask(&ask).unwrap();
    splits.ask(&ask).unwrap();
    assert_eq!(splits.state().queue.len(), 2);
    let kept: Vec<Job> = serde_json::from_slice(&fs::read(splits.dir.join("queue.json")).unwrap()).unwrap();
    assert_eq!(kept.iter().map(|j| j.id.as_str()).collect::<Vec<_>>(), ["one", "two"]);
    splits.ask(br#"{"stop":true}"#).unwrap();
    assert_eq!(splits.said()["run"]["running"], false);
}

#[test]
fn a_song_outside_the_library_is_refused() {
    let (library, config) = (temp("library"), temp("config"));
    fs::write(library.join("song.mp3"), b"x").unwrap();
    let splits = shared(&library, &config);
    for (key, value) in [("path", json!("/etc/passwd")), ("origin", json!("/library/../x")), ("path", json!(null)), ("upload", json!("../../x"))] {
        let mut bad = job("one");
        bad[key] = value;
        assert!(splits.ask(&serde_json::to_vec(&json!({ "songs": [bad] })).unwrap()).is_err(), "{key}");
    }
    assert!(splits.upload(&HashMap::from([("upload".into(), "../escape".into()), ("offset".into(), "0".into())]), b"x").is_err());
}

#[test]
fn one_browser_at_a_time_has_a_result() {
    let (library, config) = (temp("library"), temp("config"));
    fs::write(library.join("song.mp3"), b"x").unwrap();
    let splits = shared(&library, &config);
    let job = finish(&splits, "one", now());
    let ask = |claimant: &str| serde_json::to_vec(&json!({ "job": job, "claimant": claimant })).unwrap();
    assert!(splits.claim(&ask("aaaaaaaa")).unwrap());
    assert!(splits.claim(&ask("aaaaaaaa")).unwrap());
    assert!(!splits.claim(&ask("bbbbbbbb")).unwrap());
    assert!(splits.done(&ask("bbbbbbbb")).is_err());
    let params = |part: &str| HashMap::from([("job".to_string(), job.clone()), ("part".to_string(), part.to_string())]);
    assert_eq!(splits.file(&params("bass")).unwrap(), b"stem");
    assert!(splits.file(&params("../result")).is_err());
    splits.done(&ask("aaaaaaaa")).unwrap();
    assert!(splits.results().is_empty());
    assert!(!splits.claim(&ask("bbbbbbbb")).unwrap());
}

#[test]
fn old_results_and_ones_without_their_recording_go() {
    let (library, config) = (temp("library"), temp("config"));
    fs::write(library.join("song.mp3"), b"x").unwrap();
    fs::create_dir_all(library.join("_library")).unwrap();
    let splits = shared(&library, &config);
    finish(&splits, "old", now() - KEEP.as_secs() - 1);
    finish(&splits, "new", now());
    assert_eq!(splits.results().iter().map(|r| r.job.id.as_str()).collect::<Vec<_>>(), ["new"]);
    fs::remove_file(library.join("song.mp3")).unwrap();
    assert!(splits.results().is_empty());
}

#[test]
fn an_unmounted_library_removes_nothing() {
    let (library, config) = (temp("library"), temp("config"));
    let splits = shared(&library, &config);
    finish(&splits, "one", now());
    assert_eq!(splits.results().len(), 1);
}
