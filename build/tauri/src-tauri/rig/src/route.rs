//! While the rig runs it takes charge of the app's other sound (the webview's synth, recordings and metronome): which
//! output it plays on, and how loud, so the guitar has room without being boosted past full scale. Each of the app's
//! playback streams gets the `target.object` a mixer's "move to" sets and its own `volume`, including streams that
//! start later, and gets both back when the route is dropped. The stream's volume in the system mixer is not touched.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::thread::JoinHandle;

use pipewire as pw;
use pw::metadata::Metadata;
use pw::node::{Node, NodeListener};
use pw::spa::param::ParamType;
use pw::spa::pod::{Object, Pod, Property, Value, serialize::PodSerializer};
use pw::types::ObjectType;

enum Ask {
    Level(f32),
    Stop,
}

pub struct Route {
    ask: pw::channel::Sender<Ask>,
    thread: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct State {
    metadata: Option<Metadata>,
    /// The `object.serial` of the output, once seen.
    sink: Option<String>,
    /// The gain the streams play at, 1 being as they are.
    level: f32,
    /// Every playback stream, kept bound to hear whose it is.
    streams: HashMap<u32, (Node, NodeListener)>,
    ours: HashSet<u32>,
    moved: HashSet<u32>,
    levelled: HashMap<u32, f32>,
}

impl State {
    fn apply(&mut self) {
        for &id in &self.ours {
            if let (Some(metadata), Some(sink)) = (&self.metadata, &self.sink)
                && self.moved.insert(id)
            {
                metadata.set_property(id, "target.object", Some("Spa:Id"), Some(sink));
            }
            if self.levelled.get(&id).copied().unwrap_or(1.0) != self.level
                && let Some((node, _)) = self.streams.get(&id)
            {
                set_volume(node, self.level);
                self.levelled.insert(id, self.level);
            }
        }
    }

    fn release(&mut self) {
        for (id, _) in self.levelled.drain() {
            if let Some((node, _)) = self.streams.get(&id) {
                set_volume(node, 1.0);
            }
        }
        if let Some(metadata) = &self.metadata {
            for id in self.moved.drain() {
                metadata.set_property(id, "target.object", None, None);
            }
        }
    }
}

fn set_volume(node: &Node, volume: f32) {
    let props = Value::Object(Object {
        type_: pw::spa::sys::SPA_TYPE_OBJECT_Props,
        id: ParamType::Props.as_raw(),
        properties: vec![Property::new(pw::spa::sys::SPA_PROP_volume, Value::Float(volume))],
    });
    let Ok((bytes, _)) = PodSerializer::serialize(std::io::Cursor::new(Vec::new()), &props) else { return };
    if let Some(pod) = Pod::from_bytes(bytes.get_ref()) {
        node.set_param(ParamType::Props, 0, pod);
    }
}

impl Route {
    /// Takes charge of the streams of the application called `app` (any case): they go to the sink whose node is named
    /// `sink`, or stay where they are with none, and play at `level` (a gain).
    pub fn start(sink: Option<&str>, app: &str, level: f32) -> Route {
        let (ask, asked) = pw::channel::channel::<Ask>();
        let (sink, app) = (sink.map(str::to_owned), app.to_owned());
        let thread = std::thread::spawn(move || {
            if let Err(e) = run(sink, app, level, asked) {
                eprintln!("rig: the app's sound is left as it is: {e}");
            }
        });
        Route { ask, thread: Some(thread) }
    }

    pub fn set_level(&self, level: f32) {
        let _ = self.ask.send(Ask::Level(level));
    }
}

impl Drop for Route {
    fn drop(&mut self) {
        let _ = self.ask.send(Ask::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run(sink: Option<String>, app: String, level: f32, asked: pw::channel::Receiver<Ask>) -> Result<(), pw::Error> {
    pw::init();
    let main_loop = pw::main_loop::MainLoopRc::new(None)?;
    let context = pw::context::ContextRc::new(&main_loop, None)?;
    let core = context.connect_rc(None)?;
    let registry = core.get_registry_rc()?;
    let state = Rc::new(RefCell::new(State { level, ..State::default() }));
    let last = Rc::new(Cell::new(None));

    // Quits once the server has taken the release
    let _done = {
        let (main_loop, last) = (main_loop.clone(), last.clone());
        core.add_listener_local()
            .done(move |id, seq| {
                if id == pw::core::PW_ID_CORE && last.get() == Some(seq) {
                    main_loop.quit();
                }
            })
            .register()
    };

    let _globals = {
        let (weak, state, removed) = (registry.downgrade(), state.clone(), state.clone());
        registry
            .add_listener_local()
            .global(move |global| {
                let (Some(registry), Some(props)) = (weak.upgrade(), global.props) else { return };
                match global.type_ {
                    ObjectType::Metadata if props.get("metadata.name") == Some("default") => {
                        state.borrow_mut().metadata = registry.bind(global).ok();
                    }
                    ObjectType::Node if sink.is_some() && props.get("node.name") == sink.as_deref() && props.get("media.class") == Some("Audio/Sink") => {
                        state.borrow_mut().sink = props.get("object.serial").map(str::to_owned);
                    }
                    ObjectType::Node if props.get("media.class") == Some("Stream/Output/Audio") => {
                        let Ok(node) = registry.bind::<Node, _>(global) else { return };
                        let (id, app, heard) = (global.id, app.clone(), Rc::downgrade(&state));
                        let listener = node
                            .add_listener_local()
                            .info(move |info| {
                                let named = info.props().and_then(|p| p.get("application.name"));
                                let Some(state) = heard.upgrade() else { return };
                                if named.is_some_and(|n| n.eq_ignore_ascii_case(&app)) {
                                    let mut state = state.borrow_mut();
                                    state.ours.insert(id);
                                    state.apply();
                                }
                            })
                            .register();
                        state.borrow_mut().streams.insert(id, (node, listener));
                    }
                    _ => return,
                }
                state.borrow_mut().apply();
            })
            .global_remove(move |id| {
                let mut state = removed.borrow_mut();
                state.streams.remove(&id);
                state.ours.remove(&id);
                state.moved.remove(&id);
                state.levelled.remove(&id);
            })
            .register()
    };

    let _stop = {
        let (core, state, last, quit) = (core.clone(), state.clone(), last.clone(), main_loop.clone());
        asked.attach(main_loop.loop_(), move |ask| match ask {
            Ask::Level(level) => {
                let mut state = state.borrow_mut();
                state.level = level;
                state.apply();
            }
            Ask::Stop => {
                state.borrow_mut().release();
                match core.sync(0) {
                    Ok(seq) => last.set(Some(seq)),
                    Err(_) => quit.quit(),
                }
            }
        })
    };

    main_loop.run();
    Ok(())
}
