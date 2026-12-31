//! Whether the app is in front. A phone app that is left can be suspended and its connections cut, so what fails then says
//! nothing about the server.

use tokio::sync::watch;

#[derive(Clone, Copy, Default)]
struct State {
    hidden: bool,
    /// How often the app has been left.
    left: u64,
}

/// Told by the page as it is left and brought back.
pub struct Presence(watch::Sender<State>);

impl Default for Presence {
    fn default() -> Self {
        Presence(watch::channel(State::default()).0)
    }
}

impl Presence {
    pub fn set_hidden(&self, hidden: bool) {
        self.0.send_modify(|s| {
            if hidden && !s.hidden {
                s.left += 1;
            }
            s.hidden = hidden;
        });
    }

    pub(crate) fn hidden(&self) -> bool {
        self.0.borrow().hidden
    }

    pub(crate) fn left(&self) -> u64 {
        self.0.borrow().left
    }

    pub(crate) async fn in_front(&self) {
        // the sender is this struct's own, so the wait cannot fail
        let _ = self.0.subscribe().wait_for(|s| !s.hidden).await;
    }
}
