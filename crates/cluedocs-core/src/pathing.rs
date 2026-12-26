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
/// requested). It never follows reparse-point directories and never opens
/// candidate files, so previews stay cheap and cloud placeholders stay cold.
pub fn scan_folder(
    folder: &Path,
    display_prefix: &str,
    include_subfolders: bool,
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
}
