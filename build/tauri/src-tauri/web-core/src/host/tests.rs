use std::net::TcpStream;

use super::*;

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("mt-web-{name}-{}", new_token()));
    fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

struct Plain;

impl Host for Plain {
    fn asset(&self, path: &str) -> Option<Asset> {
        (path == "/index.html").then(|| (b"<head></head>app".to_vec(), "text/html".into()))
    }
    fn can(&self) -> Value {
        json!({ "split": null, "cast": null })
    }
    fn seed(&self, _: &str) -> Result<String, String> {
        Ok("{}".into())
    }
    fn changes_off(&self) -> &'static str {
        "Changes are off."
    }
    fn endpoint(&self, name: &str) -> Option<Endpoint> {
        (name == "mine").then_some(Endpoint { post: true, writes: true })
    }
    fn call(&self, _: &str, _: &HashMap<String, String>, body: Vec<u8>) -> Reply {
        Reply::Bytes(body)
    }
}

struct Served {
    running: Running,
    state: PathBuf,
    root: PathBuf,
}

fn serve_in(root: PathBuf, state: PathBuf, password: Option<&str>, changes: bool) -> Served {
    let options = Options {
        root: root.clone(),
        devices_file: state.join("web-access.json"),
        certificate_file: Some(state.join("web-cert.json")),
        port: 0,
        allow: Allow { changes, http: true, code: true },
        password: password.map(str::to_string),
        hostnames: vec!["tabs.example.lan".into()],
        behind_proxy: false,
    };
    Served { running: start(options, Arc::new(Plain)).unwrap(), state, root }
}

fn serve(password: Option<&str>, changes: bool) -> Served {
    serve_in(temp("root"), temp("state"), password, changes)
}

/// One plain HTTP request: the status, the headers and the body.
fn ask(served: &Served, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", served.running.port())).unwrap();
    let mut request = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
    if !headers.iter().any(|(k, _)| *k == "Host") {
        request += &format!("Host: 127.0.0.1:{}\r\n", served.running.port());
    }
    for (k, v) in headers {
        request += &format!("{k}: {v}\r\n");
    }
    request += "\r\n";
    stream.write_all((request + body).as_bytes()).unwrap();
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).unwrap();
    let answer = String::from_utf8_lossy(&bytes).into_owned();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    (head.split(' ').nth(1).unwrap().parse().unwrap(), head.to_string(), body.to_string())
}

fn cookie(head: &str) -> String {
    head.lines().find_map(|l| l.strip_prefix("Set-Cookie: ")).unwrap().split(';').next().unwrap().to_string()
}

const API: (&str, &str) = ("x-mt", "1");
const HTTPS: (&str, &str) = ("X-Forwarded-Proto", "https");

#[test]
fn paths_stay_inside_the_library() {
    let root = temp("root");
    #[cfg(unix)]
    let outside = temp("outside");
    assert_eq!(resolve(&root, "/library").unwrap(), root);
    assert_eq!(resolve(&root, "/library/A/b.gp").unwrap(), root.join("A").join("b.gp"));
    for bad in ["/etc/passwd", "/libraryx", "/library/..", "/library/a/../../x", "/library//etc", "/library/a\\..\\b", "/library/C:", ""] {
        assert!(resolve(&root, bad).is_err(), "{bad}");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        assert!(resolve(&root, "/library/link/x").is_err());
        std::os::unix::fs::symlink(outside.join("missing"), root.join("dangling")).unwrap();
        assert!(resolve(&root, "/library/dangling").is_err());
    }
}

#[test]
fn only_addresses_local_names_and_configured_names_are_hosts() {
    let names = vec!["tabs.example.lan".to_string()];
    for ok in ["192.168.1.5:47814", "localhost:47814", "studio.local:47814", "[::1]:47814", "Tabs.Example.lan", "tabs.example.lan:443"] {
        assert!(host_allowed(ok, &names), "{ok}");
    }
    for bad in ["evil.example:47814", "192.168.1.5.evil.example", "tabs.example.lan.evil.example", ""] {
        assert!(!host_allowed(bad, &names), "{bad}");
    }
}

#[test]
fn browsers_are_named_for_the_list() {
    assert_eq!(device_name("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Version/26.0 Mobile Safari/604.1"), "Safari on iPhone");
    assert_eq!(device_name("Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0"), "Edge on Windows");
    assert_eq!(device_name(""), "Browser");
    assert_eq!(chosen_name("  Corey's\niPad ", ""), "Corey'siPad");
    assert_eq!(chosen_name("   ", ""), "Browser");
    assert_eq!(chosen_name(&"é".repeat(60), "").chars().count(), 40);
}

#[test]
fn a_code_signs_a_browser_in_and_removing_it_signs_it_out() {
    let served = serve(None, false);
    assert_eq!(ask(&served, "GET", "/__web/health", &[], "").0, 200);
    assert!(ask(&served, "GET", "/", &[], "").2.contains("Pair this browser"));
    assert_eq!(ask(&served, "GET", "/__web/allows", &[API], "").0, 401);
    let body = format!(r#"{{"code":"{}"}}"#, served.running.code());
    let (status, head, _) = ask(&served, "POST", "/__web/pair", &[API], &body);
    assert_eq!(status, 200);
    let cookie = cookie(&head);
    let signed = [API, ("Cookie", cookie.as_str())];
    assert_eq!(ask(&served, "GET", "/__web/allows", &signed, "").2, r#"{"changes":false}"#);
    assert!(ask(&served, "GET", "/", &signed, "").2.contains("webRemote.js"));
    // Writes are off, a host's own endpoint included
    assert_eq!(ask(&served, "POST", "/__web/mkdir?path=/library/x", &signed, "").0, 403);
    assert_eq!(ask(&served, "POST", "/__web/mine", &signed, "hi").0, 403);
    assert!(!served.root.join("x").exists());
    served.running.allow_changes(true);
    assert_eq!(ask(&served, "POST", "/__web/mine", &signed, "hi").2, "hi");
    assert_eq!(ask(&served, "GET", "/__web/mine", &signed, "").0, 405);
    // Removed by another process: the server notices
    let file = served.state.join("web-access.json");
    std::thread::sleep(Duration::from_millis(20));
    assert!(remove_device(&file, &devices(&file)[0].id).unwrap());
    assert_eq!(ask(&served, "GET", "/__web/allows", &signed, "").0, 401);
}

#[test]
fn https_only_takes_a_password_over_https_alone() {
    let served = serve(Some("open sesame"), false);
    served.running.allow_http(false);
    let right = r#"{"password":"open sesame"}"#;
    // Plain HTTP: nothing but the health check, with or without the password
    assert_eq!(ask(&served, "GET", "/__web/health", &[], "").0, 200);
    assert_eq!(ask(&served, "GET", "/", &[], "").0, 302);
    assert_eq!(ask(&served, "POST", "/__web/pair", &[API], right).0, 403);
    // The desktop app believes no proxy that says it ended HTTPS
    assert_eq!(ask(&served, "POST", "/__web/pair", &[HTTPS, API], right).0, 403);
    served.running.require_code(false);
    assert_eq!(ask(&served, "POST", "/__web/pair", &[API], right).0, 403);
}

#[test]
fn without_a_certificate_file_there_is_no_https() {
    let options = Options {
        root: temp("root"),
        devices_file: temp("state").join("web-access.json"),
        certificate_file: None,
        port: 0,
        allow: Allow { changes: false, http: true, code: true },
        password: None,
        hostnames: Vec::new(),
        behind_proxy: true,
    };
    let served = Served { running: start(options, Arc::new(Plain)).unwrap(), state: temp("x"), root: temp("y") };
    assert_eq!(ask(&served, "GET", "/__web/health", &[], "").0, 200);
    // The first byte of a TLS handshake: the connection is closed with no answer
    let mut stream = TcpStream::connect(("127.0.0.1", served.running.port())).unwrap();
    stream.write_all(&[0x16, 3, 1, 0, 0]).unwrap();
    let mut answer = Vec::new();
    let _ = stream.read_to_end(&mut answer);
    assert!(answer.is_empty());
}

#[test]
fn an_origin_and_a_host_that_do_not_match_are_refused() {
    let served = serve(None, false);
    assert_eq!(ask(&served, "GET", "/", &[("Host", "evil.example")], "").0, 403);
    assert_eq!(ask(&served, "GET", "/", &[("Host", "tabs.example.lan")], "").0, 200);
    assert_eq!(ask(&served, "GET", "/", &[("Origin", "http://evil.example")], "").0, 403);
}

#[test]
fn a_server_signs_in_over_http_and_behind_any_https_proxy() {
    let options = |behind_proxy| Options {
        root: temp("root"),
        devices_file: temp("state").join("web-access.json"),
        certificate_file: Some(temp("cert").join("web-cert.json")),
        port: 0,
        allow: Allow { changes: false, http: true, code: true },
        password: Some("open sesame".into()),
        hostnames: vec!["tabs.example.lan".into()],
        behind_proxy,
    };
    let served = Served { running: start(options(true), Arc::new(Plain)).unwrap(), state: temp("x"), root: temp("y") };
    let right = r#"{"password":"open sesame"}"#;
    let host = ("Host", "tabs.example.lan");
    let origin = ("Origin", "https://tabs.example.lan");
    let signs_in = |headers: &[(&str, &str)]| {
        let (status, head, _) = ask(&served, "POST", "/__web/pair", headers, right);
        assert_eq!(status, 200, "{headers:?}");
        let cookie = cookie(&head);
        // A page load carries no Origin
        let load: Vec<_> = headers.iter().copied().filter(|h| h.0 != "Origin").chain([("Cookie", cookie.as_str())]).collect();
        assert_eq!(ask(&served, "GET", "/__web/allows", &load, "").0, 200, "{headers:?}");
        cookie
    };
    assert!(signs_in(&[API]).starts_with("mt_web="));
    assert!(signs_in(&[API, host, origin, HTTPS]).starts_with("mt_web_s="));
    // The proxy does not say it ended HTTPS
    assert!(signs_in(&[API, host, origin]).starts_with("mt_web="));
    let other = ("Origin", "https://evil.example");
    assert_eq!(ask(&served, "POST", "/__web/pair", &[API, host, other], right).0, 403);
    // Without it (the desktop app), an https origin on a plain request is refused
    let strict = Served { running: start(options(false), Arc::new(Plain)).unwrap(), state: temp("x"), root: temp("y") };
    assert_eq!(ask(&strict, "POST", "/__web/pair", &[API, host, origin], right).0, 403);
    assert_eq!(ask(&strict, "POST", "/__web/pair", &[API, host, origin, HTTPS], right).0, 403);
}

#[test]
fn a_changed_password_ends_every_session() {
    let (root, state) = (temp("root"), temp("state"));
    let first = serve_in(root.clone(), state.clone(), Some("one"), false);
    assert_eq!(ask(&first, "POST", "/__web/pair", &[HTTPS, API], r#"{"password":"one"}"#).0, 200);
    let file = state.join("web-access.json");
    let kept = fs::read_to_string(state.join("web-password.json")).unwrap();
    assert!(kept.contains("argon2") && !kept.contains("one\""));
    drop(first);
    drop(serve_in(root.clone(), state.clone(), Some("one"), false));
    assert_eq!(devices(&file).len(), 1, "the same password keeps the sessions");
    drop(serve_in(root.clone(), state.clone(), Some("two"), false));
    assert_eq!(devices(&file).len(), 0);
}

#[test]
fn a_browser_gets_a_songs_pack_and_nothing_outside_the_library() {
    let served = serve(None, false);
    served.running.require_code(false);
    fs::create_dir_all(served.root.join("A/B/T")).unwrap();
    fs::write(served.root.join("A/B/T/t.gp5"), b"a score").unwrap();
    let request = |path: &str, file: &str| {
        json!({ "view": { "path": path, "title": "T", "artist": "A", "kind": "song", "scores": [{ "sha256": "file:t", "format": "gp5", "sources": [{ "kind": "loose", "path": file }] }] }, "rig": true }).to_string()
    };
    // changes are off: an export writes nothing to the library
    let (status, head, body) = ask(&served, "POST", "/__web/export", &[API], &request("A/B/T", "t.gp5"));
    assert!(status == 200 && body.starts_with("PK"), "{body}");
    assert!(head.contains("x-mt-step: %7B") && head.contains("A%20%2D%20T%2Empak"), "{head}");
    assert_eq!(ask(&served, "POST", "/__web/bar_scores", &[API], "[]").2, "[]");
    fs::write(served.root.parent().unwrap().join("outside.gp5"), b"not yours").unwrap();
    for (path, file) in [("..", "outside.gp5"), ("A/B/T", "../../../../outside.gp5")] {
        assert_eq!(ask(&served, "POST", "/__web/export", &[API], &request(path, file)).0, 400, "{path} {file}");
    }
}

#[test]
fn the_library_rules_answer_a_browser_that_may_not_change_the_library() {
    let served = serve(None, false);
    let body = r#"{"op":"stemGroupId","args":{"dir":"Stems"}}"#;
    let (status, _, _) = ask(&served, "POST", "/__web/rules", &[("x-mt", "1")], body);
    assert_eq!(status, 401, "an unpaired browser is refused");
    let code = served.running.code();
    let (_, head, _) = ask(&served, "POST", "/__web/pair", &[("x-mt", "1")], &format!(r#"{{"code":"{code}"}}"#));
    let cookie = cookie(&head);
    let (status, _, answer) = ask(&served, "POST", "/__web/rules", &[("x-mt", "1"), ("Cookie", &cookie)], body);
    assert_eq!((status, answer.as_str()), (200, r#""sg-Stems""#));
    let (status, _, _) = ask(&served, "POST", "/__web/rules", &[("x-mt", "1"), ("Cookie", &cookie)], r#"{"op":"write","args":{}}"#);
    assert_eq!(status, 400);
}
