//! How a read of one file can fail. The JavaScript code reports a failure as the text of its error, and the page shows or compares that
//! text, so a failure whose text Rust can reproduce exactly is a `Message`. A failure whose text comes from the JavaScript engine itself
//! (the wording of a JSON syntax error, of an inflate error, of a file system error) is `NeedsJs`: the song is then read by the
//! JavaScript code, which gives the text it always gave.

#[derive(Debug, Clone, PartialEq)]
pub enum Fail {
    /// The exact `error.message` the JavaScript reader gives for this
    Message(String),
    /// Not reproducible here; why, for the log
    NeedsJs(String),
}

pub type R<T> = Result<T, Fail>;

pub fn msg<T>(m: impl Into<String>) -> R<T> {
    Err(Fail::Message(m.into()))
}

pub fn needs_js<T>(why: impl Into<String>) -> R<T> {
    Err(Fail::NeedsJs(why.into()))
}
