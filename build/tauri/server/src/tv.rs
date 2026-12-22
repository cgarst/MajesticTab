//! Cast to a TV from the server: a signed-in browser draws the video (src/cast/castServer.js) and sends the pieces here; this
//! finds the TVs and serves them the stream (web-core's cast.rs). One cast at a time, owned by the page that started it: a
//! new one takes the TV over, and one whose page has gone is stopped.

use std::collections::{BTreeSet, HashMap};
use std::net::IpAddr;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use web_core::cast::{receivers, Caster, Event, Events, Found, Receiver, SERVICE_TYPE};
use web_core::host::{Endpoint, Reply};

use crate::config;

/// A page that has not asked what the TV does for this long has gone, and its cast stops. A hidden tab's timers can be held
/// to one a minute.
const GONE: Duration = Duration::from_secs(90);
const SEARCH: Duration = Duration::from_secs(3);

struct Owner {
    /// The page's own name for its cast.
    cast: String,
    /// Pieces the TV asked for and the page has not been told of.
    wanted: BTreeSet<String>,
    status: Option<(&'static str, f32)>,
    /// Counts the statuses, so that the page takes each once.
    said: u64,
    seen: Instant,
}

pub struct Tv {
    caster: Caster,
    /// The port the TV fetches the video from.
    listen: u16,
    /// The address it is told to fetch it from, when set.
    serve_as: Option<IpAddr>,
    /// TVs named in the settings. With any, no search is made.
    named: Vec<Receiver>,
    owner: Mutex<Option<Owner>>,
    /// The receivers of the last search, by id: a cast goes only to one of them.
    found: Mutex<HashMap<String, Receiver>>,
    starting: Mutex<()>,
}

#[derive(Deserialize)]
struct Ask {
    cast: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    action: String,
    time: Option<f32>,
    #[serde(default)]
    duration: f32,
    #[serde(default)]
    segment: f32,
    #[serde(default)]
    resume: f32,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: String,
}

pub fn endpoint(name: &str) -> Option<Endpoint> {
    // None of them writes to the library
    let post = match name {
        "tv_find" | "tv_events" => false,
        "tv_start" | "tv_put" | "tv_control" | "tv_reload" | "tv_stop" => true,
        _ => return None,
    };
    Some(Endpoint { post, writes: false })
}

/// The TVs on the network. Multicast reaches them only with the container on the host's network.
fn search() -> Result<Vec<Receiver>, String> {
    let text = |e: mdns_sd::Error| e.to_string();
    let daemon = mdns_sd::ServiceDaemon::new().map_err(text)?;
    let heard = daemon.browse(SERVICE_TYPE).map_err(text)?;
    let mut found = HashMap::new();
    let deadline = Instant::now() + SEARCH;
    while let Ok(event) = heard.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        if let mdns_sd::ServiceEvent::ServiceResolved(info) = event {
            let Some(ip) = info.get_addresses_v4().iter().next().map(ToString::to_string) else { continue };
            let full = info.get_fullname().to_string();
            let name = full.strip_suffix(&format!(".{SERVICE_TYPE}")).unwrap_or(&full).to_string();
            let txt = info.get_properties().iter().map(|p| (p.key().to_string(), p.val_str().to_string())).collect();
            found.insert(full, Found { name, addr: ip, port: info.get_port(), txt });
        }
    }
    let _ = daemon.shutdown();
    Ok(receivers(found.into_values().collect()))
}

impl Tv {
    pub fn start(listen: u16, serve_as: Option<IpAddr>, tvs: &[config::Tv]) -> Arc<Tv> {
        // The name stands for the model too, which says how large a picture to send: a Nest Hub takes less (castRender.js)
        let named = tvs.iter().map(|t| Receiver { id: t.address.to_string(), name: t.name.clone(), model: t.name.clone(), addr: t.address.ip().to_string(), port: t.address.port() }).collect();
        let tv = Arc::new(Tv { caster: Caster::default(), listen, serve_as, named, owner: Mutex::default(), found: Mutex::default(), starting: Mutex::default() });
        let watched: Weak<Tv> = Arc::downgrade(&tv);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(5));
            let Some(tv) = watched.upgrade() else { return };
            tv.drop_gone(GONE);
        });
        tv
    }

    fn drop_gone(&self, after: Duration) {
        let mut owner = self.owner.lock().unwrap();
        if owner.as_ref().is_some_and(|o| o.seen.elapsed() >= after) {
            *owner = None;
            drop(owner);
            println!("cast: the browser has gone, so the TV is stopped");
            self.caster.stop();
        }
    }

    /// The TV goes back to its home screen, whoever was casting.
    pub fn stop(&self) {
        if self.owner.lock().unwrap().take().is_some() {
            self.caster.stop();
        }
    }

    fn owns(&self, cast: &str) -> bool {
        self.owner.lock().unwrap().as_ref().is_some_and(|o| o.cast == cast)
    }

    /// Takes what the TV wants and does, for the page whose cast it is.
    fn events(&self, cast: &str) -> Value {
        let mut owner = self.owner.lock().unwrap();
        let Some(mine) = owner.as_mut().filter(|o| o.cast == cast) else { return json!({ "mine": false }) };
        mine.seen = Instant::now();
        let wanted: Vec<String> = std::mem::take(&mut mine.wanted).into_iter().collect();
        let status = mine.status.map(|(state, time)| json!({ "said": mine.said, "state": state, "time": time }));
        json!({ "mine": true, "wanted": wanted, "status": status })
    }

    fn heard(self: &Arc<Tv>, cast: String) -> Events {
        let tv = Arc::downgrade(self);
        Arc::new(move |event| {
            let Some(tv) = tv.upgrade() else { return };
            let mut owner = tv.owner.lock().unwrap();
            let Some(mine) = owner.as_mut().filter(|o| o.cast == cast) else { return };
            match event {
                Event::Segment(key) => {
                    mine.wanted.insert(key.to_string());
                }
                Event::Status(status) => {
                    mine.status = Some((status.state, status.time));
                    mine.said += 1;
                }
            }
        })
    }

    fn cast(self: &Arc<Tv>, ask: Ask) -> Result<(), String> {
        let _one = self.starting.lock().unwrap();
        let receiver = self.found.lock().unwrap().get(&ask.id).map(|r| (r.name.clone(), r.addr.clone(), r.port));
        let (name, addr, port) = receiver.ok_or("Search for the TV again")?;
        *self.owner.lock().unwrap() = Some(Owner { cast: ask.cast.clone(), wanted: BTreeSet::new(), status: None, said: 0, seen: Instant::now() });
        println!("cast: {name}");
        let started = self.caster.start(addr, port, ask.duration, ask.segment, ask.title, ask.artist, self.listen, self.serve_as, self.heard(ask.cast.clone()));
        match started {
            // Stopped while the TV was still answering
            Ok(()) if !self.owns(&ask.cast) => {
                self.caster.stop();
                Err("The cast was stopped".into())
            }
            Ok(()) => Ok(()),
            Err(error) => {
                println!("cast: {error}");
                let mut owner = self.owner.lock().unwrap();
                if owner.as_ref().is_some_and(|o| o.cast == ask.cast) {
                    *owner = None;
                }
                Err(error)
            }
        }
    }

    pub fn call(self: &Arc<Tv>, name: &str, params: &HashMap<String, String>, body: Vec<u8>) -> Reply {
        let param = |key: &str| params.get(key).cloned().unwrap_or_default();
        let done = |result: Result<(), String>| match result {
            Ok(()) => Reply::Json(json!({ "ok": true })),
            Err(error) => Reply::Error(502, error),
        };
        match name {
            "tv_find" => match if self.named.is_empty() { search() } else { Ok(self.named.clone()) } {
                Ok(list) => {
                    *self.found.lock().unwrap() = list.iter().map(|r| (r.id.clone(), r.clone())).collect();
                    Reply::Json(json!(list))
                }
                Err(error) => Reply::Error(502, format!("The server could not search its network: {error}")),
            },
            "tv_events" => Reply::Json(self.events(&param("cast"))),
            // A piece for a cast that was taken over is dropped: tv_events tells that page
            "tv_put" if !self.owns(&param("cast")) => done(Ok(())),
            "tv_put" => done(self.caster.put(param("key"), body)),
            _ => {
                let ask: Ask = match serde_json::from_slice(&body) {
                    Ok(ask) => ask,
                    Err(error) => return Reply::Error(400, error.to_string()),
                };
                if ask.cast.is_empty() {
                    return Reply::Error(400, "Expected a cast".into());
                }
                if name == "tv_start" {
                    return done(self.cast(ask));
                }
                if !self.owns(&ask.cast) {
                    return if name == "tv_stop" { done(Ok(())) } else { Reply::Error(409, "Another browser has the TV".into()) };
                }
                match name {
                    "tv_stop" => {
                        self.stop();
                        done(Ok(()))
                    }
                    "tv_control" => done(self.caster.control(&ask.action, ask.time)),
                    _ => done(self.caster.reload(ask.duration, ask.segment, ask.resume, ask.title, ask.artist)),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owned(tv: &Tv, cast: &str) {
        *tv.owner.lock().unwrap() = Some(Owner { cast: cast.into(), wanted: BTreeSet::new(), status: None, said: 0, seen: Instant::now() });
    }

    fn ask(tv: &Arc<Tv>, name: &str, body: Value) -> Reply {
        tv.call(name, &HashMap::new(), body.to_string().into_bytes())
    }

    #[test]
    fn named_tvs_are_offered_without_a_search() {
        let tvs = [config::Tv { name: "Office Hub".into(), address: "192.168.1.21:8009".parse().unwrap() }];
        let tv = Tv::start(0, None, &tvs);
        let Reply::Json(list) = tv.call("tv_find", &HashMap::new(), Vec::new()) else { panic!("no list") };
        assert_eq!(list, json!([{ "id": "192.168.1.21:8009", "name": "Office Hub", "model": "Office Hub", "addr": "192.168.1.21", "port": 8009 }]));
    }

    #[test]
    fn a_page_is_told_what_its_tv_wants_once() {
        let tv = Tv::start(0, None, &[]);
        owned(&tv, "a");
        let heard = tv.heard("a".into());
        heard(Event::Segment("seg2"));
        heard(Event::Segment("seg2"));
        heard(Event::Status(web_core::cast::Status { state: "playing", time: 3.0 }));
        let said = tv.events("a");
        assert_eq!(said["wanted"], json!(["seg2"]));
        assert_eq!(said["status"]["said"], 1);
        assert_eq!(tv.events("a")["wanted"], json!([]));
        assert_eq!(tv.events("b"), json!({ "mine": false }));
    }

    #[test]
    fn only_the_owner_is_heard_and_a_page_that_has_gone_loses_the_tv() {
        let tv = Tv::start(0, None, &[]);
        owned(&tv, "a");
        assert!(matches!(ask(&tv, "tv_control", json!({ "cast": "b", "action": "pause" })), Reply::Error(409, _)));
        ask(&tv, "tv_stop", json!({ "cast": "b" }));
        assert!(tv.owns("a"));
        tv.drop_gone(GONE);
        assert!(tv.owns("a"));
        tv.drop_gone(Duration::ZERO);
        assert!(!tv.owns("a"));
    }

    #[test]
    fn a_cast_goes_only_to_a_receiver_that_was_found() {
        let tv = Tv::start(0, None, &[]);
        let answer = ask(&tv, "tv_start", json!({ "cast": "a", "id": "10.0.0.1:8009", "duration": 10.0, "segment": 2.0 }));
        assert!(matches!(answer, Reply::Error(502, _)));
        assert!(!tv.owns("a"));
    }
}
