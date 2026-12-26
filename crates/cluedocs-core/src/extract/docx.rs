use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use quick_xml::events::{BytesStart, Event};
use quick_xml::name::QName;
use quick_xml::Reader;
use zip::ZipArchive;

use super::FormatExtractor;
use crate::model::{
    ExtractedBlock, ExtractionFailure, ExtractionOutput, FailureKind, Locator,
};
use crate::normalize::collapse_ws;

const MAX_DOCX_COMPRESSED_BYTES: u64 = 128 * 1024 * 1024;
const MAX_DOCX_ENTRIES: usize = 4_096;
const MAX_DOCX_TOTAL_UNCOMPRESSED: u64 = 256 * 1024 * 1024;
const MAX_XML_ENTRY_BYTES: u64 = 64 * 1024 * 1024;
const MAX_STYLES_BYTES: u64 = 8 * 1024 * 1024;
const MAX_BLOCKS: usize = 500_000;
const MAX_TOTAL_TEXT_BYTES: usize = 64 * 1024 * 1024;

pub struct DocxExtractor;

fn is_w(name: QName<'_>, local: &[u8]) -> bool {
    name.local_name().as_ref() == local
        && name
            .prefix()
            .map(|prefix| prefix.as_ref() == b"w")
            .unwrap_or(false)
}

fn is_skip_tag(name: QName<'_>) -> bool {
    let local = name.local_name();
    matches!(
        local.as_ref(),
        b"drawing"
            | b"pict"
            | b"object"
            | b"del"
            | b"moveFrom"
            | b"instrText"
            | b"delText"
            | b"AlternateContent"
    )
}

fn attr_value(element: &BytesStart<'_>, wanted_local: &[u8]) -> Option<String> {
    for attr in element.attributes().with_checks(false).flatten() {
        if attr.key.local_name().as_ref() == wanted_local {
            if let Ok(value) = attr.unescape_value() {
                return Some(value.into_owned());
            }
        }
    }
    None
}

fn corrupt(detail: impl Into<String>) -> ExtractionFailure {
    ExtractionFailure::new(FailureKind::Corrupt, detail)
}

fn excluded(detail: impl Into<String>) -> ExtractionFailure {
    ExtractionFailure::new(FailureKind::Excluded, detail)
}

fn read_limited<R: Read>(reader: R, limit: u64) -> std::io::Result<(Vec<u8>, bool)> {
    let mut bytes = Vec::new();
    let mut limited = reader.take(limit + 1);
    limited.read_to_end(&mut bytes)?;
    let too_large = bytes.len() as u64 > limit;
    if too_large {
        bytes.truncate(limit as usize);
    }
    Ok((bytes, too_large))
}

fn map_zip_read_error(error: impl std::fmt::Display) -> ExtractionFailure {
    let lower = error.to_string().to_lowercase();
    if lower.contains("password") || lower.contains("encrypt") {
        ExtractionFailure::new(
            FailureKind::Encrypted,
            "This DOCX contains encrypted content that ClueDocs can't read.",
        )
    } else {
        corrupt("This DOCX archive is damaged or contains an unreadable part.")
    }
}

fn parse_styles(xml: &str) -> HashMap<String, String> {
    let mut styles = HashMap::new();
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut current: Option<String> = None;
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(element)) | Ok(Event::Empty(element)) => {
                if is_w(element.name(), b"style") {
                    current = attr_value(&element, b"styleId");
                } else if is_w(element.name(), b"name") {
                    if let (Some(style_id), Some(name)) =
                        (current.clone(), attr_value(&element, b"val"))
                    {
                        styles.insert(style_id, name);
                    }
                }
            }
            Ok(Event::End(element)) => {
                if is_w(element.name(), b"style") {
                    current = None;
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    styles
}

fn is_heading_style(style_id: Option<&str>, styles: &HashMap<String, String>) -> bool {
    let Some(style_id) = style_id else {
        return false;
    };
    let id = style_id.to_ascii_lowercase();
    if id.starts_with("heading") || id.starts_with("title") || id.contains("标题") {
        return true;
    }
    if let Some(name) = styles.get(style_id) {
        let lower = name.to_ascii_lowercase();
        return lower.starts_with("heading")
            || lower == "title"
            || lower.starts_with("title ")
            || lower.contains("标题");
    }
    false
}

struct TableState {
    table: u32,
    row: u32,
    cell: u32,
    nested_depth: u32,
    cell_open: bool,
    cell_paragraph_active: bool,
    cell_text: String,
}

struct DocxParser<'a> {
    styles: &'a HashMap<String, String>,
    blocks: Vec<ExtractedBlock>,
    last_heading: Option<String>,
    paragraph_counter: u32,
    table_counter: u32,
    total_text_bytes: usize,
    limit_error: Option<ExtractionFailure>,
    in_body: bool,
    document_found: bool,
    skip_depth: u32,
    body_paragraph_active: bool,
    paragraph_text: String,
    paragraph_style: Option<String>,
    in_paragraph_properties: u32,
    in_run: u32,
    in_text: u32,
    table: Option<TableState>,
}

impl<'a> DocxParser<'a> {
    fn new(styles: &'a HashMap<String, String>) -> Self {
        Self {
            styles,
            blocks: Vec::new(),
            last_heading: None,
            paragraph_counter: 0,
            table_counter: 0,
            total_text_bytes: 0,
            limit_error: None,
            in_body: false,
            document_found: false,
            skip_depth: 0,
            body_paragraph_active: false,
            paragraph_text: String::new(),
            paragraph_style: None,
            in_paragraph_properties: 0,
            in_run: 0,
            in_text: 0,
            table: None,
        }
    }

    fn capture_active(&self) -> bool {
        self.body_paragraph_active
            || self
                .table
                .as_ref()
                .map(|table| table.cell_open && table.cell_paragraph_active)
                .unwrap_or(false)
    }

    fn append_text(&mut self, value: &str) {
        if !self.capture_active() {
            return;
        }
        self.total_text_bytes = self.total_text_bytes.saturating_add(value.len());
        if self.total_text_bytes > MAX_TOTAL_TEXT_BYTES {
            self.limit_error = Some(excluded(
                "This DOCX contains more text than the per-document safety limit.",
            ));
            return;
        }
        if let Some(table) = self.table.as_mut() {
            if table.cell_open && table.cell_paragraph_active {
                table.cell_text.push_str(value);
                return;
            }
        }
        if self.body_paragraph_active {
            self.paragraph_text.push_str(value);
        }
    }

    fn finish_paragraph(&mut self) {
        if !self.body_paragraph_active {
            return;
        }
        self.paragraph_counter = self.paragraph_counter.saturating_add(1);
        self.body_paragraph_active = false;
        self.in_run = 0;
        self.in_text = 0;
        self.in_paragraph_properties = 0;
        let raw = std::mem::take(&mut self.paragraph_text);
        let style = self.paragraph_style.take();
        if raw.trim().is_empty() {
            return;
        }
        let heading_style = is_heading_style(style.as_deref(), self.styles);
        let collapsed = collapse_ws(&raw);
        let heading = if heading_style && !collapsed.is_empty() {
            self.last_heading = Some(collapsed.clone());
            Some(collapsed)
        } else {
            self.last_heading.clone()
        };
        self.blocks.push(ExtractedBlock {
            locator: Locator::DocxParagraph {
                paragraph: self.paragraph_counter,
            },
            heading,
            raw_text: raw,
        });
    }

    fn finish_cell(&mut self) {
        let Some(table) = self.table.as_mut() else {
            return;
        };
        if !table.cell_open {
            return;
        }
        let raw = table.cell_text.trim_end_matches('\n').to_string();
        table.cell_text.clear();
        table.cell_paragraph_active = false;
        table.cell_open = false;
        if raw.trim().is_empty() {
            return;
        }
        self.blocks.push(ExtractedBlock {
            locator: Locator::DocxTableCell {
                table: table.table,
                row: table.row,
                cell: table.cell,
            },
            heading: self.last_heading.clone(),
            raw_text: raw,
        });
    }

    fn handle_start(&mut self, element: &BytesStart<'_>) {
        let name = element.name();
        if self.limit_error.is_some() {
            return;
        }
        if self.skip_depth > 0 {
            self.skip_depth += 1;
            return;
        }
        if is_skip_tag(name) {
            self.skip_depth = 1;
            return;
        }
        if !self.in_body {
            if is_w(name, b"body") {
                self.in_body = true;
                self.document_found = true;
            }
            return;
        }
        if !is_w(name, b"unused") {
            match name.local_name().as_ref() {
                b"tbl" if is_w(name, b"tbl") => {
                    if let Some(table) = self.table.as_mut() {
                        table.nested_depth += 1;
                    } else {
                        self.table_counter = self.table_counter.saturating_add(1);
                        self.table = Some(TableState {
                            table: self.table_counter,
                            row: 0,
                            cell: 0,
                            nested_depth: 0,
                            cell_open: false,
                            cell_paragraph_active: false,
                            cell_text: String::new(),
                        });
                    }
                    return;
                }
                b"tr" if is_w(name, b"tr") => {
                    if let Some(table) = self.table.as_mut() {
                        if table.nested_depth == 0 {
                            table.row += 1;
                            table.cell = 0;
                        }
                    }
                    return;
                }
                b"tc" if is_w(name, b"tc") => {
                    if let Some(table) = self.table.as_mut() {
                        if table.nested_depth == 0 {
                            table.cell += 1;
                            table.cell_open = true;
                            table.cell_paragraph_active = false;
                            table.cell_text.clear();
                        }
                    }
                    return;
                }
                b"p" if is_w(name, b"p") => {
                    match self.table.as_mut() {
                        Some(table) => {
                            if table.cell_open {
                                table.cell_paragraph_active = true;
                            }
                            self.in_paragraph_properties = 0;
                        }
                        None => {
                            if !self.body_paragraph_active {
                                self.body_paragraph_active = true;
                                self.paragraph_text.clear();
                                self.paragraph_style = None;
                                self.in_paragraph_properties = 0;
                                self.in_run = 0;
                                self.in_text = 0;
                            }
                        }
                    }
                    return;
                }
                b"pPr" if is_w(name, b"pPr") => {
                    if self.capture_active() {
                        self.in_paragraph_properties += 1;
                    }
                    return;
                }
                b"pStyle" if is_w(name, b"pStyle") => {
                    if self.body_paragraph_active && self.in_paragraph_properties > 0 {
                        self.paragraph_style = attr_value(element, b"val");
                    }
                    return;
                }
                b"r" if is_w(name, b"r") => {
                    if self.capture_active() {
                        self.in_run += 1;
                    }
                    return;
                }
                b"t" if is_w(name, b"t") => {
                    if self.capture_active() && self.in_run > 0 {
                        self.in_text += 1;
                    }
                    return;
                }
                b"tab" if is_w(name, b"tab") => {
                    if self.in_run > 0 && self.in_paragraph_properties == 0 {
                        self.append_text("\t");
                    }
                    return;
                }
                b"ptab" if is_w(name, b"ptab") => {
                    if self.in_run > 0 && self.in_paragraph_properties == 0 {
                        self.append_text("\t");
                    }
                    return;
                }
                b"br" if is_w(name, b"br") => {
                    if self.in_run > 0 && self.in_paragraph_properties == 0 {
                        self.append_text("\n");
                    }
                    return;
                }
                b"cr" if is_w(name, b"cr") => {
                    if self.in_run > 0 && self.in_paragraph_properties == 0 {
                        self.append_text("\n");
                    }
                    return;
                }
                b"noBreakHyphen" if is_w(name, b"noBreakHyphen") => {
                    if self.in_run > 0 && self.in_paragraph_properties == 0 {
                        self.append_text("\u{2011}");
                    }
                    return;
                }
                _ => {}
            }
        }
    }

    fn handle_empty(&mut self, element: &BytesStart<'_>) {
        let name = element.name();
        if self.limit_error.is_some()
            || self.skip_depth > 0
            || !self.in_body
            || is_skip_tag(name)
        {
            return;
        }
        match name.local_name().as_ref() {
            b"pStyle" if is_w(name, b"pStyle") => {
                if self.body_paragraph_active && self.in_paragraph_properties > 0 {
                    self.paragraph_style = attr_value(element, b"val");
                }
            }
            b"tab" if is_w(name, b"tab") => {
                if self.in_run > 0 && self.in_paragraph_properties == 0 {
                    self.append_text("\t");
                }
            }
            b"ptab" if is_w(name, b"ptab") => {
                if self.in_run > 0 && self.in_paragraph_properties == 0 {
                    self.append_text("\t");
                }
            }
            b"br" if is_w(name, b"br") => {
                if self.in_run > 0 && self.in_paragraph_properties == 0 {
                    self.append_text("\n");
                }
            }
            b"cr" if is_w(name, b"cr") => {
                if self.in_run > 0 && self.in_paragraph_properties == 0 {
                    self.append_text("\n");
                }
            }
            b"noBreakHyphen" if is_w(name, b"noBreakHyphen") => {
                if self.in_run > 0 && self.in_paragraph_properties == 0 {
                    self.append_text("\u{2011}");
                }
            }
            _ => {}
        }
    }

    fn handle_end(&mut self, name: QName<'_>) {
        if self.limit_error.is_some() {
            return;
        }
        if self.skip_depth > 0 {
            self.skip_depth -= 1;
            return;
        }
        if !self.in_body {
            return;
        }
        if is_w(name, b"body") {
            self.in_body = false;
            return;
        }
        match name.local_name().as_ref() {
            b"t" if is_w(name, b"t") => {
                self.in_text = self.in_text.saturating_sub(1);
            }
            b"r" if is_w(name, b"r") => {
                self.in_run = self.in_run.saturating_sub(1);
            }
            b"pPr" if is_w(name, b"pPr") => {
                self.in_paragraph_properties = self.in_paragraph_properties.saturating_sub(1);
            }
            b"p" if is_w(name, b"p") => {
                if self.table.is_some() {
                    if let Some(table) = self.table.as_mut() {
                        if table.cell_paragraph_active {
                            if !table.cell_text.is_empty() {
                                table.cell_text.push('\n');
                            }
                            table.cell_paragraph_active = false;
                        }
                    }
                    self.in_paragraph_properties = 0;
                    self.in_run = 0;
                    self.in_text = 0;
                } else {
                    self.finish_paragraph();
                }
            }
            b"tc" if is_w(name, b"tc") => {
                let finish = self
                    .table
                    .as_ref()
                    .map(|table| table.nested_depth == 0)
                    .unwrap_or(false);
                if finish {
                    self.finish_cell();
                }
            }
            b"tbl" if is_w(name, b"tbl") => {
                let remove = if let Some(table) = self.table.as_mut() {
                    if table.nested_depth > 0 {
                        table.nested_depth -= 1;
                        false
                    } else {
                        true
                    }
                } else {
                    false
                };
                if remove {
                    self.finish_cell();
                    self.table = None;
                }
            }
            _ => {}
        }
    }

    fn handle_text(&mut self, value: &str) {
        if self.limit_error.is_none()
            && self.skip_depth == 0
            && self.in_body
            && self.in_run > 0
            && self.in_text > 0
        {
            self.append_text(value);
        }
    }
}

fn parse_document_xml(
    xml: &str,
    styles: &HashMap<String, String>,
) -> Result<Vec<ExtractedBlock>, ExtractionFailure> {
    let mut parser = DocxParser::new(styles);
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(element)) => parser.handle_start(&element),
            Ok(Event::Empty(element)) => parser.handle_empty(&element),
            Ok(Event::End(element)) => parser.handle_end(element.name()),
            Ok(Event::Text(text)) => {
                if parser.in_text > 0 && parser.in_run > 0 {
                    let value = text
                        .unescape()
                        .map_err(|_| corrupt("This DOCX contains malformed XML text."))?;
                    parser.handle_text(&value);
                }
            }
            Ok(Event::CData(data)) => {
                let value = String::from_utf8_lossy(data.as_ref()).into_owned();
                parser.handle_text(&value);
            }
            Ok(Event::Eof) => break,
            Err(error) => {
                return Err(corrupt(format!(
                    "This DOCX's main document XML is malformed ({error})."
                )));
            }
            _ => {}
        }
        buf.clear();
        if let Some(limit_error) = parser.limit_error.take() {
            return Err(limit_error);
        }
        if parser.blocks.len() > MAX_BLOCKS {
            return Err(excluded(
                "This DOCX contains more paragraphs or table cells than the safety limit.",
            ));
        }
    }
    if !parser.document_found {
        return Err(corrupt(
            "This DOCX has no readable main document body (word/document.xml).",
        ));
    }
    Ok(parser.blocks)
}

fn read_docx(path: &Path) -> Result<ExtractionOutput, ExtractionFailure> {
    let metadata = fs::metadata(path).map_err(|error| {
        ExtractionFailure::new(
            FailureKind::Unavailable,
            format!("The DOCX couldn't be opened: {error}"),
        )
    })?;
    if metadata.len() > MAX_DOCX_COMPRESSED_BYTES {
        return Err(excluded(format!(
            "This DOCX is larger than the {} MB per-file safety limit.",
            MAX_DOCX_COMPRESSED_BYTES / (1024 * 1024)
        )));
    }
    let mut file = File::open(path).map_err(|error| {
        ExtractionFailure::new(
            FailureKind::Unavailable,
            format!("The DOCX couldn't be opened: {error}"),
        )
    })?;
    let mut magic = [0u8; 8];
    let magic_len = file.read(&mut magic).unwrap_or(0);
    let cfb_magic = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
    if magic_len == 8 && magic == cfb_magic {
        return Err(ExtractionFailure::new(
            FailureKind::Encrypted,
            "This DOCX is password-protected or uses an encrypted Office container. ClueDocs can't open password-protected files.",
        ));
    }
    drop(file);

    let file = File::open(path).map_err(map_zip_read_error)?;
    let mut archive = ZipArchive::new(file).map_err(|error| {
        if error.to_string().to_lowercase().contains("password") {
            ExtractionFailure::new(
                FailureKind::Encrypted,
                "This DOCX is password-protected. ClueDocs can't open password-protected files.",
            )
        } else {
            corrupt("This file isn't a valid DOCX archive, or the archive is damaged.")
        }
    })?;
    if archive.len() > MAX_DOCX_ENTRIES {
        return Err(excluded(format!(
            "This DOCX contains more than {MAX_DOCX_ENTRIES} archive entries, above the safety limit."
        )));
    }

    let mut total_uncompressed = 0u64;
    let mut document_index: Option<usize> = None;
    let mut style_index: Option<usize> = None;
    let mut document_candidates = 0u32;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|error| map_zip_read_error(error))?;
        if entry.encrypted() {
            return Err(ExtractionFailure::new(
                FailureKind::Encrypted,
                "This DOCX archive contains encrypted entries. ClueDocs can't open password-protected files.",
            ));
        }
        total_uncompressed = total_uncompressed
            .checked_add(entry.size())
            .ok_or_else(|| excluded("This DOCX archive declares an unsafe uncompressed size."))?;
        if total_uncompressed > MAX_DOCX_TOTAL_UNCOMPRESSED {
            return Err(excluded(
                "This DOCX expands beyond the archive safety limit and was not indexed.",
            ));
        }
        let name = entry.name().trim_start_matches('/').to_string();
        if name == "word/document.xml" {
            document_candidates += 1;
            document_index = Some(index);
        } else if name == "word/styles.xml" && style_index.is_none() {
            style_index = Some(index);
        }
    }
    if document_candidates == 0 {
        return Err(corrupt(
            "This DOCX doesn't contain a main document part (word/document.xml).",
        ));
    }
    if document_candidates > 1 {
        return Err(corrupt(
            "This DOCX contains duplicate main document parts and can't be read safely.",
        ));
    }
    let document_index = document_index.ok_or_else(|| {
        corrupt("This DOCX doesn't contain a main document part (word/document.xml).")
    })?;

    let mut styles = HashMap::new();
    if let Some(index) = style_index {
        let entry = archive
            .by_index(index)
            .map_err(|error| map_zip_read_error(error))?;
        if entry.size() <= MAX_STYLES_BYTES {
            let (bytes, too_large) = read_limited(entry, MAX_STYLES_BYTES)
                .map_err(|error| map_zip_read_error(error))?;
            if !too_large {
                if let Ok(xml) = std::str::from_utf8(&bytes) {
                    styles = parse_styles(xml.trim_start_matches('\u{FEFF}'));
                }
            }
        }
    }

    let entry = archive
        .by_index(document_index)
        .map_err(|error| map_zip_read_error(error))?;
    if entry.size() > MAX_XML_ENTRY_BYTES {
        return Err(excluded(format!(
            "The main document XML is larger than the {} MB safety limit.",
            MAX_XML_ENTRY_BYTES / (1024 * 1024)
        )));
    }
    let (bytes, too_large) =
        read_limited(entry, MAX_XML_ENTRY_BYTES).map_err(|error| map_zip_read_error(error))?;
    if too_large {
        return Err(excluded(format!(
            "The main document XML is larger than the {} MB safety limit.",
            MAX_XML_ENTRY_BYTES / (1024 * 1024)
        )));
    }
    let xml = std::str::from_utf8(&bytes).map_err(|_| {
        corrupt("This DOCX's main document XML isn't valid UTF-8 and can't be read.")
    })?;
    let blocks = parse_document_xml(xml.trim_start_matches('\u{FEFF}'), &styles)?;
    Ok(ExtractionOutput {
        blocks,
        page_count: None,
    })
}

impl FormatExtractor for DocxExtractor {
    fn extract(&self, path: &Path) -> Result<ExtractionOutput, ExtractionFailure> {
        read_docx(path)
    }
}
