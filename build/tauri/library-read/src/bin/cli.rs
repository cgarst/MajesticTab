//! `library-read-cli reconcile|list|gather <root> [--state <file.json>] [--stubs]`: prints the reconcile (or just the listing) of a folder as JSON. Used by
//! tests/libraryReadParity.test.mjs, which runs the same folder through the JavaScript reconcile and compares.

use library_read::hash::sha256_hex;
use library_read::path_source::PathSource;
use library_read::reconcile::{reconcile, HashOutcome, Options, State};
use library_read::source::Source;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let command = args.get(1).map(String::as_str);
    if !matches!(command, Some("reconcile" | "list" | "gather")) || args.len() < 3 {
        eprintln!("usage: library-read-cli reconcile|list|gather <root> [--state <file.json>] [--stubs]");
        std::process::exit(2);
    }
    let root = &args[2];
    let stubs = args.iter().any(|a| a == "--stubs");
    let state: Option<State> = args.iter().position(|a| a == "--state").map(|i| {
        let text = std::fs::read_to_string(&args[i + 1]).expect("state file");
        serde_json::from_str(&text).expect("state json")
    });
    let source: Box<dyn Source> = if args.iter().any(|a| a == "--tree") {
        // `root` is a JSON file describing a tree behind a content provider (see tree_provider.rs); `--pipes` makes its files unable to seek
        let node: library_read::tree_provider::Node = serde_json::from_str(&std::fs::read_to_string(root).expect("tree file")).expect("tree json");
        let dir = std::env::temp_dir().join(format!("library-read-cli-{}", std::process::id()));
        let (provider, root_id) = library_read::tree_provider::TreeProvider::new(node, &dir, args.iter().any(|a| a == "--pipes")).expect("tree files");
        Box::new(library_read::provider::ProviderSource::new(provider, root_id, dir.join("spool")))
    } else {
        Box::new(PathSource::new(root, stubs))
    };
    let listing = source.list().unwrap_or_else(|e| {
        eprintln!("{e}");
        std::process::exit(1)
    });
    if command == Some("list") {
        println!("{}", serde_json::to_string(&listing).unwrap());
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
        Ok((result, needs_js)) if command == Some("gather") => {
            // what the merge needs of every folder it would read: the inputs, or why the JavaScript has to read it
            let mut hashes = result.state.hashes.clone();
            let mut out = Vec::new();
            for (i, r) in result.roots.iter().enumerate() {
                if r.hidden || r.kind == "both-markers" {
                    continue;
                }
                match library_read::gather::gather_song_inputs(i, &result.roots, source.as_ref(), &mut hashes, &mut hasher, &|_| false) {
                    Ok(inputs) => out.push(serde_json::json!({ "path": r.path, "inputs": inputs })),
                    Err(library_read::fail::Fail::NeedsJs(why)) => out.push(serde_json::json!({ "path": r.path, "needsJs": why })),
                    Err(library_read::fail::Fail::Message(m)) => out.push(serde_json::json!({ "path": r.path, "needsJs": m })),
                }
            }
            println!("{}", serde_json::json!({ "roots": out, "hashes": hashes, "reconcileNeedsJs": needs_js }));
        }
        Ok((result, needs_js)) => println!("{}", serde_json::json!({ "result": result, "needsJs": needs_js })),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1)
        }
    }
}
