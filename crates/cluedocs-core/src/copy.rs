use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::error::{ClueDocsError, Result};
use crate::model::{CopiedFile, CopyIssue, CopyReport, DocumentSummary};
use crate::pathing::{modified_ns, simplify_verbatim};

fn candidate_name(original: &str, index: u32) -> String {
    if index == 0 {
        return original.to_string();
    }
    let path = Path::new(original);
    let stem = path
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| original.to_string());
    match path.extension().and_then(|value| value.to_str()) {
        Some(extension) if !extension.is_empty() => format!("{stem} ({index}).{extension}"),
        _ => format!("{original} ({index})"),
    }
}

fn sha256_file(path: &Path) -> std::io::Result<(u64, String)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut total = 0u64;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        total += read as u64;
    }
    Ok((total, format!("{:x}", hasher.finalize())))
}

struct CreatedFile {
    path: PathBuf,
    file: File,
}

/// Creates a brand-new destination file without ever replacing an existing
/// one. Collisions receive a numbered suffix such as "name (1).ext".
fn create_unique(dest_dir: &Path, original_name: &str) -> std::io::Result<CreatedFile> {
    for index in 0..10_000u32 {
        let candidate = dest_dir.join(candidate_name(original_name, index));
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(file) => {
                return Ok(CreatedFile {
                    path: candidate,
                    file,
                })
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "Could not find an unused file name after 10,000 attempts.",
    ))
}

fn copy_one(
    document: &DocumentSummary,
    dest_dir: &Path,
) -> std::result::Result<CopiedFile, (bool, String)> {
    let source_path = Path::new(&document.path);
    let before = match fs::metadata(source_path) {
        Ok(metadata) if metadata.is_file() => metadata,
        Ok(_) => return Err((true, "The original is no longer a regular file.".into())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err((true, "The original file is missing or was moved.".into()))
        }
        Err(error) => return Err((false, format!("Couldn't read the original: {error}"))),
    };
    let before_len = before.len();
    let before_modified = modified_ns(&before);
    let mut source = match File::open(source_path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err((true, "The original file is missing or was moved.".into()))
        }
        Err(error) => return Err((false, format!("Couldn't open the original: {error}"))),
    };
    let created = match create_unique(dest_dir, &document.display_name) {
        Ok(created) => created,
        Err(error) => {
            return Err((
                false,
                format!("Couldn't create a destination file without overwriting: {error}"),
            ))
        }
    };
    let CreatedFile {
        path: dest_path,
        mut file,
    } = created;

    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut copied_bytes = 0u64;
    let copy_result = (|| -> std::io::Result<()> {
        loop {
            let read = source.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
            file.write_all(&buffer[..read])?;
            copied_bytes += read as u64;
        }
        file.flush()?;
        file.sync_all()?;
        Ok(())
    })();
    drop(file);
    if let Err(error) = copy_result {
        let _ = fs::remove_file(&dest_path);
        return Err((false, format!("Copy failed: {error}")));
    }

    let after = match fs::metadata(source_path) {
        Ok(metadata) => metadata,
        Err(_) => {
            let _ = fs::remove_file(&dest_path);
            return Err((
                false,
                "The original changed or disappeared during copy; the partial copy was removed."
                    .into(),
            ));
        }
    };
    if after.len() != before_len || modified_ns(&after) != before_modified {
        let _ = fs::remove_file(&dest_path);
        return Err((
            false,
            "The original changed during copy; the partial copy was removed.".into(),
        ));
    }

    let expected_hash = format!("{:x}", hasher.finalize());
    let verification = sha256_file(&dest_path);
    match verification {
        Ok((dest_bytes, dest_hash))
            if dest_bytes == copied_bytes && dest_hash == expected_hash =>
        {
            Ok(CopiedFile {
                document_id: document.id.clone(),
                source_name: document.display_name.clone(),
                dest_path: simplify_verbatim(&dest_path),
                bytes: copied_bytes,
                sha256: expected_hash,
                verified: true,
                owner_library_ids: None,
            })
        }
        Ok(_) => {
            let _ = fs::remove_file(&dest_path);
            Err((
                false,
                "The copied file didn't match the original bytes, so it was removed.".into(),
            ))
        }
        Err(error) => {
            let _ = fs::remove_file(&dest_path);
            Err((
                false,
                format!("The copy couldn't be verified and was removed: {error}"),
            ))
        }
    }
}

pub fn copy_documents(documents: &[DocumentSummary], dest_dir: &Path) -> Result<CopyReport> {
    if !dest_dir.is_dir() {
        return Err(ClueDocsError::InvalidPath(
            "Choose an existing destination folder.".into(),
        ));
    }
    let mut report = CopyReport {
        dest_dir: simplify_verbatim(dest_dir),
        copied: Vec::new(),
        skipped: Vec::new(),
        errors: Vec::new(),
        total_bytes: 0,
    };
    for document in documents {
        match copy_one(document, dest_dir) {
            Ok(copied) => {
                report.total_bytes = report.total_bytes.saturating_add(copied.bytes);
                report.copied.push(copied);
            }
            Err((true, reason)) => report.skipped.push(CopyIssue {
                document_id: Some(document.id.clone()),
                name: document.relative_path.clone(),
                reason,
                owner_library_ids: None,
            }),
            Err((false, reason)) => report.errors.push(CopyIssue {
                document_id: Some(document.id.clone()),
                name: document.relative_path.clone(),
                reason,
                owner_library_ids: None,
            }),
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collision_names_preserve_extension() {
        assert_eq!(candidate_name("report.pdf", 0), "report.pdf");
        assert_eq!(candidate_name("report.pdf", 1), "report (1).pdf");
        assert_eq!(candidate_name("notes", 2), "notes (2)");
    }

    #[test]
    fn copy_never_overwrites_and_verifies_hash() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.txt");
        let dest = dir.path().join("dest");
        fs::write(&source, b"alpha beta gamma").unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(dest.join("source.txt"), b"do not overwrite").unwrap();
        let doc = DocumentSummary {
            id: "d1".into(),
            library_id: "l1".into(),
            source_id: "s1".into(),
            path: source.to_string_lossy().to_string(),
            relative_path: "source.txt".into(),
            display_name: "source.txt".into(),
            format: Some(crate::model::Format::Txt),
            extension: "txt".into(),
            size_bytes: 16,
            modified_ns: 0,
            modified_iso: None,
            status: crate::model::DocumentStatus::Indexed,
            status_detail: None,
            page_count: None,
            block_count: 1,
            text_chars: 16,
            extracted_at: None,
            indexed_at: None,
        };
        let report = copy_documents(&[doc.clone()], &dest).unwrap();
        assert_eq!(report.copied.len(), 1);
        assert!(report.copied[0].verified);
        assert!(report.copied[0].dest_path.ends_with("source (1).txt"));
        assert_eq!(fs::read(dest.join("source.txt")).unwrap(), b"do not overwrite");
        assert_eq!(fs::read(dest.join("source (1).txt")).unwrap(), b"alpha beta gamma");
        let second = copy_documents(&[doc], &dest).unwrap();
        assert!(second.copied[0].dest_path.ends_with("source (2).txt"));
    }
}
