//! Open at login for the store packages, which may not write a startup entry of their own (the `login-entry` feature
//! off): the Microsoft Store package declares a startup task (msix/AppxManifest.xml), and the Mac App Store app
//! registers itself with SMAppService. Both can also be turned off in the system's own settings.

#[cfg(target_os = "windows")]
mod system {
    use windows::core::{h, Result};
    use windows::ApplicationModel::Activation::ActivationKind;
    use windows::ApplicationModel::{AppInstance, StartupTask, StartupTaskState};

    /// The package's startup task; an error in an app that is not packaged.
    fn task() -> Result<StartupTask> {
        StartupTask::GetAsync(h!("MajesticTabStartup"))?.join()
    }

    fn on(state: StartupTaskState) -> bool {
        state == StartupTaskState::Enabled || state == StartupTaskState::EnabledByPolicy
    }

    pub fn status() -> Option<bool> {
        task().and_then(|t| t.State()).ok().map(on)
    }

    pub fn set(wanted: bool) -> std::result::Result<(), String> {
        let task = task().map_err(|e| e.message())?;
        if !wanted {
            return task.Disable().map_err(|e| e.message());
        }
        let state = task.RequestEnableAsync().and_then(|op| op.join()).map_err(|e| e.message())?;
        match state {
            s if on(s) => Ok(()),
            // Once turned off in Windows, only Windows can turn it on again
            StartupTaskState::DisabledByUser => Err("Turn MajesticTab on in Windows Settings, under Apps, Startup.".into()),
            _ => Err("This computer does not allow apps to start at sign-in.".into()),
        }
    }

    /// A startup task passes no arguments, so Windows is asked what started the app.
    pub fn started_by_it() -> bool {
        AppInstance::GetActivatedEventArgs()
            .and_then(|args| args.Kind())
            .is_ok_and(|kind| kind == ActivationKind::StartupTask)
    }
}

#[cfg(target_os = "macos")]
mod system {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{class, msg_send};
    use objc2_foundation::NSError;

    #[link(name = "ServiceManagement", kind = "framework")]
    extern "C" {}

    // SMAppServiceStatus
    const ENABLED: isize = 1;
    const REQUIRES_APPROVAL: isize = 2;

    /// This app as a login item; None before macOS 13.
    fn service() -> Option<Retained<AnyObject>> {
        let class = AnyClass::get(c"SMAppService")?;
        unsafe { msg_send![class, mainAppService] }
    }

    fn state(service: &AnyObject) -> isize {
        unsafe { msg_send![service, status] }
    }

    pub fn status() -> Option<bool> {
        service().map(|s| state(&s) == ENABLED)
    }

    pub fn set(wanted: bool) -> Result<(), String> {
        let service = service().ok_or("This version of macOS cannot do that.")?;
        let done: Result<(), Retained<NSError>> = unsafe {
            if wanted {
                msg_send![&*service, registerAndReturnError: _]
            } else {
                msg_send![&*service, unregisterAndReturnError: _]
            }
        };
        if wanted && state(&service) == REQUIRES_APPROVAL {
            return Err("Allow MajesticTab in System Settings, under General, Login Items.".into());
        }
        done.map_err(|e| e.localizedDescription().to_string())
    }

    /// macOS says so in the event that opened the app, which is only there while the app is still launching.
    pub fn started_by_it() -> bool {
        const PROPERTY_DATA: u32 = u32::from_be_bytes(*b"prdt"); // keyAEPropData
        const AS_LOGIN_ITEM: u32 = u32::from_be_bytes(*b"lgit"); // keyAELaunchedAsLogInItem
        unsafe {
            let manager: Retained<AnyObject> = msg_send![class!(NSAppleEventManager), sharedAppleEventManager];
            let event: Option<Retained<AnyObject>> = msg_send![&*manager, currentAppleEvent];
            let Some(event) = event else { return false };
            let data: Option<Retained<AnyObject>> = msg_send![&*event, paramDescriptorForKeyword: PROPERTY_DATA];
            data.is_some_and(|d| {
                let code: u32 = msg_send![&*d, enumCodeValue];
                code == AS_LOGIN_ITEM
            })
        }
    }
}

pub use system::{set, started_by_it, status};
