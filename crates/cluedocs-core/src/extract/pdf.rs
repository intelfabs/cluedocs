use std::fs;
use std::path::Path;
use std::sync::Arc;

use pdfium_render::prelude::{Pdfium, PdfiumError, PdfiumInternalError};

use super::FormatExtractor;
use crate::model::{
    ExtractedBlock, ExtractionFailure, ExtractionOutput, FailureKind, Locator,
};

pub const MAX_PDF_BYTES: u64 = 512 * 1024 * 1024;
const MAX_PDF_PAGES: i32 = 20_000;
const MAX_TOTAL_CHARS: usize = 120_000_000;

pub struct PdfExtractor {
    pdfium: Arc<Pdfium>,
}

impl PdfExtractor {
    pub fn new(library_path: &Path) -> Result<Self, String> {
        if !library_path.is_file() {
            return Err(format!(
                "{} could not be found",
                library_path.display()
            ));
        }
        let bindings = Pdfium::bind_to_library(library_path)
            .map_err(|error| format!("PDFium could not be loaded ({}): {error}", library_path.display()))?;
        let version = bindings.version();
        let _ = version;
        Ok(Self {
            pdfium: Arc::new(Pdfium::new(bindings)),
        })
    }
}

fn classify_pdfium_error(error: PdfiumError) -> ExtractionFailure {
    match &error {
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError) => {
            ExtractionFailure::new(
                FailureKind::Encrypted,
                "This PDF is password-protected. ClueDocs does not guess or bypass PDF passwords.",
            )
        }
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::SecurityError) => {
            ExtractionFailure::new(
                FailureKind::Encrypted,
                "This PDF is encrypted or blocked by its security settings.",
            )
        }
        _ => {
            let lower = error.to_string().to_lowercase();
            if lower.contains("password") {
                ExtractionFailure::new(
                    FailureKind::Encrypted,
                    "This PDF is password-protected. ClueDocs does not guess or bypass PDF passwords.",
                )
            } else {
                ExtractionFailure::new(
                    FailureKind::Corrupt,
                    format!("This PDF couldn't be read ({error})."),
                )
            }
        }
    }
}

impl FormatExtractor for PdfExtractor {
    fn extract(&self, path: &Path) -> Result<ExtractionOutput, ExtractionFailure> {
        let metadata = fs::metadata(path).map_err(|error| {
            ExtractionFailure::new(
                FailureKind::Unavailable,
                format!("The PDF couldn't be opened: {error}"),
            )
        })?;
        if metadata.len() > MAX_PDF_BYTES {
            return Err(ExtractionFailure::new(
                FailureKind::Excluded,
                format!(
                    "This PDF is larger than the {} MB per-file safety limit.",
                    MAX_PDF_BYTES / (1024 * 1024)
                ),
            ));
        }

        let document = self
            .pdfium
            .load_pdf_from_file(path, None)
            .map_err(classify_pdfium_error)?;
        let pages = document.pages();
        let page_count = pages.len();
        if i32::from(page_count) > MAX_PDF_PAGES {
            return Err(ExtractionFailure::new(
                FailureKind::Excluded,
                format!("This PDF has more than {MAX_PDF_PAGES} pages, above the safety limit."),
            ));
        }

        let mut blocks: Vec<ExtractedBlock> = Vec::new();
        let mut total_chars = 0usize;
        let mut page_errors: u16 = 0;

        for index in 0..page_count {
            let page = match pages.get(index) {
                Ok(page) => page,
                Err(_) => {
                    page_errors += 1;
                    continue;
                }
            };
            let text_page = match page.text() {
                Ok(text_page) => text_page,
                Err(_) => {
                    page_errors += 1;
                    continue;
                }
            };
            let raw = text_page.all();
            if !raw.chars().any(|ch| ch.is_alphanumeric()) {
                continue;
            }
            total_chars = total_chars.saturating_add(raw.chars().count());
            if total_chars > MAX_TOTAL_CHARS {
                return Err(ExtractionFailure::new(
                    FailureKind::Excluded,
                    "This PDF's extracted text exceeds the per-document safety limit.",
                ));
            }
            blocks.push(ExtractedBlock {
                locator: Locator::PdfPage {
                    page: (index + 1) as u32,
                },
                heading: None,
                raw_text: raw,
            });
        }

        if blocks.is_empty() && page_errors > 0 && page_errors >= page_count {
            return Err(ExtractionFailure::new(
                FailureKind::Corrupt,
                "None of this PDF's pages could be read.",
            ));
        }

        Ok(ExtractionOutput {
            blocks,
            page_count: Some(u32::from(page_count)),
        })
    }
}
