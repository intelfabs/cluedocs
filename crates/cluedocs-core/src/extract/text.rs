use std::fs;
use std::path::Path;

use super::FormatExtractor;
use crate::model::{
    ExtractedBlock, ExtractionFailure, ExtractionOutput, FailureKind, Format, Locator,
};

pub const MAX_TEXT_BYTES: u64 = 64 * 1024 * 1024;

pub struct TextExtractor {
    format: Format,
}

impl TextExtractor {
    pub fn new(format: Format) -> Self {
        Self { format }
    }
}

pub fn decode_text(bytes: &[u8]) -> (String, &'static str) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (
            String::from_utf8_lossy(&bytes[3..]).into_owned(),
            "UTF-8 (BOM)",
        );
    }
    if bytes.starts_with(&[0xFF, 0xFE, 0x00, 0x00]) {
        return (decode_utf32(&bytes[4..], true), "UTF-32 LE");
    }
    if bytes.starts_with(&[0x00, 0x00, 0xFE, 0xFF]) {
        return (decode_utf32(&bytes[4..], false), "UTF-32 BE");
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return (decode_utf16(&bytes[2..], true), "UTF-16 LE");
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return (decode_utf16(&bytes[2..], false), "UTF-16 BE");
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return (text.to_string(), "UTF-8");
    }
    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(bytes, true);
    let encoding = detector.guess(None, true);
    let (decoded, _, _) = encoding.decode(bytes);
    (decoded.into_owned(), encoding.name())
}

fn decode_utf16(bytes: &[u8], little_endian: bool) -> String {
    let mut units = Vec::with_capacity(bytes.len() / 2);
    let mut chunks = bytes.chunks_exact(2);
    for chunk in &mut chunks {
        units.push(if little_endian {
            u16::from_le_bytes([chunk[0], chunk[1]])
        } else {
            u16::from_be_bytes([chunk[0], chunk[1]])
        });
    }
    let mut text = String::from_utf16_lossy(&units);
    if !chunks.remainder().is_empty() {
        text.push('\u{FFFD}');
    }
    text
}

fn decode_utf32(bytes: &[u8], little_endian: bool) -> String {
    let mut out = String::new();
    for chunk in bytes.chunks_exact(4) {
        let value = if little_endian {
            u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]])
        } else {
            u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]])
        };
        out.push(char::from_u32(value).unwrap_or('\u{FFFD}'));
    }
    if !bytes.chunks_exact(4).remainder().is_empty() {
        out.push('\u{FFFD}');
    }
    out
}

fn markdown_heading(line: &str) -> Option<String> {
    let trimmed = line.trim_start();
    let hashes = trimmed.chars().take_while(|c| *c == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    if title.is_empty() {
        None
    } else {
        Some(title.to_string())
    }
}

impl FormatExtractor for TextExtractor {
    fn extract(&self, path: &Path) -> Result<ExtractionOutput, ExtractionFailure> {
        let metadata = fs::metadata(path).map_err(|error| {
            ExtractionFailure::new(
                FailureKind::Unavailable,
                format!("The document couldn't be opened: {error}"),
            )
        })?;
        if metadata.len() > MAX_TEXT_BYTES {
            return Err(ExtractionFailure::new(
                FailureKind::Excluded,
                format!(
                    "This text file is larger than the {} MB per-file safety limit.",
                    MAX_TEXT_BYTES / (1024 * 1024)
                ),
            ));
        }
        let bytes = fs::read(path).map_err(|error| {
            ExtractionFailure::new(
                FailureKind::Unavailable,
                format!("The document couldn't be read: {error}"),
            )
        })?;
        // No BOM + NUL bytes is almost certainly a binary file with a text extension.
        let has_text_bom = bytes.starts_with(&[0xEF, 0xBB, 0xBF])
            || bytes.starts_with(&[0xFF, 0xFE])
            || bytes.starts_with(&[0xFE, 0xFF])
            || bytes.starts_with(&[0x00, 0x00, 0xFE, 0xFF]);
        if !has_text_bom && bytes.iter().filter(|b| **b == 0).count() > bytes.len() / 100 {
            return Err(ExtractionFailure::new(
                FailureKind::Corrupt,
                "This file contains binary data and doesn't look like plain text.",
            ));
        }

        let (text, _encoding) = decode_text(&bytes);
        if text.trim().is_empty() {
            return Ok(ExtractionOutput {
                blocks: Vec::new(),
                page_count: None,
            });
        }

        let mut blocks = Vec::new();
        let mut current_heading: Option<String> = None;
        let mut paragraph_lines: Vec<&str> = Vec::new();
        let mut paragraph_start = 1u32;
        let mut line_number = 1u32;

        let flush = |lines: &mut Vec<&str>,
                     start: u32,
                     end: u32,
                     blocks: &mut Vec<ExtractedBlock>,
                     current_heading: &mut Option<String>| {
            if lines.is_empty() {
                return;
            }
            let raw = lines.join("\n");
            let is_heading = if self.format == Format::Markdown {
                lines.first().and_then(|line| markdown_heading(line))
            } else {
                None
            };
            let heading = if let Some(title) = is_heading {
                *current_heading = Some(title.clone());
                Some(title)
            } else {
                current_heading.clone()
            };
            blocks.push(ExtractedBlock {
                locator: Locator::TextLines {
                    start_line: start,
                    end_line: end,
                },
                heading,
                raw_text: raw,
            });
            lines.clear();
        };

        for segment in text.split('\n') {
            let line = segment.strip_suffix('\r').unwrap_or(segment);
            if self.format == Format::Markdown {
                if let Some(title) = markdown_heading(line) {
                    if !paragraph_lines.is_empty() {
                        flush(
                            &mut paragraph_lines,
                            paragraph_start,
                            line_number.saturating_sub(1),
                            &mut blocks,
                            &mut current_heading,
                        );
                    }
                    current_heading = Some(title.clone());
                    blocks.push(ExtractedBlock {
                        locator: Locator::TextLines {
                            start_line: line_number,
                            end_line: line_number,
                        },
                        heading: Some(title),
                        raw_text: line.to_string(),
                    });
                    line_number = line_number.saturating_add(1);
                    continue;
                }
            }
            if line.trim().is_empty() {
                if !paragraph_lines.is_empty() {
                    flush(
                        &mut paragraph_lines,
                        paragraph_start,
                        line_number.saturating_sub(1),
                        &mut blocks,
                        &mut current_heading,
                    );
                }
            } else {
                if paragraph_lines.is_empty() {
                    paragraph_start = line_number;
                }
                paragraph_lines.push(line);
            }
            line_number = line_number.saturating_add(1);
        }
        if !paragraph_lines.is_empty() {
            flush(
                &mut paragraph_lines,
                paragraph_start,
                line_number.saturating_sub(1),
                &mut blocks,
                &mut current_heading,
            );
        }

        Ok(ExtractionOutput {
            blocks,
            page_count: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf8_bom_and_utf16le() {
        let (a, _) = decode_text(&[0xEF, 0xBB, 0xBF, b'H', b'i']);
        assert_eq!(a, "Hi");
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "Hi café".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let (b, _) = decode_text(&bytes);
        assert_eq!(b, "Hi café");
    }

    #[test]
    fn recognizes_atx_headings() {
        assert_eq!(markdown_heading("## Evidence log").as_deref(), Some("Evidence log"));
        assert_eq!(markdown_heading("####### too deep"), None);
        assert_eq!(markdown_heading("#hashtag"), None);
    }
}
