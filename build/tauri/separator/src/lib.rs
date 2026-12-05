//! Splits a song into six stems with the network of htdemucs_6s on ONNX Runtime. The audio goes in and the stems come out
//! as raw floats: the app's webview decodes the song and encodes the stems.
//! The network, and the way a song is cut into segments and joined, follow Demucs by Meta Platforms, Inc. and affiliates
//! (MIT License, github.com/facebookresearch/demucs).

use std::fmt;

pub mod chunks;
pub mod engine;
pub mod model;
pub mod spec;
#[cfg(test)]
mod testing;

/// Sample frames the model takes at once (7.8 seconds).
pub const SEGMENT: usize = 343_980;
pub const BINS: usize = 2048;
pub const FRAMES: usize = 336;
pub const SOURCES: usize = 6;
/// The model's sources, in its order.
pub const NAMES: [&str; SOURCES] = ["drums", "bass", "other", "vocals", "guitar", "piano"];

#[derive(Debug)]
pub enum Error {
    Cancelled,
    /// The network could not be run. On a GPU, the CPU may still manage.
    Engine(String),
    Other(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Cancelled => f.write_str("cancelled"),
            Error::Engine(why) => write!(f, "the separation model could not run: {why}"),
            Error::Other(why) => f.write_str(why),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Error::Other(error.to_string())
    }
}
