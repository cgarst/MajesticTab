//! The native library read's task: the Android foreground service and the iOS continued processing task that keep the read going when the
//! app is left. The read (library-read's `Reporter`) talks to a `TaskSink`; this file is that sink on each platform, and `sink` picks it.
//!
//! Android: four methods of MainActivity (android-MainActivity.kt: libraryTaskBegin, libraryTaskUpdate, libraryTaskEnd, libraryTaskCancelled)
//! called over JNI the way stem_split.rs calls its service, so the notification moves while the page is frozen.
//! iOS: library_task_ios.rs, which now holds the task itself.

#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_imports))]
use library_read::task::{Outcome, TaskSink};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use library_read::task::NoTask;
use tauri::AppHandle;

/// The task for a read that starts now.
pub fn sink(app: &AppHandle) -> Box<dyn TaskSink> {
    sink_with_id(app, "library-read")
}

/// A platform background-task sink with a custom notification id (Android) or continued-processing task (iOS).
pub fn sink_with_id(app: &AppHandle, id: &str) -> Box<dyn TaskSink> {
    #[cfg(target_os = "android")]
    {
        return Box::new(android::AndroidTask::with_id(app.clone(), id));
    }
    #[cfg(target_os = "ios")]
    {
        let _ = id;
        return Box::new(crate::library_task_ios::IosTask::new(app.clone()));
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (app, id);
        Box::new(NoTask::default())
    }
}

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use jni::objects::{JObject, JValue};
    use jni::JNIEnv;
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::Manager;

    /// How long the main thread gets to answer; a call that is not answered is dropped, never waited for twice.
    const ANSWER: Duration = Duration::from_secs(2);

    enum Arg {
        Str(String),
        Int(i32),
        Bool(bool),
    }

    pub struct AndroidTask {
        app: AppHandle,
        id: String,
    }

    impl AndroidTask {
        pub fn with_id(app: AppHandle, id: &str) -> Self {
            AndroidTask { app, id: id.to_string() }
        }
        fn id(&self) -> Arg {
            Arg::Str(self.id.clone())
        }
    }

    impl TaskSink for AndroidTask {
        fn begin(&mut self, title: &str, detail: &str) {
            call(&self.app, "libraryTaskBegin", vec![self.id(), Arg::Str(title.into()), Arg::Str(detail.into())], false);
        }
        fn update(&mut self, detail: &str, percent: u8, indeterminate: bool) {
            call(&self.app, "libraryTaskUpdate", vec![self.id(), Arg::Str(detail.into()), Arg::Int(percent as i32), Arg::Bool(indeterminate)], false);
        }
        fn end(&mut self, outcome: Outcome, message: &str) {
            call(&self.app, "libraryTaskEnd", vec![self.id(), Arg::Str(outcome.name().into()), Arg::Str(message.into())], false);
        }
        fn cancelled(&mut self) -> bool {
            call(&self.app, "libraryTaskCancelled", vec![self.id()], true)
        }
    }

    /// Calls a method of the activity on the thread it wants. With `answer`, returns the Boolean it gives back (false when it does not come).
    fn call(app: &AppHandle, method: &'static str, args: Vec<Arg>, answer: bool) -> bool {
        let Some(window) = app.get_webview_window("main") else { return false };
        let (tx, rx) = mpsc::channel();
        let sent = window.with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _| {
                let result = invoke(env, activity, method, &args, answer);
                if result.is_err() {
                    let _ = env.exception_describe();
                    let _ = env.exception_clear();
                }
                let _ = tx.send(result.unwrap_or(false));
            });
        });
        if sent.is_err() {
            return false;
        }
        if answer {
            rx.recv_timeout(ANSWER).unwrap_or(false)
        } else {
            false
        }
    }

    fn invoke(env: &mut JNIEnv, activity: &JObject, method: &str, args: &[Arg], answer: bool) -> jni::errors::Result<bool> {
        let strings = args
            .iter()
            .map(|a| match a {
                Arg::Str(s) => env.new_string(s).map(Some),
                _ => Ok(None),
            })
            .collect::<jni::errors::Result<Vec<_>>>()?;
        let mut signature = String::from("(");
        let mut values = Vec::new();
        for (arg, string) in args.iter().zip(&strings) {
            match (arg, string) {
                (Arg::Str(_), Some(s)) => {
                    signature.push_str("Ljava/lang/String;");
                    values.push(JValue::Object(s));
                }
                (Arg::Int(i), _) => {
                    signature.push('I');
                    values.push(JValue::Int(*i));
                }
                (Arg::Bool(b), _) => {
                    signature.push('Z');
                    values.push(JValue::Bool(*b as u8));
                }
                _ => {}
            }
        }
        signature.push(')');
        signature.push_str(if answer { "Z" } else { "V" });
        let result = env.call_method(activity, method, signature, &values)?;
        Ok(if answer { result.z()? } else { true })
    }
}
