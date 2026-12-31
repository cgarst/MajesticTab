//! `library-read-cli reconcile|list|gather|read|export|bar-scores <root> [--state <file.json>] [--stubs]`: prints the reconcile (or just the listing) of a folder as JSON. Used by
//! tests/libraryReadParity.test.mjs, which runs the same folder through the JavaScript reconcile and compares.
//!
//! `library-read-cli export <root> --views <file.json> --out <dir> [--played <file.json>] [--now <ms>]` and
//! `bar-scores <root> --views <file.json>` run the bulk export, and `export-song` (the same flags, the first view, `--no-rig`) the
//! one-song export, for tests/nativeExport.test.mjs.

use library_read::hash::sha256_hex;
use library_read::path_source::{MirrorSource, PathSource};
use library_read::reconcile::{reconcile, HashOutcome, Options, State};
use library_read::source::Source;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let command = args.get(1).map(String::as_str);
    if !matches!(command, Some("reconcile" | "list" | "gather" | "read" | "export" | "export-song" | "bar-scores")) || args.len() < 3 {
        eprintln!("usage: library-read-cli reconcile|list|gather|read|export|export-song|bar-scores <root> [--state <file.json>] [--stubs]");
        std::process::exit(2);
    }
    let root = &args[2];
    let stubs = args.iter().any(|a| a == "--stubs");
    let state: Option<State> = args.iter().position(|a| a == "--state").map(|i| {
        let text = std::fs::read_to_string(&args[i + 1]).expect("state file");
        serde_json::from_str(&text).expect("state json")
    });
    let source: Box<dyn Source + Sync> = if args.iter().any(|a| a == "--tree") {
        // `root` is a JSON file describing a tree behind a content provider (see tree_provider.rs); `--pipes` makes its files unable to seek
        let node: library_read::tree_provider::Node = serde_json::from_str(&std::fs::read_to_string(root).expect("tree file")).expect("tree json");
        let dir = std::env::temp_dir().join(format!("library-read-cli-{}", std::process::id()));
        let (provider, root_id) = library_read::tree_provider::TreeProvider::new(node, &dir, args.iter().any(|a| a == "--pipes")).expect("tree files");
        Box::new(library_read::provider::ProviderSource::new(provider, root_id, dir.join("spool")))
    } else if let Some(i) = args.iter().position(|a| a == "--listing") {
        // `root` is the copy of a server library's files, the listing the server's (src/storage/cloudMirror.js)
        let text = std::fs::read_to_string(&args[i + 1]).expect("listing file");
        Box::new(MirrorSource::new(root, serde_json::from_str(&text).expect("listing json")))
    } else {
        Box::new(PathSource::new(root, stubs))
    };
    // before the listing below: the export has to list the source itself, as it does in the app
    if matches!(command, Some("export" | "export-song" | "bar-scores")) {
        export_command(command.unwrap(), source.as_ref(), &args);
        return;
    }
    let listing = source.list().unwrap_or_else(|e| {
        eprintln!("{e}");
        std::process::exit(1)
    });
    if command == Some("list") {
        println!("{}", serde_json::to_string(&listing).unwrap());
        return;
    }
    if command == Some("read") {
        // the events of one whole read, as the app's channel carries them, then how it finished: for the library tests, which replay them to the page
        use library_read::run::{run, Event, Finish};
        let known: std::collections::BTreeMap<String, String> = args.iter().position(|a| a == "--known").map(|i| serde_json::from_str(&std::fs::read_to_string(&args[i + 1]).expect("known file")).expect("known json")).unwrap_or_default();
        let mut events = Vec::new();
        let finish = run(source.as_ref(), state, &known, &mut |event| match event {
            Event::Listed(found) => events.push(serde_json::json!({ "type": "listed", "found": found })),
            Event::Hashed { .. } => {}
            Event::Reconciled(result) => events.push(serde_json::json!({ "type": "reconciled", "result": result })),
            Event::Song { path, inputs: Ok(inputs) } => events.push(serde_json::json!({ "type": "song", "path": path, "inputs": inputs })),
            Event::Song { path, inputs: Err(why) } => events.push(serde_json::json!({ "type": "song", "path": path, "needsJs": why })),
            Event::Progress { done, total } => events.push(serde_json::json!({ "type": "progress", "done": done, "total": total })),
        }, &mut || false);
        let finish = match finish {
            Ok(Finish::Done { hashes }) => serde_json::json!({ "status": "done", "hashes": hashes }),
            Ok(Finish::NeedsJs(why)) => serde_json::json!({ "status": "needsJs", "why": why }),
            Ok(Finish::Cancelled) => serde_json::json!({ "status": "cancelled" }),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1)
            }
        };
        println!("{}", serde_json::json!({ "events": events, "finish": finish }));
        return;
    }
    if command == Some("gather") {
        // what the merge needs of every folder it would read: the inputs, or why the JavaScript has to read it (the same `run` the app uses)
        use library_read::run::{run, Event, Finish};
        let mut roots = Vec::new();
        let mut handed = Vec::new();
        let finish = run(source.as_ref(), state, &Default::default(), &mut |event| match event {
            Event::Song { path, inputs: Ok(inputs) } => roots.push(serde_json::json!({ "path": path, "inputs": inputs })),
            Event::Song { path, inputs: Err(why) } => roots.push(serde_json::json!({ "path": path, "needsJs": why })),
            Event::Listed(_) | Event::Hashed { .. } | Event::Reconciled(_) | Event::Progress { .. } => {}
        }, &mut || false);
        match finish {
            Ok(Finish::Done { hashes }) => println!("{}", serde_json::json!({ "roots": roots, "hashes": hashes, "reconcileNeedsJs": handed.drain(..).collect::<Vec<String>>() })),
            Ok(Finish::NeedsJs(why)) => println!("{}", serde_json::json!({ "roots": [], "hashes": {}, "reconcileNeedsJs": [why] })),
            Ok(Finish::Cancelled) => unreachable!(),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1)
            }
        }
        return;
    }
    let mut hasher = |path: &str, entry: &library_read::source::Entry| -> Result<HashOutcome, String> {
        if entry.remote_only {
            return Ok(HashOutcome::NeedsJs("not on this device".into()));
        }
        let file = source.open(path).map_err(|e| format!("{path}: {e}"))?;
        sha256_hex(file).map(HashOutcome::Hash).map_err(|e| format!("{path}: {e}"))
    };
    match reconcile(listing, Options { range_read: true, cheap_list: true, state }, &mut hasher) {
        Ok((result, needs_js)) => println!("{}", serde_json::json!({ "result": result, "needsJs": needs_js })),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1)
        }
    }
}

fn export_command(command: &str, source: &(dyn Source + Sync), args: &[String]) {
    let value = |flag: &str| args.iter().position(|a| a == flag).map(|i| args[i + 1].clone());
    let json = |file: String| -> serde_json::Value { serde_json::from_str(&std::fs::read_to_string(file).expect("json file")).expect("json") };
    let fail = |e: String| -> ! {
        eprintln!("{e}");
        std::process::exit(1)
    };
    let views: Vec<serde_json::Value> = serde_json::from_value(json(value("--views").expect("--views"))).expect("a list of views");
    if command == "bar-scores" {
        let scores = library_read::export::bar_time_scores(source, &views).unwrap_or_else(|e| fail(e));
        let hex = |data: &[u8]| data.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let out: Vec<_> = scores.iter().map(|s| serde_json::json!({ "sha256": s.sha256, "hex": hex(&s.data) })).collect();
        println!("{}", serde_json::json!(out));
        return;
    }
    let played = value("--played").map(|f| serde_json::from_value(json(f)).expect("played bars")).unwrap_or_default();
    let now = value("--now").map(|n| n.parse().expect("--now"));
    let out_dir = std::path::PathBuf::from(value("--out").expect("--out"));
    if command == "export-song" {
        let rig = !args.iter().any(|a| a == "--no-rig");
        let made = library_read::export::export_song(source, &views[0], &played, &out_dir, now, rig).unwrap_or_else(|e| fail(e));
        println!("{}", serde_json::to_string(&made).unwrap());
        return;
    }
    let mut sink = library_read::task::NoTask::default();
    let summary = library_read::export::export_packs(source, &views, &played, &out_dir, now, &mut sink, &Default::default(), |_, _, _| {}).unwrap_or_else(|e| fail(e));
    println!("{}", serde_json::to_string(&summary).unwrap());
}
