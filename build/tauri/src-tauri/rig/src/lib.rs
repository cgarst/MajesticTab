//! The guitar rig: presets (a `.nam` amp capture plus pedals) played live, switched without clicks.
//!
//! `engine` is the signal path and knows nothing about devices; `live` connects it to the sound card with cpal.

pub mod backing;
pub mod calibration;
pub mod engine;
pub mod fx;
pub mod latency;
pub mod live;
pub mod preset;
#[cfg(target_os = "linux")]
pub mod route;
pub mod shift;

pub use calibration::Calibration;
pub use engine::{Engine, MAX_BLOCK, SAMPLE_RATE};
pub use preset::{Kind, Pedal, Preset};
