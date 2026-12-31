//! Takes the page's sound for NAM Rig to mix in, over a WebSocket on this computer: a worker sends it, so a busy page
//! does not hold it up. Each message is the source's slot (1 byte, then 3 unused), its sample rate (u32) and interleaved
//! stereo f32, all little-endian. The address carries a key of this run, so no other page can put sound in.

use std::hash::{BuildHasher, Hasher, RandomState};
use std::sync::{Arc, Mutex, OnceLock};

use futures_util::StreamExt;
use rig::backing::Feed;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};

#[derive(Default)]
pub struct Bridge {
    /// The running rig's, or none while it is off.
    feed: Arc<Mutex<Option<Arc<Feed>>>>,
    address: OnceLock<String>,
}

impl Bridge {
    pub fn feed(&self, feed: Option<Arc<Feed>>) {
        if let Ok(mut held) = self.feed.lock() {
            *held = feed;
        }
    }

    /// Starts listening the first time.
    pub fn address(&self) -> Result<String, String> {
        if let Some(address) = self.address.get() {
            return Ok(address.clone());
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        // RandomState is keyed from the system's random numbers
        let random = || RandomState::new().build_hasher().finish();
        let path = format!("/{:016x}{:016x}", random(), random());
        let address = format!("ws://127.0.0.1:{port}{path}");
        let feed = self.feed.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(listener) = tokio::net::TcpListener::from_std(listener) else { return };
            while let Ok((stream, _)) = listener.accept().await {
                tauri::async_runtime::spawn(serve(stream, path.clone(), feed.clone()));
            }
        });
        Ok(self.address.get_or_init(|| address).clone())
    }
}

async fn serve(stream: tokio::net::TcpStream, path: String, feed: Arc<Mutex<Option<Arc<Feed>>>>) {
    let check = |request: &Request, response: Response| {
        if request.uri().path() == path { Ok(response) } else { Err(ErrorResponse::new(None)) }
    };
    let Ok(mut socket) = tokio_tungstenite::accept_hdr_async(stream, check).await else { return };
    while let Some(Ok(message)) = socket.next().await {
        let Message::Binary(data) = message else { continue };
        let Some((head, body)) = data.split_at_checked(8) else { continue };
        let rate = u32::from_le_bytes([head[4], head[5], head[6], head[7]]);
        let samples: Vec<f32> = body.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
        if let Some(feed) = feed.lock().ok().and_then(|f| f.clone()) {
            feed.push(usize::from(head[0]), rate, &samples);
        }
    }
}
