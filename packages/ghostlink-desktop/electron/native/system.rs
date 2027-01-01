//! Browser and clipboard actions for the native host.
use super::host;
use arboard::Clipboard;

#[derive(Default)]
pub struct System(Option<Clipboard>);

impl host::Actions for System {
    fn open(&mut self, url: &str) -> bool {
        open::that_detached(url).is_ok()
    }

    fn copy(&mut self, url: &str) -> bool {
        #[cfg(target_os = "macos")]
        use arboard::SetExtApple;
        #[cfg(target_os = "linux")]
        use arboard::SetExtLinux;
        #[cfg(target_os = "windows")]
        use arboard::SetExtWindows;

        if self.0.is_none() {
            self.0 = Clipboard::new().ok();
        }
        let Some(clipboard) = self.0.as_mut() else {
            return false;
        };
        let set = clipboard.set();
        #[cfg(target_os = "windows")]
        let set = set.exclude_from_monitoring();
        #[cfg(not(target_os = "windows"))]
        let set = set.exclude_from_history();
        set.text(url).is_ok()
    }
}
