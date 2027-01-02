//! "Show in folder" support for the evidence preview.
//!
//! The Tauri command in `lib.rs` resolves the indexed document through the
//! same lookup and file-existence checks as `open_original`, then hands the
//! resolved absolute path to this module. Nothing here accepts a path from the
//! webview, and no UI text (display name or relative path) is ever used.
//!
//! ## Why the native Shell API instead of `explorer.exe /select,`
//!
//! `SHOpenFolderAndSelectItems` receives the path as a UTF-16 string and lets
//! the shell open the file's parent folder with that item selected. There is
//! no command line, so no shell (`cmd.exe` or PowerShell) is involved and no
//! quoting or separator rules apply to Unicode names, spaces or commas.
//!
//! `explorer.exe /select,"<path>"` was rejected on purpose: it requires a
//! hand-built command line with Explorer's own comma/quote rules, and Explorer
//! routinely exits with a non-zero code even when the window opens, so a
//! spawn failure and a selection failure cannot be told apart reliably. The
//! Shell API returns an HRESULT, which lets the UI show a helpful error when
//! the selection really failed.

use std::path::Path;

/// Outcome method reported back to the webview for a successful reveal.
pub(crate) const REVEAL_METHOD: &str = "explorer-select";

/// Shows `path` selected in its parent folder using the native Windows Shell.
///
/// The path must already be the indexed, existing file resolved by the caller
/// (`document_file` in `lib.rs`).
pub(crate) fn reveal_platform(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        windows::open_folder_and_select(path)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("Show in folder is only available in the Windows version of ClueDocs.".into())
    }
}

#[cfg(windows)]
mod windows {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    type Hr = i32;

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> Hr;
        fn CoUninitialize();
    }

    #[link(name = "shell32")]
    extern "system" {
        fn ILCreateFromPathW(psz_path: *const u16) -> *mut c_void;
        fn ILFree(pidl: *mut c_void);
        fn SHOpenFolderAndSelectItems(
            pidl_folder: *const c_void,
            cidl: u32,
            apidl: *const *const c_void,
            flags: u32,
        ) -> Hr;
    }

    /// `SHOpenFolderAndSelectItems` must be called on a COM-initialized thread.
    /// A dedicated thread gives the call its own single-threaded apartment
    /// regardless of how the Tauri worker thread that invoked us was set up.
    pub(super) fn open_folder_and_select(path: &Path) -> Result<(), String> {
        let path = path.to_path_buf();
        std::thread::Builder::new()
            .name("cluedocs-reveal".into())
            .spawn(move || select_in_explorer(&path))
            .map_err(|error| format!("Windows couldn't start the folder selection: {error}"))?
            .join()
            .map_err(|_| "The folder selection stopped unexpectedly.".to_string())?
    }

    fn select_in_explorer(path: &Path) -> Result<(), String> {
        let init = unsafe {
            CoInitializeEx(
                std::ptr::null_mut(),
                COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
            )
        };
        if init < 0 {
            return Err(format!(
                "Windows couldn't prepare File Explorer selection (COM error 0x{:08X}).",
                init as u32
            ));
        }
        let _apartment = ComApartment;

        // ILCreateFromPathW takes a NUL-terminated UTF-16 path. The indexed
        // path goes in untouched: no quoting, escaping or command line.
        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let pidl = unsafe { ILCreateFromPathW(wide.as_ptr()) };
        if pidl.is_null() {
            return Err("Windows couldn't resolve this file's folder.".into());
        }
        // cidl = 0 with a fully qualified item ID list: the shell opens the
        // parent folder of the file and selects that file.
        let hr = unsafe { SHOpenFolderAndSelectItems(pidl, 0, std::ptr::null(), 0) };
        unsafe { ILFree(pidl) };
        if hr < 0 {
            return Err(format!(
                "Windows Explorer couldn't select this file (HRESULT 0x{:08X}).",
                hr as u32
            ));
        }
        Ok(())
    }

    /// Balances every successful `CoInitializeEx`, including `S_FALSE`.
    struct ComApartment;

    impl Drop for ComApartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }
}
