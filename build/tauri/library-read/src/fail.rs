//! How a read of one file can fail: with the text the page shows (`Message`), or because its bytes are not on this device (`Unavailable`).

#[derive(Debug, Clone, PartialEq)]
pub enum Fail {
    /// The error message, shown in a song's problems
    Message(String),
    /// Why, for the log
    Unavailable(String),
}

pub type R<T> = Result<T, Fail>;

pub fn msg<T>(m: impl Into<String>) -> R<T> {
    Err(Fail::Message(m.into()))
}

pub fn unavailable<T>(why: impl Into<String>) -> R<T> {
    Err(Fail::Unavailable(why.into()))
}
