//! The client of the MajesticTab Library Protocol, version 1: a library on a server the person hosts (the Google Drive server is
//! build/cloud-library/). Every call is a POST of JSON to one address, with the key in the body. It is the app's only client:
//! the page's store (src/storage/httpLibraryStore.js) and the phones' song downloads (download.rs) both go through it.
//! Nothing here knows about Tauri, so `cargo test` and the node tests (src/bin/cli.rs) run it as it is.
//!
//! No error or warning carries the server's address, host name or key: they are taken out here, as the page keeps a log.

pub mod api;
mod client;
pub mod download;
mod presence;
#[cfg(test)]
mod test_server;

pub use client::{Client, Env, Limits};
pub use presence::Presence;

use serde::Serialize;

/// Why an operation failed, as the page is told it: `code` is the protocol's (`conflict`, `not_found`, `bad_path`, ...), absent
/// when the server could not be reached.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Error {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub message: String,
    /// For a conflict, the version the file has now (null when it is gone).
    pub current: Option<String>,
}

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Error { code: None, message: message.into(), current: None }
    }

    /// The error of a reply, `{ code, message, current }`.
    fn from_reply(error: &serde_json::Value) -> Self {
        let code = error["code"].as_str().map(str::to_string);
        let message = match code.as_deref() {
            Some("unauthorized") => "The library server did not accept the key",
            _ => error["message"].as_str().unwrap_or("The library server failed"),
        };
        Error { code, message: message.into(), current: error["current"].as_str().map(str::to_string) }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}
