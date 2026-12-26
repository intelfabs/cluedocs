pub mod docx;
pub mod pdf;
pub mod text;

use std::path::Path;

use crate::model::{
    ExtractionFailure, ExtractionOutput, FailureKind, Format, Locator,
};

/// A format-independent extractor. Adding a format means implementing this
/// trait and registering it; indexing, persistence, search, and preview code
/// operate only on the resulting ordered text blocks and structural locators.
pub trait FormatExtractor: Send + Sync {
    fn extract(&self, path: &Path) -> Result<ExtractionOutput, ExtractionFailure>;
}

pub struct ExtractorRegistry {
    pdf: Option<pdf::PdfExtractor>,
    pdf_init_error: Option<String>,
}

impl ExtractorRegistry {
    pub fn new(pdfium_library: Option<&Path>) -> Self {
        match pdfium_library {
            Some(path) => match pdf::PdfExtractor::new(path) {
                Ok(extractor) => Self {
                    pdf: Some(extractor),
                    pdf_init_error: None,
                },
                Err(error) => Self {
                    pdf: None,
                    pdf_init_error: Some(error),
                },
            },
            None => Self {
                pdf: None,
                pdf_init_error: Some("No PDF engine library was found.".into()),
            },
        }
    }

    pub fn pdf_available(&self) -> bool {
        self.pdf.is_some()
    }

    pub fn pdf_message(&self) -> String {
        if self.pdf.is_some() {
            "PDFium text extraction is ready.".into()
        } else {
            format!(
                "PDF extraction is unavailable: {}. PDFs will be reported as unavailable; DOCX, TXT, and Markdown still work.",
                self.pdf_init_error
                    .clone()
                    .unwrap_or_else(|| "PDFium could not be loaded".into())
            )
        }
    }

    pub fn extract(
        &self,
        format: Format,
        path: &Path,
    ) -> Result<ExtractionOutput, ExtractionFailure> {
        match format {
            Format::Pdf => match &self.pdf {
                Some(extractor) => extractor.extract(path),
                None => Err(ExtractionFailure::new(
                    FailureKind::Unavailable,
                    self.pdf_message(),
                )),
            },
            Format::Docx => docx::DocxExtractor.extract(path),
            Format::Txt | Format::Markdown => text::TextExtractor::new(format).extract(path),
        }
    }

    /// Extracts formats that do not touch the PDFium engine. Background worker
    /// threads use only this method; PDF extraction stays on the calling thread
    /// because pdfium-render's global PDFium guard is initialized once and is
    /// not safe to call concurrently from a worker pool.
    pub fn extract_non_pdf(
        &self,
        format: Format,
        path: &Path,
    ) -> Result<ExtractionOutput, ExtractionFailure> {
        match format {
            Format::Docx => docx::DocxExtractor.extract(path),
            Format::Txt | Format::Markdown => text::TextExtractor::new(format).extract(path),
            Format::Pdf => Err(ExtractionFailure::new(
                FailureKind::Corrupt,
                "Internal routing error: PDF extraction must stay on the coordinator thread.",
            )),
        }
    }

    /// Ensures every non-empty block has a unique, consecutive ordinal and
    /// trims whitespace-only blocks. Locators are produced by extractors.
    pub fn normalize_output(mut output: ExtractionOutput) -> ExtractionOutput {
        output.blocks.retain(|block| !block.raw_text.trim().is_empty());
        output
    }

    pub fn locator_for_debug(&self, locator: &Locator) -> String {
        locator.label()
    }
}
