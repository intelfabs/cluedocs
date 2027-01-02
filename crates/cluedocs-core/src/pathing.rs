use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::error::{ClueDocsError, Result};
use crate::model::{DocumentStatus, Format, SourceKind, SourceStatus};

const MAX_SCAN_DEPTH: usize = 64;
const MAX_SCAN_FILES: usize = 500_000;

#[cfg(windows)]
mod win_attr {
    pub const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    pub const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
    pub const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
    pub const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    pub const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x40000;
    pub const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x400000;

    pub fn attributes(metadata: &std::fs::Metadata) -> u32 {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes()
    }

    pub fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
        attributes(metadata) & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }

    pub fn is_hidden_or_system(metadata: &std::fs::Metadata) -> bool {
        let attrs = attributes(metadata);
        attrs & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0
    }

    pub fn is_cloud_placeholder(metadata: &std::fs::Metadata) -> bool {
        let attrs = attributes(metadata);
        attrs
            & (FILE_ATTRIBUTE_OFFLINE
                | FILE_ATTRIBUTE_RECALL_ON_OPEN
                | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
            != 0
    }
}

#[cfg(not(windows))]
mod win_attr {
    pub fn is_reparse_point(_metadata: &std::fs::Metadata) -> bool {
        _metadata.file_type().is_symlink()
    }
    pub fn is_hidden_or_system(_metadata: &std::fs::Metadata) -> bool {
        false
    }
    pub fn is_cloud_placeholder(_metadata: &std::fs::Metadata) -> bool {
        false
    }
}

/// Attribute-only Win32 file identity. It opens a handle with
/// `FILE_READ_ATTRIBUTES` (never `GENERIC_READ`) and asks for `FileIdInfo`
/// (128-bit file ID plus volume serial). No file content is read.
#[cfg(windows)]
mod win_identity {
    use std::ffi::c_void;
    use std::fs;
    use std::path::Path;

    type Handle = *mut c_void;

    #[repr(C)]
    struct FileIdInfo {
        _volume_serial_number: u64,
        file_id: [u8; 16],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateFileW(
            file_name: *const u16,
            desired_access: u32,
            share_mode: u32,
            security_attributes: *const c_void,
            creation_disposition: u32,
            flags_and_attributes: u32,
            template_file: Handle,
        ) -> Handle;
        fn GetFileInformationByHandleEx(
            file: Handle,
            information_class: i32,
            information: *mut c_void,
            buffer_size: u32,
        ) -> i32;
        fn GetFinalPathNameByHandleW(
            file: Handle,
            file_path: *mut u16,
            file_path_length: u32,
            flags: u32,
        ) -> u32;
        fn CloseHandle(object: Handle) -> i32;
        fn GetDriveTypeW(root_path_name: *const u16) -> u32;
        fn GetVolumePathNameW(
            file_name: *const u16,
            volume_path_name: *mut u16,
            buffer_length: u32,
        ) -> i32;
        fn GetVolumeNameForVolumeMountPointW(
            volume_mount_point: *const u16,
            volume_name: *mut u16,
            buffer_length: u32,
        ) -> i32;
    }

    const FILE_READ_ATTRIBUTES: u32 = 0x80;
    const FILE_SHARE_READ_WRITE_DELETE: u32 = 0x7;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_ID_INFO_CLASS: i32 = 18;
    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;
    const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
    const MAX_VOLUME_PATH: usize = 1024;
    const MAX_VOLUME_NAME: usize = 128;
    const MAX_FINAL_PATH: usize = 32_768;

    /// Closes the attribute handle on every return path.
    struct OwnedHandle(Handle);

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            // SAFETY: the handle came from a successful CreateFileW call and
            // is closed exactly once here.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    fn wide_null(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Builds the `\\?\` (or `\\?\UNC\`) form so long local paths work with
    /// the attribute APIs. Returns None for relative, device, or unknown shapes.
    fn verbatim_path(path: &Path) -> Option<String> {
        let raw = path.as_os_str().to_string_lossy().replace('/', "\\");
        if raw.is_empty() {
            return None;
        }
        if raw.starts_with(r"\\?\") {
            return Some(raw);
        }
        if let Some(rest) = raw.strip_prefix(r"\\") {
            // Device namespace paths (\\.\...) are not document locations and
            // must not be treated as UNC shares.
            if rest.starts_with(".\\") {
                return None;
            }
            return Some(format!(r"\\?\UNC\{rest}"));
        }
        let bytes = raw.as_bytes();
        if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\'
        {
            return Some(format!(r"\\?\{raw}"));
        }
        None
    }

    fn normalize_volume_guid(raw: &str) -> Option<String> {
        let mut value = raw.trim().to_ascii_lowercase();
        if let Some(rest) = value.strip_prefix(r"\\?\") {
            value = rest.to_string();
        }
        while value.ends_with('\\') {
            value.pop();
        }
        if !value.starts_with("volume{") || !value.ends_with('}') {
            return None;
        }
        Some(value)
    }

    /// Resolves the volume GUID that contains `path` and accepts it only when
    /// it is a local fixed/removable volume. Used for the final path of an
    /// already-opened handle, so remote targets and other-volume targets are
    /// judged by where the open actually landed rather than by the input text.
    pub(super) fn local_volume_guid_for_path(path: &str) -> Option<String> {
        if super::is_network_path(path) {
            return None;
        }
        let wide = wide_null(path);
        let mut volume_path = [0u16; MAX_VOLUME_PATH];
        // SAFETY: wide is null-terminated and the buffer is sized for the API.
        let ok = unsafe {
            GetVolumePathNameW(
                wide.as_ptr(),
                volume_path.as_mut_ptr(),
                volume_path.len() as u32,
            )
        };
        if ok == 0 {
            return None;
        }
        let root_len = volume_path.iter().position(|&unit| unit == 0)?;
        let root = String::from_utf16_lossy(&volume_path[..root_len]);
        let root = root.strip_prefix(r"\\?\").unwrap_or(&root).to_string();
        if super::is_network_path(&root) {
            return None;
        }
        let root_wide = wide_null(&root);
        // SAFETY: root_wide is null-terminated.
        let drive_type = unsafe { GetDriveTypeW(root_wide.as_ptr()) };
        if drive_type != DRIVE_FIXED && drive_type != DRIVE_REMOVABLE {
            return None;
        }
        let mut volume_name = [0u16; MAX_VOLUME_NAME];
        // SAFETY: root_wide is null-terminated and ends with a backslash.
        let ok = unsafe {
            GetVolumeNameForVolumeMountPointW(
                root_wide.as_ptr(),
                volume_name.as_mut_ptr(),
                volume_name.len() as u32,
            )
        };
        if ok == 0 {
            return None;
        }
        let name_len = volume_name.iter().position(|&unit| unit == 0)?;
        let raw_name = String::from_utf16_lossy(&volume_name[..name_len]);
        normalize_volume_guid(&raw_name)
    }

    /// True only when the opened handle's final path resolves to the same
    /// local volume as the requested path's volume GUID. A link or junction
    /// reached through a parent directory can redirect the open to another
    /// local volume or to a UNC/remote target; both are refused.
    fn final_path_volume_matches(handle: Handle, expected_volume: &str) -> bool {
        let mut buffer = [0u16; MAX_FINAL_PATH];
        // SAFETY: buffer is sized and handle is valid.
        let len = unsafe {
            GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, 0)
        };
        if len == 0 || len as usize >= buffer.len() {
            return false;
        }
        let final_path = String::from_utf16_lossy(&buffer[..len as usize]);
        match local_volume_guid_for_path(&final_path) {
            Some(guid) => guid == expected_volume,
            None => false,
        }
    }

    pub fn physical_file_key(path: &Path, metadata: &fs::Metadata) -> Option<String> {
        // Never open a known cloud placeholder: obtaining its identity must not
        // trigger a recall/download.
        if super::win_attr::is_cloud_placeholder(metadata) {
            return None;
        }
        // A path that is itself a reparse point (file symlink, directory
        // junction, mount point, cloud placeholder) names a link, not a file.
        // Opening it would follow the link to a target that may live on
        // another local volume or on a remote share, so no physical identity
        // is claimed: the caller falls back to the path namespace instead.
        // Hard links are ordinary files and are unaffected.
        let link_metadata = fs::symlink_metadata(path).ok()?;
        if super::win_attr::is_reparse_point(&link_metadata)
            || super::win_attr::is_reparse_point(metadata)
        {
            return None;
        }
        let raw_display = path.as_os_str().to_string_lossy().replace('/', "\\");
        // Known network shares are rejected before any API call. Mapped network
        // drives are rejected below through GetDriveTypeW.
        if super::is_network_path(&raw_display) {
            return None;
        }
        let verbatim = verbatim_path(path)?;
        let verbatim_wide = wide_null(&verbatim);

        // The volume mount root that contains this exact path.
        let mut volume_path = [0u16; MAX_VOLUME_PATH];
        // SAFETY: buffers are sized and null-terminated as the API requires.
        let ok = unsafe {
            GetVolumePathNameW(
                verbatim_wide.as_ptr(),
                volume_path.as_mut_ptr(),
                volume_path.len() as u32,
            )
        };
        if ok == 0 {
            return None;
        }
        let root_len = volume_path.iter().position(|&unit| unit == 0)?;
        let root = String::from_utf16_lossy(&volume_path[..root_len]);
        let root = root.strip_prefix(r"\\?\").unwrap_or(&root).to_string();
        if super::is_network_path(&root) {
            return None;
        }
        let root_wide = wide_null(&root);
        // SAFETY: root_wide is null-terminated.
        let drive_type = unsafe { GetDriveTypeW(root_wide.as_ptr()) };
        // Only local volumes get physical keys (fixed disks and removable
        // local media). Remote, CD-ROM, RAM disk, and unknown types return None.
        if drive_type != DRIVE_FIXED && drive_type != DRIVE_REMOVABLE {
            return None;
        }

        // Namespace by the volume GUID, not just the 32/64-bit serial, so two
        // local volumes with coincident serials can never collide.
        let mut volume_name = [0u16; MAX_VOLUME_NAME];
        // SAFETY: root_wide is null-terminated and ends with a backslash.
        let ok = unsafe {
            GetVolumeNameForVolumeMountPointW(
                root_wide.as_ptr(),
                volume_name.as_mut_ptr(),
                volume_name.len() as u32,
            )
        };
        if ok == 0 {
            return None;
        }
        let name_len = volume_name.iter().position(|&unit| unit == 0)?;
        let raw_name = String::from_utf16_lossy(&volume_name[..name_len]);
        let normalized_volume = normalize_volume_guid(&raw_name)?;

        // Attribute-only open: no GENERIC_READ, no data access. The input
        // itself is not a reparse point, but a parent directory may still be a
        // junction; the final-path check below handles that.
        // SAFETY: verbatim_wide is null-terminated; all other pointers are null.
        let handle = unsafe {
            CreateFileW(
                verbatim_wide.as_ptr(),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ_WRITE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return None;
        }
        let handle = OwnedHandle(handle);
        // The requested path's volume GUID must describe where the open
        // actually landed. A parent-directory junction to another local volume
        // or to a remote share is refused rather than paired with this
        // volume's GUID.
        if !final_path_volume_matches(handle.0, &normalized_volume) {
            return None;
        }
        let mut info = FileIdInfo {
            _volume_serial_number: 0,
            file_id: [0u8; 16],
        };
        // SAFETY: handle is valid and info is a correctly sized FILE_ID_INFO.
        let ok = unsafe {
            GetFileInformationByHandleEx(
                handle.0,
                FILE_ID_INFO_CLASS,
                &mut info as *mut FileIdInfo as *mut c_void,
                std::mem::size_of::<FileIdInfo>() as u32,
            )
        };
        if ok == 0 {
            // No weaker 64-bit fallback: without the full 128-bit identity the
            // key is unknown (None). The guard still closes the handle.
            return None;
        }
        use std::fmt::Write as _;
        let mut file_id_hex = String::with_capacity(32);
        for byte in info.file_id {
            let _ = write!(&mut file_id_hex, "{byte:02x}");
        }
        Some(format!("winvol1:{normalized_volume}|{file_id_hex}"))
    }
}

/// Returns a stable identity for the local file or directory behind `path`, or
/// `None` when the platform cannot supply a reliable one (remote volume,
/// cloud placeholder, unsupported file system, or any API failure).
///
/// The key is evidence of physical identity, not a content hash: hard links and
/// path aliases resolve to the same key; a copy at another path does not. No
/// file content is ever read.
pub fn physical_file_key(path: &Path, metadata: &fs::Metadata) -> Option<String> {
    #[cfg(windows)]
    {
        win_identity::physical_file_key(path, metadata)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = path;
        Some(format!("unix1:{:x}:{:x}", metadata.dev(), metadata.ino()))
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (path, metadata);
        None
    }
}

/// Convenience wrapper for callers that do not already hold metadata (the
/// migration backfill). Any metadata failure yields `None`, never an error.
pub fn physical_file_key_for_path(path: &Path) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    physical_file_key(path, &metadata)
}

pub fn path_key(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', "\\").to_lowercase()
    } else {
        path.to_string()
    }
}

pub fn is_network_path(path: &str) -> bool {
    let normalized = if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        path.to_string()
    };
    normalized.starts_with(r"\\") && !normalized.starts_with(r"\\?\")
}

pub fn simplify_verbatim(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('/', "\\");
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else if raw.starts_with(r"\\?\") || raw.starts_with(r"\??\") {
        raw.trim_start_matches(r"\\?\").to_string()
    } else {
        raw
    }
}

pub fn strip_surrounding_quotes(input: &str) -> String {
    let mut value = input.trim();
    loop {
        let chars: Vec<char> = value.chars().collect();
        if chars.len() >= 2 {
            let first = chars[0];
            let last = chars[chars.len() - 1];
            let matching = (first == '"' && last == '"')
                || (first == '\'' && last == '\'')
                || (first == '“' && last == '”')
                || (first == '‘' && last == '’');
            if matching {
                value = value[first.len_utf8()..value.len() - last.len_utf8()].trim();
                continue;
            }
        }
        break;
    }
    value.to_string()
}

/// Expands Windows-style `%NAME%` environment variables and returns the
/// expanded string plus any variable names consulted.
pub fn expand_environment(input: &str) -> std::result::Result<(String, Vec<String>), String> {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut used = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '%' {
            if let Some(rel_end) = chars[i + 1..].iter().position(|c| *c == '%') {
                let end = i + 1 + rel_end;
                let name: String = chars[i + 1..end].iter().collect();
                let valid = !name.is_empty()
                    && name
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '(' || c == ')');
                if valid {
                    match std::env::var(&name) {
                        Ok(value) => {
                            used.push(name);
                            out.push_str(&value);
                            i = end + 1;
                            continue;
                        }
                        Err(_) => {
                            return Err(format!(
                                "The environment variable %{name}% isn't set on this computer."
                            ));
                        }
                    }
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    Ok((out, used))
}

pub fn modified_ns(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

pub fn modified_iso(modified_ns: i64) -> Option<String> {
    if modified_ns <= 0 {
        return None;
    }
    let seconds = (modified_ns / 1_000_000_000) as i64;
    let nanos = (modified_ns % 1_000_000_000) as u32;
    chrono::DateTime::<chrono::Utc>::from_timestamp(seconds, nanos)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

pub fn friendly_io(context: &str, error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::NotFound => format!("{context}: the path no longer exists."),
        std::io::ErrorKind::PermissionDenied => {
            format!("{context}: Windows denied access. Check permissions and try again.")
        }
        _ => format!("{context}: {error}"),
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedInput {
    pub input: String,
    pub path: PathBuf,
    pub resolved: String,
    pub kind: SourceKind,
    pub display_name: String,
    pub is_network: bool,
    pub format: Option<Format>,
    pub size_bytes: i64,
    pub modified_ns: i64,
}

pub fn display_name_for(path: &Path, fallback: &str) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn validate_absolute_shape(text: &str) -> Result<()> {
    let path = Path::new(text);
    if text.is_empty() {
        return Err(ClueDocsError::InvalidPath(
            "Enter a folder or document path first.".into(),
        ));
    }
    if !path.is_absolute() {
        return Err(ClueDocsError::InvalidPath(format!(
            "“{text}” is not a full path. Use an absolute path such as C:\\Users\\Name\\Documents\\Research."
        )));
    }
    // Windows drive-relative paths (C:folder) are not absolute; reject any
    // remaining CurDir/ParentDir-only or Prefix-without-Root shapes.
    let mut has_root = false;
    for component in path.components() {
        match component {
            Component::RootDir | Component::Prefix(_) => {
                if matches!(component, Component::RootDir) {
                    has_root = true;
                }
            }
            _ => {}
        }
    }
    if !has_root {
        return Err(ClueDocsError::InvalidPath(format!(
            "“{text}” needs a drive or network share, for example C:\\Research or \\\\server\\share\\research."
        )));
    }
    Ok(())
}

pub fn resolve_existing(raw: &str) -> Result<ResolvedInput> {
    let unquoted = strip_surrounding_quotes(raw);
    if unquoted.is_empty() {
        return Err(ClueDocsError::InvalidPath(
            "Enter a folder or document path first.".into(),
        ));
    }
    let (expanded, _) = expand_environment(&unquoted).map_err(ClueDocsError::InvalidPath)?;
    let expanded = strip_surrounding_quotes(&expanded);
    if expanded.is_empty() {
        return Err(ClueDocsError::InvalidPath(
            "That environment variable is empty, so there is no path to open.".into(),
        ));
    }
    validate_absolute_shape(&expanded)?;
    let started = Path::new(&expanded);
    let metadata = fs::metadata(started).map_err(|error| {
        let reason = match error.kind() {
            std::io::ErrorKind::NotFound => {
                "ClueDocs couldn't find that path. Check the spelling or whether a drive or network share is connected."
            }
            std::io::ErrorKind::PermissionDenied => {
                "That location can't be opened. Check its permissions or whether the drive or network share is available."
            }
            _ => "That location can't be opened right now. Check that it exists and that you can access it.",
        };
        ClueDocsError::InvalidPath(format!("{reason} ({expanded})"))
    })?;
    let canonical = dunce::canonicalize(started).map_err(|error| {
        ClueDocsError::InvalidPath(format!(
            "That location can't be resolved: {}",
            friendly_io("Path error", &error)
        ))
    })?;
    let resolved = simplify_verbatim(&canonical);
    let file_type = metadata.file_type();
    if file_type.is_dir() {
        let display_name = display_name_for(&canonical, &resolved);
        Ok(ResolvedInput {
            input: raw.to_string(),
            path: canonical,
            resolved: resolved.clone(),
            kind: SourceKind::Folder,
            display_name,
            is_network: is_network_path(&resolved),
            format: None,
            size_bytes: 0,
            modified_ns: modified_ns(&metadata),
        })
    } else if file_type.is_file() {
        let display_name = display_name_for(&canonical, &resolved);
        let extension = canonical
            .extension()
            .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        let format = Format::from_extension(&extension).ok_or_else(|| {
            let shown = if extension.is_empty() {
                "a file without an extension".to_string()
            } else {
                format!(".{extension} files")
            };
            ClueDocsError::InvalidPath(format!(
                "ClueDocs can't index {shown}. Choose a PDF, DOCX, TXT, or Markdown (.md, .markdown) document."
            ))
        })?;
        Ok(ResolvedInput {
            input: raw.to_string(),
            path: canonical,
            resolved: resolved.clone(),
            kind: SourceKind::File,
            display_name,
            is_network: is_network_path(&resolved),
            format: Some(format),
            size_bytes: metadata.len().min(i64::MAX as u64) as i64,
            modified_ns: modified_ns(&metadata),
        })
    } else {
        Err(ClueDocsError::InvalidPath(
            "That path isn't a regular file or folder. Choose a local folder or supported document."
                .into(),
        ))
    }
}

#[derive(Debug, Clone)]
pub struct ScannedFile {
    pub path: String,
    pub path_key: String,
    pub relative_path: String,
    pub display_name: String,
    pub format: Option<Format>,
    pub extension: String,
    pub size_bytes: i64,
    pub modified_ns: i64,
    pub pre_status: Option<DocumentStatus>,
    pub pre_detail: Option<String>,
    /// Physical identity probed from the same metadata as the scan. `None`
    /// means unknown (never a claim of a new file or of equality).
    pub physical_file_key: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ScanResult {
    pub files: Vec<ScannedFile>,
    pub warnings: Vec<String>,
}

fn extension_of(path: &Path) -> String {
    path.extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

fn unsupported_detail(extension: &str) -> String {
    if extension.is_empty() {
        "Unsupported file type. Supported: PDF, DOCX, TXT, Markdown (.md, .markdown).".into()
    } else {
        format!(
            "Unsupported .{extension} file. Supported: PDF, DOCX, TXT, Markdown (.md, .markdown)."
        )
    }
}

fn make_scanned(
    path: &Path,
    metadata: &fs::Metadata,
    relative_path: String,
    display_name: String,
    explicit_file: bool,
    probe_physical_identity: bool,
) -> ScannedFile {
    let extension = extension_of(path);
    let format = Format::from_extension(&extension);
    let resolved = simplify_verbatim(path);
    let mut pre_status: Option<DocumentStatus> = None;
    let mut pre_detail: Option<String> = None;

    let temp_office = display_name.starts_with("~$");
    if format.is_none() {
        pre_status = Some(DocumentStatus::Unsupported);
        pre_detail = Some(unsupported_detail(&extension));
    } else if !explicit_file && temp_office {
        pre_status = Some(DocumentStatus::Excluded);
        pre_detail = Some("Temporary Office lock file; not a document.".into());
    } else if !explicit_file && win_attr::is_hidden_or_system(metadata) {
        pre_status = Some(DocumentStatus::Excluded);
        pre_detail = Some("Hidden or system file; excluded from scanning.".into());
    } else if win_attr::is_cloud_placeholder(metadata) {
        pre_status = Some(DocumentStatus::Unavailable);
        pre_detail = Some(
            "Online-only or offline file. ClueDocs did not open it to avoid downloading it."
                .into(),
        );
    }

    ScannedFile {
        path_key: path_key(&resolved),
        // Preview-only scans never read `physical_file_key`; they skip the
        // per-file volume/file-id probe (which opens the file) and keep every
        // other field identical. add_sources/refresh_library always pass true.
        physical_file_key: if probe_physical_identity {
            physical_file_key(path, metadata)
        } else {
            None
        },
        path: resolved,
        relative_path,
        display_name,
        format,
        extension,
        size_bytes: metadata.len().min(i64::MAX as u64) as i64,
        modified_ns: modified_ns(metadata),
        pre_status,
        pre_detail,
    }
}

fn join_relative(prefix: &str, relative: &Path) -> String {
    let rel = relative
        .components()
        .filter_map(|c| match c {
            Component::Normal(value) => Some(value.to_string_lossy().to_string()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if rel.is_empty() {
        prefix.to_string()
    } else {
        format!("{prefix}/{rel}")
    }
}

/// Enumerates only the chosen folder (and its descendants when explicitly
/// requested) and probes each file's physical identity. Reparse-point
/// directories are never followed. `add_sources` and `refresh_library` use
/// this full scan.
pub fn scan_folder(
    folder: &Path,
    display_prefix: &str,
    include_subfolders: bool,
) -> Result<ScanResult> {
    scan_folder_inner(folder, display_prefix, include_subfolders, true)
}

/// Preview-only variant of [`scan_folder`]: identical discovery, ordering,
/// metadata checks, warnings, supported/unsupported classification, path keys
/// and sizes, but it does not probe the physical file identity of each entry.
/// The preview response never reads `physical_file_key`, while `add_sources`
/// and `refresh_library` keep using `scan_folder`, so stored identities and
/// indexing semantics are unchanged. Skipping the probe also avoids opening
/// each candidate file while the user is only previewing a folder.
pub fn scan_folder_for_preview(
    folder: &Path,
    display_prefix: &str,
    include_subfolders: bool,
) -> Result<ScanResult> {
    scan_folder_inner(folder, display_prefix, include_subfolders, false)
}

fn scan_folder_inner(
    folder: &Path,
    display_prefix: &str,
    include_subfolders: bool,
    probe_physical_identity: bool,
) -> Result<ScanResult> {
    let mut result = ScanResult::default();
    let mut stack: Vec<(PathBuf, usize)> = vec![(folder.to_path_buf(), 0)];
    let mut seen_dirs: HashSet<String> = HashSet::new();

    while let Some((dir, depth)) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) => {
                if depth == 0 {
                    return Err(ClueDocsError::InvalidPath(format!(
                        "That folder can't be opened: {}",
                        friendly_io("Folder error", &error)
                    )));
                }
                result
                    .warnings
                    .push(format!("Skipped an unreadable subfolder: {}", dir.display()));
                continue;
            }
        };
        let mut paths: Vec<PathBuf> = Vec::new();
        for entry in entries {
            match entry {
                Ok(entry) => paths.push(entry.path()),
                Err(error) => result
                    .warnings
                    .push(format!("Skipped an unreadable folder entry: {error}")),
            }
        }
        paths.sort_by(|a, b| {
            a.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase()
                .cmp(
                    &b.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_lowercase(),
                )
        });

        for path in paths {
            if result.files.len() >= MAX_SCAN_FILES {
                return Err(ClueDocsError::message(format!(
                    "This folder contains more than {MAX_SCAN_FILES} files. Choose a narrower folder or add individual documents."
                )));
            }
            let metadata = match fs::metadata(&path) {
                Ok(metadata) => metadata,
                Err(error) => {
                    result
                        .warnings
                        .push(format!("Skipped {}: {}", path.display(), friendly_io("File error", &error)));
                    continue;
                }
            };
            let file_name = path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_else(|| "Unnamed".into());
            if metadata.is_dir() {
                if !include_subfolders || depth >= MAX_SCAN_DEPTH {
                    continue;
                }
                if win_attr::is_reparse_point(&metadata) {
                    result.warnings.push(format!(
                        "Skipped linked folder {} (links are not followed).",
                        path.display()
                    ));
                    continue;
                }
                let resolved_dir = simplify_verbatim(&dunce::canonicalize(&path).unwrap_or(path.clone()));
                let key = path_key(&resolved_dir);
                if seen_dirs.insert(key) {
                    stack.push((path, depth + 1));
                }
            } else if metadata.is_file() {
                if win_attr::is_reparse_point(&metadata) && !win_attr::is_cloud_placeholder(&metadata)
                {
                    result
                        .warnings
                        .push(format!("Skipped linked file {}.", path.display()));
                    continue;
                }
                let relative = path.strip_prefix(folder).unwrap_or(&path);
                let relative_path = join_relative(display_prefix, relative);
                result.files.push(make_scanned(
                    &path,
                    &metadata,
                    relative_path,
                    file_name,
                    false,
                    probe_physical_identity,
                ));
            }
        }
    }

    result.files.sort_by(|a, b| {
        a.relative_path
            .to_lowercase()
            .cmp(&b.relative_path.to_lowercase())
    });
    Ok(result)
}

pub fn scan_file(path: &Path, display_prefix: &str) -> Result<ScannedFile> {
    let metadata = fs::metadata(path)?;
    let display_name = display_name_for(path, "document");
    Ok(make_scanned(
        path,
        &metadata,
        format!("{display_prefix}/{display_name}"),
        display_name,
        true,
        true,
    ))
}

pub fn source_looks_available(resolved: &Path, kind: SourceKind) -> SourceStatus {
    match fs::metadata(resolved) {
        Ok(metadata) => {
            let matches_kind = match kind {
                SourceKind::Folder => metadata.is_dir(),
                SourceKind::File => metadata.is_file(),
            };
            if matches_kind {
                SourceStatus::Available
            } else {
                SourceStatus::Missing
            }
        }
        Err(error) => match error.kind() {
            std::io::ErrorKind::PermissionDenied => SourceStatus::Inaccessible,
            _ => SourceStatus::Missing,
        },
    }
}

pub fn validate_destination_directory(dest: &str) -> Result<PathBuf> {
    let unquoted = strip_surrounding_quotes(dest);
    if unquoted.is_empty() {
        return Err(ClueDocsError::InvalidPath(
            "Choose a destination folder first.".into(),
        ));
    }
    let (expanded, _) = expand_environment(&unquoted).map_err(ClueDocsError::InvalidPath)?;
    validate_absolute_shape(&expanded)?;
    let path = PathBuf::from(expanded);
    let metadata = fs::metadata(&path).map_err(|error| {
        ClueDocsError::InvalidPath(format!(
            "The destination folder can't be opened: {}",
            friendly_io("Destination error", &error)
        ))
    })?;
    if !metadata.is_dir() {
        return Err(ClueDocsError::InvalidPath(
            "The destination must be an existing folder.".into(),
        ));
    }
    Ok(path)
}

pub fn validate_export_path(dest: &str) -> Result<PathBuf> {
    let unquoted = strip_surrounding_quotes(dest);
    if unquoted.is_empty() {
        return Err(ClueDocsError::InvalidPath(
            "Choose where to save the export first.".into(),
        ));
    }
    let (expanded, _) = expand_environment(&unquoted).map_err(ClueDocsError::InvalidPath)?;
    validate_absolute_shape(&expanded)?;
    let path = PathBuf::from(expanded);
    if path.file_name().is_none() {
        return Err(ClueDocsError::InvalidPath(
            "Enter a file name for the export.".into(),
        ));
    }
    if let Some(parent) = path.parent() {
        if !parent.is_dir() {
            return Err(ClueDocsError::InvalidPath(
                "The folder for this export doesn't exist yet. Choose an existing folder and file name."
                    .into(),
            ));
        }
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_quotes() {
        assert_eq!(strip_surrounding_quotes("  \"C:\\A B\\file.txt\" "), "C:\\A B\\file.txt");
        assert_eq!(strip_surrounding_quotes("'C:\\A B'"), "C:\\A B");
    }

    #[test]
    fn expands_known_and_rejects_unknown_environment_variables() {
        std::env::set_var("CLUEDOCS_PATH_TEST", "Research Folder");
        let (value, _) = expand_environment("%CLUEDOCS_PATH_TEST%\\docs").unwrap();
        assert_eq!(value, "Research Folder\\docs");
        assert!(expand_environment("%CLUEDOCS_DEFINITELY_UNSET_12345%\\x").is_err());
        assert_eq!(expand_environment("100% complete").unwrap().0, "100% complete");
    }

    #[test]
    fn rejects_relative_paths() {
        let error = resolve_existing("relative\\folder").unwrap_err().to_string();
        assert!(error.contains("not a full path"));
    }

    #[test]
    fn physical_file_key_matches_hardlink_alias_on_local_volume() {
        let dir = tempfile::tempdir().expect("temp dir");
        let original = dir.path().join("original.txt");
        let alias = dir.path().join("alias.txt");
        fs::write(&original, "same bytes for both names\n").unwrap();
        match fs::hard_link(&original, &alias) {
            Ok(()) => {}
            Err(error) => {
                // Only skip the alias check on a file system that cannot create
                // hard links at all; the rest of the identity checks still run.
                eprintln!("hard links unavailable on this test volume: {error}");
                return;
            }
        }
        let original_key = physical_file_key_for_path(&original).expect("local key");
        let alias_key = physical_file_key_for_path(&alias).expect("local key");
        assert_eq!(original_key, alias_key, "hard links share one physical identity");
        let metadata = fs::metadata(&original).unwrap();
        assert_eq!(physical_file_key(&original, &metadata).as_deref(), Some(original_key.as_str()));
    }

    #[test]
    fn physical_file_key_differs_for_a_copy_at_another_path() {
        let dir = tempfile::tempdir().expect("temp dir");
        let first = dir.path().join("first.txt");
        let second_dir = dir.path().join("nested");
        fs::create_dir_all(&second_dir).unwrap();
        let second = second_dir.join("first.txt");
        fs::write(&first, "identical bytes\n").unwrap();
        fs::write(&second, "identical bytes\n").unwrap();
        let first_key = physical_file_key_for_path(&first).expect("local key");
        let second_key = physical_file_key_for_path(&second).expect("local key");
        assert_ne!(
            first_key, second_key,
            "identical bytes at another path are a different physical file"
        );
    }

    #[test]
    fn physical_file_key_is_none_for_missing_or_unopenable_file() {
        let dir = tempfile::tempdir().expect("temp dir");
        let missing = dir.path().join("never-created.txt");
        assert_eq!(physical_file_key_for_path(&missing), None);
        // A relative path cannot be resolved for the attribute APIs.
        let relative = Path::new("relative\\no-such-file.txt");
        if let Ok(metadata) = fs::metadata(relative) {
            assert_eq!(physical_file_key(relative, &metadata), None);
        }
        // A directory is not a supported document: point at a missing child.
        let missing_child = dir.path().join("missing-dir").join("file.txt");
        assert_eq!(physical_file_key_for_path(&missing_child), None);
    }

    #[test]
    fn physical_file_key_namespaces_do_not_collide_with_path_key() {
        let dir = tempfile::tempdir().expect("temp dir");
        let file = dir.path().join("namespaced.txt");
        fs::write(&file, "namespace check\n").unwrap();
        let key = physical_file_key_for_path(&file).expect("local key");
        let path = simplify_verbatim(&dunce::canonicalize(&file).unwrap());
        assert_ne!(key, path_key(&path));
        assert!(!key.is_empty());
        if cfg!(windows) {
            assert!(key.starts_with("winvol1:volume{"), "unexpected key shape: {key}");
            let (_, tail) = key.rsplit_once('|').expect("key has a file id separator");
            assert_eq!(tail.len(), 32, "128-bit file id is 32 hex digits");
            assert!(tail
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
            assert!(!tail.contains(&path_key(&path)));
        } else if cfg!(unix) {
            assert!(key.starts_with("unix1:"), "unexpected key shape: {key}");
        }
    }

    #[cfg(windows)]
    fn make_junction(link: &Path, target: &Path) -> bool {
        match std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
        {
            Ok(output) => output.status.success() && fs::symlink_metadata(link).is_ok(),
            Err(_) => false,
        }
    }

    #[cfg(windows)]
    #[test]
    fn physical_file_key_rejects_file_symlink_inputs() {
        use std::os::windows::fs::symlink_file;
        let dir = tempfile::tempdir().expect("temp dir");
        let target = dir.path().join("target.txt");
        let link = dir.path().join("link.txt");
        fs::write(&target, "symlink target\n").unwrap();
        if let Err(error) = symlink_file(&target, &link) {
            // Creating file symlinks needs Developer Mode or an elevated token.
            eprintln!("file symlinks unavailable on this machine; skipping: {error}");
            return;
        }
        let target_key = physical_file_key_for_path(&target).expect("local key for the real file");
        // Callers commonly hand over followed metadata; the link path must still be refused.
        let followed = fs::metadata(&link).unwrap();
        assert_eq!(
            physical_file_key(&link, &followed),
            None,
            "a symlink input must not claim the target's identity"
        );
        assert_eq!(physical_file_key_for_path(&link), None);
        assert_eq!(
            physical_file_key_for_path(&target).as_deref(),
            Some(target_key.as_str()),
            "the real target keeps its local physical key"
        );
    }

    #[cfg(windows)]
    #[test]
    fn physical_file_key_rejects_a_directory_junction_input_itself() {
        let real = tempfile::tempdir().expect("real dir");
        let links = tempfile::tempdir().expect("link parent");
        fs::write(real.path().join("inside.txt"), "junction target\n").unwrap();
        let junction = links.path().join("junction");
        if !make_junction(&junction, real.path()) {
            eprintln!("directory junctions unavailable; skipping");
            return;
        }
        // Even metadata obtained by following the link describes the target;
        // the path itself is still a reparse point and must be refused.
        let followed = fs::metadata(&junction).unwrap();
        assert_eq!(
            physical_file_key(&junction, &followed),
            None,
            "a junction path itself must not borrow its target's identity"
        );
        assert_eq!(physical_file_key_for_path(&junction), None);
        assert!(physical_file_key_for_path(&real.path().join("inside.txt")).is_some());
    }

    #[cfg(windows)]
    #[test]
    fn physical_file_key_accepts_same_volume_directory_junction_for_its_target() {
        let real = tempfile::tempdir().expect("real dir");
        let links = tempfile::tempdir().expect("link parent");
        fs::write(real.path().join("inside.txt"), "junction target\n").unwrap();
        let junction = links.path().join("junction");
        if !make_junction(&junction, real.path()) {
            eprintln!("directory junctions unavailable; skipping");
            return;
        }
        let via_target =
            physical_file_key_for_path(&real.path().join("inside.txt")).expect("local key");
        let via_junction = physical_file_key_for_path(&junction.join("inside.txt"));
        // The leaf is an ordinary file and the resolved target is on the same
        // local volume as the requested path, so the identity is verified.
        assert_eq!(
            via_junction.as_deref(),
            Some(via_target.as_str()),
            "a same-volume junction reaches the same file on the same volume"
        );
    }

    #[cfg(windows)]
    #[test]
    fn physical_file_key_rejects_junction_to_another_volume_or_remote_target() {
        let links = tempfile::tempdir().expect("link parent");
        let links_guid =
            win_identity::local_volume_guid_for_path(&links.path().to_string_lossy());
        let mut tested_cross_volume = false;

        // Cross-local-volume junction: only possible on a machine that has a
        // second local volume. The opened handle lands on a different volume
        // GUID than the requested path, so the identity must be refused.
        for letter in b'D'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            if !Path::new(&root).is_dir() {
                continue;
            }
            // A drive letter is not proof of a distinct volume: hosted runners
            // and mapped drives can present the same volume GUID under another
            // letter. Only assert the cross-volume rejection when the target
            // volume is actually different.
            let target_guid = win_identity::local_volume_guid_for_path(&root);
            if links_guid.is_none() || target_guid.is_none() || links_guid == target_guid {
                continue;
            }
            let other_dir = match tempfile::Builder::new()
                .prefix("cluedocs-cross-volume")
                .tempdir_in(&root)
            {
                Ok(dir) => dir,
                Err(_) => continue,
            };
            fs::write(other_dir.path().join("inside.txt"), "other volume\n").unwrap();
            let junction = links.path().join("cross-volume");
            if !make_junction(&junction, other_dir.path()) {
                continue;
            }
            let via_junction = physical_file_key_for_path(&junction.join("inside.txt"));
            let target_key =
                physical_file_key_for_path(&other_dir.path().join("inside.txt"));
            // The input path's volume API may already resolve through the
            // junction to the target volume. In that case the key is valid
            // only if it is exactly the target file's key; otherwise it must
            // be refused. It may never pair this path's volume with a foreign
            // file ID.
            assert!(
                via_junction.is_none() || (target_key.is_some() && via_junction == target_key),
                "a junction must either be refused or identify its actual target file"
            );
            // Remove the link before the target directory is dropped.
            let _ = fs::remove_dir(&junction);
            tested_cross_volume = true;
            break;
        }
        if !tested_cross_volume {
            eprintln!("no second local volume available; cross-volume junction case skipped");
        }

        // Remote (UNC) target through a junction: typically refused by mklink
        // itself; when the OS allows creating one, the opened target must be
        // refused because its final path is a network path.
        let local = tempfile::tempdir().expect("local target");
        fs::write(local.path().join("inside.txt"), "local target\n").unwrap();
        let local_text = local.path().to_string_lossy().replace('/', "\\");
        let without_prefix = local_text.strip_prefix(r"\\?\").unwrap_or(&local_text);
        // Skip "C:" so the admin-share form names the same folder on C$.
        if let Some(rest) = without_prefix.get(2..) {
            let unc_target = format!(r"\\localhost\C$\{rest}");
            let remote_junction = links.path().join("remote-target");
            if make_junction(&remote_junction, Path::new(&unc_target)) {
                assert_eq!(
                    physical_file_key_for_path(&remote_junction.join("inside.txt")),
                    None,
                    "a junction to a UNC/remote target must never receive a local physical key"
                );
                let _ = fs::remove_dir(&remote_junction);
            } else {
                eprintln!("junction to a UNC target refused by the OS; remote-target case skipped");
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn physical_file_key_rejects_network_shaped_inputs_before_any_open() {
        let dir = tempfile::tempdir().expect("temp dir");
        let local = dir.path().join("local.txt");
        fs::write(&local, "local\n").unwrap();
        let metadata = fs::metadata(&local).unwrap();
        for raw in [
            r"\\server\share\doc.txt",
            r"\\?\UNC\server\share\doc.txt",
            r"\\.\C:\doc.txt",
        ] {
            assert_eq!(
                physical_file_key(Path::new(raw), &metadata),
                None,
                "network/device-shaped input {raw} must never yield a local physical key"
            );
        }
        // The control: the same metadata with the real local path still works.
        assert!(physical_file_key(&local, &metadata).is_some());
    }
}
