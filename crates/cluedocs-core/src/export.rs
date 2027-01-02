use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use chrono::Local;
use rusqlite::Connection;

use crate::error::{ClueDocsError, Result};
use crate::model::*;

/// Owner metadata for a combined (All libraries) export. `ExportInput.combined`
/// is `None` for a single-library export, which keeps every single-library
/// output (HTML, CSV headers, row order and fields) byte-for-byte unchanged.
#[derive(Debug, Clone, Default)]
pub struct CombinedExportScope {
    /// Searchable documents counted once per identity at the accepted snapshot.
    pub searchable: u32,
    /// Current library ID -> display label, resolved inside the same snapshot
    /// transaction as the stage results. Duplicate names are disambiguated.
    pub owner_labels: BTreeMap<String, String>,
}

pub struct ExportInput<'a> {
    pub kind: ExportKind,
    pub destination: &'a Path,
    pub library: &'a LibrarySummary,
    pub investigation: &'a InvestigationDetail,
    pub stages: &'a [StageRowExport],
    pub results: &'a [StageResult],
    /// `Some` only for an All-libraries export. Single-library callers pass
    /// `None` and keep the legacy output shape.
    pub combined: Option<&'a CombinedExportScope>,
}

// Re-export the storage-side stage row under a descriptive alias so the
// export layer does not depend on SQLite details.
pub use crate::store::StageRow as StageRowExport;

/// Resolve current owner labels for the member libraries. Two members with the
/// same name receive a stable short-ID suffix, e.g. `Research (a1b2c3d4)`.
pub fn load_owner_labels(
    conn: &Connection,
    member_ids: &[String],
) -> Result<BTreeMap<String, String>> {
    let mut statement = conn.prepare("SELECT id, name FROM libraries ORDER BY id")?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut members: Vec<(String, String)> = Vec::new();
    for row in rows {
        let (id, name) = row?;
        if member_ids.iter().any(|member| member == &id) {
            members.push((id, name));
        }
    }
    Ok(disambiguated_owner_labels(&members))
}

/// Build ID -> label for the given `(library_id, name)` members. Names that
/// occur more than once get ` (shortid)` appended, where shortid is the
/// shortest stable prefix (at least 8 characters) that separates the members
/// sharing that name.
pub fn disambiguated_owner_labels(members: &[(String, String)]) -> BTreeMap<String, String> {
    let mut labels = BTreeMap::new();
    let mut name_counts: HashMap<&str, usize> = HashMap::new();
    for (_, name) in members {
        *name_counts.entry(name.as_str()).or_insert(0) += 1;
    }
    for (index, (id, name)) in members.iter().enumerate() {
        if name_counts.get(name.as_str()).copied().unwrap_or(0) < 2 {
            labels.insert(id.clone(), name.clone());
            continue;
        }
        let mut peers: Vec<&str> = Vec::new();
        for (other_index, (other_id, other_name)) in members.iter().enumerate() {
            if other_index == index {
                continue;
            }
            if other_name == name && other_id != id {
                peers.push(other_id.as_str());
            }
        }
        labels.insert(
            id.clone(),
            format!("{name} ({})", short_owner_id(id, &peers)),
        );
    }
    labels
}

/// Shortest stable ID prefix (at least 8 characters) that no peer shares.
fn short_owner_id(id: &str, peers: &[&str]) -> String {
    let chars: Vec<char> = id.chars().collect();
    let minimum = chars.len().min(8);
    for length in minimum..=chars.len() {
        let candidate: String = chars[..length].iter().collect();
        let unique = peers.iter().all(|peer| {
            let peer_chars: Vec<char> = peer.chars().collect();
            let peer_length = peer_chars.len().min(length);
            let peer_prefix: String = peer_chars[..peer_length].iter().collect();
            peer_prefix != candidate
        });
        if unique {
            return candidate;
        }
    }
    id.to_string()
}

/// Labels for the given owner IDs in their stored (sorted) order, skipping
/// duplicates. Unknown IDs fall back to the raw ID so no owner is dropped.
pub fn owner_labels_for(
    owner_ids: &[String],
    labels: &BTreeMap<String, String>,
) -> Vec<String> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out = Vec::with_capacity(owner_ids.len());
    for id in owner_ids {
        if !seen.insert(id.as_str()) {
            continue;
        }
        out.push(labels.get(id).cloned().unwrap_or_else(|| id.clone()));
    }
    out
}

/// Owner IDs for a hit group: combined groups carry every owner; single
/// groups (or an unexpected absent list) fall back to the representative's
/// owning library without inventing additional owners.
fn owner_ids_for_group(group: &DocumentHitGroup) -> Vec<String> {
    match &group.owner_library_ids {
        Some(ids) if !ids.is_empty() => ids.clone(),
        _ => vec![group.document.library_id.clone()],
    }
}

fn locator_index(locator: &Locator) -> String {
    match locator {
        Locator::PdfPage { page } => page.to_string(),
        Locator::DocxParagraph { paragraph } => paragraph.to_string(),
        Locator::DocxTableCell { table, row, cell } => {
            format!("table:{table},row:{row},cell:{cell}")
        }
        Locator::TextLines {
            start_line,
            end_line,
        } => format!("lines:{start_line}-{end_line}"),
    }
}

fn locator_type(locator: &Locator) -> String {
    match locator {
        Locator::PdfPage { .. } => "pdf_page".into(),
        Locator::DocxParagraph { .. } => "docx_paragraph".into(),
        Locator::DocxTableCell { .. } => "docx_table_cell".into(),
        Locator::TextLines { .. } => "text_lines".into(),
    }
}

fn mode_name(mode: SearchMode) -> &'static str {
    match mode {
        SearchMode::Exact => "exact_phrase",
        SearchMode::Prefix => "word_family",
    }
}

fn locator_bundle(group: &DocumentHitGroup) -> (String, String) {
    let mut labels = Vec::new();
    let mut kinds = Vec::new();
    for location in &group.locations {
        labels.push(location.locator_label.clone());
        let kind = locator_type(&location.locator);
        if !kinds.contains(&kind) {
            kinds.push(kind);
        }
    }
    (labels.join("; "), kinds.join("+"))
}

fn csv_bytes(
    build: impl FnOnce(&mut csv::Writer<Vec<u8>>) -> std::result::Result<(), csv::Error>,
) -> Result<Vec<u8>> {
    let mut writer = csv::WriterBuilder::new().from_writer(Vec::new());
    build(&mut writer).map_err(|error| ClueDocsError::Export(format!("CSV error: {error}")))?;
    writer
        .flush()
        .map_err(|error| ClueDocsError::Export(format!("CSV error: {error}")))?;
    let bytes = writer
        .into_inner()
        .map_err(|error| ClueDocsError::Export(format!("CSV error: {error}")))?;
    Ok(bytes)
}

fn export_occurrences_csv(
    investigation: &InvestigationDetail,
    result: &StageResult,
    combined: Option<&CombinedExportScope>,
) -> Result<(Vec<u8>, u64)> {
    let mut header: Vec<&str> = vec![
        "investigation_id",
        "investigation_name",
        "stage_id",
        "stage_position",
        "stage_query",
        "mode",
        "match_case",
        "scope_type",
        "scope_document_count",
        "document_id",
        "relative_path",
        "format",
        "filename",
        "size_bytes",
        "modified_utc",
        "locator_type",
        "locator_label",
        "locator_index",
        "locator_json",
        "occurrence_number_at_location",
        "occurrence_number_in_document",
        "matched_wording",
        "context_before",
        "context_after",
        "context",
        "matched_start_in_block",
        "matched_end_in_block",
    ];
    // Combined reports only: owner metadata is appended after every existing
    // column so the single-library header and row order stay unchanged.
    if combined.is_some() {
        header.push("owner_library_ids");
        header.push("owner_libraries");
    }
    let stage_position = investigation
        .stages
        .iter()
        .find(|stage| stage.id == result.stage_id)
        .map(|stage| stage.position.to_string())
        .unwrap_or_else(|| "1".into());
    let mut rows = 0u64;
    let bytes = csv_bytes(
        |writer| {
            writer.write_record(header)?;
            for group in &result.groups {
                let doc = &group.document;
                let owner_ids = owner_ids_for_group(group);
                for location in &group.locations {
                    let locator_json = serde_json::to_string(&location.locator).unwrap_or_default();
                    for occurrence in &location.occurrences {
                        rows += 1;
                        let context = format!(
                            "{}{}{}",
                            occurrence.context_before,
                            occurrence.matched_text,
                            occurrence.context_after
                        );
                        let mut record: Vec<String> = vec![
                            investigation.id.clone(),
                            investigation.name.clone(),
                            result.stage_id.clone(),
                            stage_position.clone(),
                            result.query.clone(),
                            mode_name(result.mode).to_string(),
                            if result.match_case { "true" } else { "false" }.to_string(),
                            if result.scope_kind == ScopeKind::Library {
                                "library"
                            } else {
                                "documents"
                            }
                            .to_string(),
                            result.scope_document_count.to_string(),
                            doc.id.clone(),
                            doc.relative_path.clone(),
                            doc.format.map(Format::as_str).unwrap_or("").to_string(),
                            doc.display_name.clone(),
                            doc.size_bytes.to_string(),
                            doc.modified_iso.clone().unwrap_or_default(),
                            locator_type(&location.locator),
                            location.locator_label.clone(),
                            locator_index(&location.locator),
                            locator_json.clone(),
                            occurrence.index_at_location.to_string(),
                            occurrence.index_in_document.to_string(),
                            occurrence.matched_text.clone(),
                            occurrence.context_before.clone(),
                            occurrence.context_after.clone(),
                            context,
                            occurrence.raw_start.to_string(),
                            occurrence.raw_end.to_string(),
                        ];
                        if let Some(scope) = combined {
                            // The representative's actual document ID, path,
                            // locator and occurrences above stay authoritative;
                            // the appended columns only describe its owners.
                            record.push(owner_ids.join(";"));
                            record.push(
                                owner_labels_for(&owner_ids, &scope.owner_labels).join(";"),
                            );
                        }
                        writer.write_record(&record)?;
                    }
                }
            }
            Ok(())
        },
    )?;
    Ok((bytes, rows))
}

fn export_shortlist_csv(
    stages: &[crate::store::StageRow],
    results: &[StageResult],
    combined: Option<&CombinedExportScope>,
) -> Result<(Vec<u8>, u64)> {
    let final_stage = stages.last().ok_or(ClueDocsError::NotFound)?;
    let final_result = results.last().ok_or(ClueDocsError::NotFound)?;
    let mut header: Vec<String> = vec![
        "document_id".into(),
        "filename".into(),
        "relative_path".into(),
        "format".into(),
        "size_bytes".into(),
        "modified_utc".into(),
        "document_status".into(),
        "final_stage_position".into(),
        "final_stage_query".into(),
        "final_stage_mode".into(),
        "final_stage_occurrences".into(),
        "final_stage_locations".into(),
        "final_stage_locator_type".into(),
        "final_stage_locators".into(),
    ];
    for (offset, _stage) in stages.iter().enumerate() {
        let column = offset + 1;
        header.push(format!("stage_{column}_query"));
        header.push(format!("stage_{column}_mode"));
        header.push(format!("stage_{column}_matched"));
        header.push(format!("stage_{column}_occurrences"));
        header.push(format!("stage_{column}_locations"));
        header.push(format!("stage_{column}_locator_type"));
        header.push(format!("stage_{column}_locators"));
    }
    // Combined reports only: owner metadata after every existing column.
    if combined.is_some() {
        header.push("owner_library_ids".into());
        header.push("owner_libraries".into());
    }
    let mut rows = 0u64;
    let bytes = csv_bytes(
        |writer| {
            writer.write_record(&header)?;
            for group in &final_result.groups {
                rows += 1;
                let doc = &group.document;
                let owner_ids = owner_ids_for_group(group);
                let (final_locators, final_kind) = locator_bundle(group);
                let mut record: Vec<String> = vec![
                    doc.id.clone(),
                    doc.display_name.clone(),
                    doc.relative_path.clone(),
                    doc.format.map(Format::as_str).unwrap_or("").into(),
                    doc.size_bytes.to_string(),
                    doc.modified_iso.clone().unwrap_or_default(),
                    doc.status.as_str().into(),
                    final_stage.position.to_string(),
                    final_stage.query.clone(),
                    mode_name(final_stage.mode).into(),
                    group.occurrence_count.to_string(),
                    group.location_count.to_string(),
                    final_kind,
                    final_locators,
                ];
                for (stage, result) in stages.iter().zip(results.iter()) {
                    let found = result
                        .groups
                        .iter()
                        .find(|candidate| candidate.document.id == doc.id);
                    record.push(stage.query.clone());
                    record.push(mode_name(stage.mode).into());
                    record.push(if found.is_some() { "yes".into() } else { "no".into() });
                    record.push(
                        found
                            .map(|item| item.occurrence_count.to_string())
                            .unwrap_or_else(|| "0".into()),
                    );
                    record.push(
                        found
                            .map(|item| item.location_count.to_string())
                            .unwrap_or_else(|| "0".into()),
                    );
                    let (locators, kind) = found
                        .map(locator_bundle)
                        .unwrap_or_else(|| (String::new(), String::new()));
                    record.push(kind);
                    record.push(locators);
                }
                if let Some(scope) = combined {
                    record.push(owner_ids.join(";"));
                    record.push(owner_labels_for(&owner_ids, &scope.owner_labels).join(";"));
                }
                writer.write_record(&record)?;
            }
            Ok(())
        },
    )?;
    Ok((bytes, rows))
}

fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 16);
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn format_size(bytes: i64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else if bytes < 1024 * 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

fn summary_headline(result: &StageResult) -> String {
    let single_pdf = result.format_breakdown.len() == 1
        && result.format_breakdown[0].format == Format::Pdf;
    if single_pdf {
        format!(
            "{} PDF{} · {} match{} on {} page{}",
            result.matched_document_count,
            if result.matched_document_count == 1 { "" } else { "s" },
            result.total_occurrences,
            if result.total_occurrences == 1 { "" } else { "es" },
            result.matched_location_count,
            if result.matched_location_count == 1 { "" } else { "s" }
        )
    } else {
        format!(
            "{} document{} · {} match{} on {} location{}",
            result.matched_document_count,
            if result.matched_document_count == 1 { "" } else { "s" },
            result.total_occurrences,
            if result.total_occurrences == 1 { "" } else { "es" },
            result.matched_location_count,
            if result.matched_location_count == 1 { "" } else { "s" }
        )
    }
}

fn html_report(
    library: &LibrarySummary,
    investigation: &InvestigationDetail,
    stages: &[crate::store::StageRow],
    results: &[StageResult],
    combined: Option<&CombinedExportScope>,
) -> Result<(Vec<u8>, Option<u64>)> {
    let final_result = results.last().ok_or(ClueDocsError::NotFound)?;
    let exported = Local::now().format("%Y-%m-%d %H:%M %Z").to_string();
    let mut html = String::with_capacity(32_768);
    html.push_str("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">");
    html.push_str("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">");
    html.push_str("<title>");
    html.push_str(&escape_html(&investigation.name));
    html.push_str(" — ClueDocs evidence report</title><style>");
    html.push_str(
        ":root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#f4f0e8;color:#1e2622;font-family:'Segoe UI Variable Text','Segoe UI',sans-serif;line-height:1.55;font-size:15px}main{max-width:980px;margin:0 auto;padding:44px 42px 64px}.top{display:flex;justify-content:space-between;gap:24px;border-bottom:2px solid #1e2622;padding-bottom:18px;margin-bottom:30px}.brand{font-family:Georgia,'Times New Roman',serif;font-size:23px;font-weight:700;letter-spacing:-.02em}.eyebrow{font-size:11px;text-transform:uppercase;letter-spacing:.14em;color:#5b625d;font-weight:700}h1{font-family:Georgia,'Times New Roman',serif;font-size:36px;line-height:1.14;letter-spacing:-.02em;margin:8px 0 12px;font-weight:600}.meta{color:#555e58;font-size:13px}.rule{color:#555e58}.trail{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:22px 0 10px}.trail .start,.trail .step{border:1px solid #cfc6b5;background:#fffdf8;border-radius:10px;padding:9px 12px;font-size:13px}.trail .step{border-top:3px solid #a33e25}.trail .count{font-weight:700;margin-left:6px}.trail .arrow{color:#7a817b}.query{font-weight:650}.mode{font-size:12px;color:#59615c;margin-left:6px}.headline{font-size:22px;font-weight:650;letter-spacing:-.01em;margin:28px 0 4px}.sub{color:#555e58;margin:0 0 22px}.summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:18px 0 28px}.stat{border:1px solid #d9d0c1;background:#fffdf8;border-radius:10px;padding:12px 14px}.stat strong{display:block;font-size:21px}.stat span{font-size:12px;color:#5c645e}.stages{width:100%;border-collapse:collapse;margin:10px 0 34px;font-size:13px;background:#fffdf8;border:1px solid #d9d0c1}.stages th{text-align:left;background:#ede7db;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#4e5651}.stages th,.stages td{padding:9px 10px;border-bottom:1px solid #e4dccf;vertical-align:top}.doc{background:#fffdf8;border:1px solid #d9d0c1;border-radius:12px;margin:16px 0;overflow:hidden;break-inside:avoid-page}.doc-head{padding:15px 18px;border-bottom:1px solid #e5ddd0;display:flex;gap:12px;justify-content:space-between;align-items:flex-start}.doc-title{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.doc-name{font-size:17px;font-weight:650;overflow-wrap:anywhere}.badge{display:inline-block;border:1px solid #b9afa0;border-radius:5px;padding:2px 7px;font-size:10px;font-weight:750;letter-spacing:.06em;color:#3c443f;background:#f1ece2}.rel{color:#58615b;font-size:12px;overflow-wrap:anywhere;margin-top:3px}.doc-counts{font-size:12px;color:#4e5651;text-align:right;white-space:nowrap}.loc{border-top:1px solid #ece5da;padding:15px 18px}.loc:first-of-type{border-top:0}.loc-head{display:flex;justify-content:space-between;gap:12px;font-size:12px;margin-bottom:8px}.loc-label{font-weight:700;color:#2d3530}.loc-count{color:#5c645e}.heading{font-size:12px;color:#5c645e;margin:-3px 0 8px}.occ{margin:7px 0 0;padding:0 0 0 26px;position:relative;color:#3c433e;font-size:13.5px;line-height:1.65}.occ .num{position:absolute;left:0;top:1px;color:#7a817b;font-size:11px;font-variant-numeric:tabular-nums}mark{background:#f7dfa5;color:#1e2622;padding:1px 2px;border-radius:2px;box-decoration-break:clone;-webkit-box-decoration-break:clone}.note{font-size:12px;color:#5b625d;border-top:1px solid #cfc6b5;margin-top:34px;padding-top:14px}.empty{background:#fffdf8;border:1px dashed #cfc6b5;padding:24px;border-radius:10px;margin:20px 0}.footer{margin-top:24px;font-size:11.5px;color:#666e68}@media(max-width:720px){main{padding:24px 18px 48px}.summary{grid-template-columns:repeat(2,1fr)}h1{font-size:28px}.doc-head{flex-direction:column}.doc-counts{text-align:left}}@media print{body{background:#fff}main{padding:0;max-width:none}.doc{break-inside:avoid}.badge{border-color:#888}}",
    );
    html.push_str("</style></head><body><main>");
    html.push_str("<header class=\"top\"><div><div class=\"brand\">ClueDocs</div><div class=\"meta\">Search. Narrow. Find the evidence.</div></div><div class=\"meta\" style=\"text-align:right\">Evidence report<br>");
    html.push_str(&escape_html(&exported));
    html.push_str("</div></header>");
    html.push_str("<div class=\"eyebrow\">Saved search report</div><h1>");
    html.push_str(&escape_html(&investigation.name));
    html.push_str("</h1><p class=\"meta\">");
    if combined.is_some() {
        // A combined report describes the scope, never one member library.
        html.push_str("Scope: <strong>");
        html.push_str(&escape_html(ALL_LIBRARIES_LABEL));
        html.push_str("</strong>");
    } else {
        html.push_str("Library: <strong>");
        html.push_str(&escape_html(&library.name));
        html.push_str("</strong>");
    }
    html.push_str(" <span class=\"rule\">·</span> Report generated ");
    html.push_str(&escape_html(&exported));
    html.push_str("</p>");

    html.push_str("<div class=\"trail\" aria-label=\"Search path\"><span class=\"start\">All ");
    let searchable = match combined {
        Some(scope) => scope.searchable,
        None => library.coverage.searchable,
    };
    html.push_str(&escape_html(&searchable.to_string()));
    html.push_str(" searchable</span>");
    for stage in stages {
        html.push_str("<span class=\"arrow\" aria-hidden=\"true\">→</span><span class=\"step\"><span class=\"query\">");
        html.push_str(&escape_html(&stage.query));
        html.push_str("</span><span class=\"mode\">");
        html.push_str(match stage.mode {
            SearchMode::Exact => "Exact phrase",
            SearchMode::Prefix => "Word family",
        });
        if stage.match_case {
            html.push_str(" · Match case");
        }
        html.push_str("</span><span class=\"count\">");
        html.push_str(&stage.matched_document_count.to_string());
        html.push_str(" docs</span></span>");
    }
    html.push_str("</div>");
    html.push_str("<div class=\"headline\">");
    html.push_str(&escape_html(&summary_headline(final_result)));
    html.push_str("</div><p class=\"sub\">This search narrowed ");
    html.push_str(&final_result.scope_document_count.to_string());
    html.push_str(" candidate document");
    if final_result.scope_document_count != 1 {
        html.push_str("s");
    }
    html.push_str(" to ");
    html.push_str(&final_result.matched_document_count.to_string());
    html.push_str(", removing ");
    html.push_str(&final_result.removed_document_count.to_string());
    html.push_str(".</p>");

    html.push_str("<div class=\"summary\"><div class=\"stat\"><strong>");
    html.push_str(&final_result.matched_document_count.to_string());
    html.push_str("</strong><span>documents matched</span></div><div class=\"stat\"><strong>");
    html.push_str(&final_result.total_occurrences.to_string());
    html.push_str("</strong><span>literal occurrences</span></div><div class=\"stat\"><strong>");
    html.push_str(&final_result.matched_location_count.to_string());
    html.push_str("</strong><span>matched locations</span></div><div class=\"stat\"><strong>");
    html.push_str(&final_result.removed_document_count.to_string());
    html.push_str("</strong><span>documents removed by this search</span></div></div>");

    html.push_str("<h2 style=\"font-size:13px;text-transform:uppercase;letter-spacing:.1em;color:#535c56\">Search path</h2><table class=\"stages\"><thead><tr><th>#</th><th>Query &amp; mode</th><th>Scope</th><th>Documents</th><th>Locations</th><th>Occurrences</th><th>Removed</th><th>Recorded (UTC)</th></tr></thead><tbody>");
    for (offset, stage) in stages.iter().enumerate() {
        html.push_str("<tr><td>");
        html.push_str(&(offset + 1).to_string());
        html.push_str("</td><td><strong>");
        html.push_str(&escape_html(&stage.query));
        html.push_str("</strong><br><span class=\"meta\">");
        html.push_str(match stage.mode {
            SearchMode::Exact => "Exact phrase",
            SearchMode::Prefix => "Word family",
        });
        if stage.match_case {
            html.push_str(" · Match case");
        } else {
            html.push_str(" · Ignore case");
        }
        html.push_str("</span></td><td>");
        if stage.scope_kind == ScopeKind::Library {
            if combined.is_some() {
                html.push_str(&escape_html(ALL_LIBRARIES_LABEL));
            } else {
                html.push_str("Entire library");
            }
        } else {
            html.push_str("Parent search matches");
        }
        html.push_str("<br><span class=\"meta\">");
        html.push_str(&stage.scope_document_count.to_string());
        html.push_str(" candidates</span></td><td>");
        html.push_str(&stage.matched_document_count.to_string());
        html.push_str("</td><td>");
        html.push_str(&stage.matched_location_count.to_string());
        html.push_str("</td><td>");
        html.push_str(&stage.total_occurrences.to_string());
        html.push_str("</td><td>");
        html.push_str(&stage.removed_document_count.to_string());
        html.push_str("</td><td class=\"meta\">");
        html.push_str(&escape_html(&stage.timestamp));
        html.push_str("</td></tr>");
    }
    html.push_str("</tbody></table>");

    html.push_str("<h2 style=\"font-size:13px;text-transform:uppercase;letter-spacing:.1em;color:#535c56\">Matched documents</h2>");
    if final_result.groups.is_empty() {
        html.push_str("<div class=\"empty\">No documents matched this search in its scope.</div>");
    }
    for group in &final_result.groups {
        let document = &group.document;
        html.push_str("<article class=\"doc\"><div class=\"doc-head\"><div><div class=\"doc-title\"><span class=\"badge\">");
        html.push_str(document.format.map(Format::badge).unwrap_or("FILE"));
        html.push_str("</span><span class=\"doc-name\">");
        html.push_str(&escape_html(&document.display_name));
        html.push_str("</span></div><div class=\"rel\">");
        html.push_str(&escape_html(&document.relative_path));
        html.push_str("</div>");
        if let Some(scope) = combined {
            // Every owning library of the representative identity, resolved by
            // ID at the same accepted snapshot. Single reports omit this line.
            let owner_ids = owner_ids_for_group(group);
            let labels = owner_labels_for(&owner_ids, &scope.owner_labels);
            html.push_str("<div class=\"rel\">Owners: ");
            html.push_str(&escape_html(&labels.join(" · ")));
            html.push_str("</div>");
        }
        html.push_str("<div class=\"rel\">");
        html.push_str(&escape_html(&format_size(document.size_bytes)));
        if let Some(modified) = &document.modified_iso {
            html.push_str(" · Modified ");
            html.push_str(&escape_html(modified));
        }
        html.push_str("</div></div><div class=\"doc-counts\">");
        html.push_str(&format!(
            "{} match{} · {} location{}",
            group.occurrence_count,
            if group.occurrence_count == 1 { "" } else { "es" },
            group.location_count,
            if group.location_count == 1 { "" } else { "s" }
        ));
        html.push_str("</div></div>");
        for location in &group.locations {
            html.push_str("<div class=\"loc\"><div class=\"loc-head\"><span class=\"loc-label\">");
            html.push_str(&escape_html(&location.locator_label));
            html.push_str("</span><span class=\"loc-count\">");
            html.push_str(&format!(
                "{} match{} at this location",
                location.occurrence_count,
                if location.occurrence_count == 1 { "" } else { "es" }
            ));
            html.push_str("</span></div>");
            if let Some(heading) = &location.heading {
                html.push_str("<div class=\"heading\">Section: ");
                html.push_str(&escape_html(heading));
                html.push_str("</div>");
            }
            for occurrence in &location.occurrences {
                html.push_str("<p class=\"occ\"><span class=\"num\">");
                html.push_str(&occurrence.index_at_location.to_string());
                html.push_str("</span>");
                html.push_str(&escape_html(&occurrence.context_before));
                html.push_str("<mark>");
                html.push_str(&escape_html(&occurrence.matched_text));
                html.push_str("</mark>");
                html.push_str(&escape_html(&occurrence.context_after));
                html.push_str("</p>");
            }
            html.push_str("</div>");
        }
        html.push_str("</article>");
    }
    html.push_str("<div class=\"note\"><strong>Locator note.</strong> PDF locations are physical 1-based page numbers. DOCX locations are sequential paragraph numbers or table/row/cell positions; DOCX has no fixed pages. Text locations are extracted line ranges. Matches ignore whitespace differences and, unless Match case was on, letter case. Word family is prefix matching, not semantic search.</div>");
    html.push_str("<div class=\"footer\">Generated locally by ClueDocs. This report can contain confidential extracted text. ClueDocs never modifies the original documents.</div></main></body></html>");
    Ok((html.into_bytes(), None))
}

pub fn export_stage(input: ExportInput<'_>) -> Result<ExportReport> {
    let combined = input.combined;
    let (bytes, rows) = match input.kind {
        ExportKind::OccurrencesCsv => {
            let result = input.results.last().ok_or(ClueDocsError::NotFound)?;
            let (bytes, rows) = export_occurrences_csv(input.investigation, result, combined)?;
            (bytes, Some(rows))
        }
        ExportKind::ShortlistCsv => {
            let (bytes, rows) = export_shortlist_csv(input.stages, input.results, combined)?;
            (bytes, Some(rows))
        }
        ExportKind::Html => {
            let (bytes, rows) = html_report(
                input.library,
                input.investigation,
                input.stages,
                input.results,
                combined,
            )?;
            (bytes, rows)
        }
    };
    std::fs::write(input.destination, &bytes).map_err(|error| {
        ClueDocsError::Export(format!(
            "The export couldn't be saved to {}: {error}",
            input.destination.display()
        ))
    })?;
    let bytes_written = bytes.len() as u64;
    Ok(ExportReport {
        path: input.destination.to_string_lossy().to_string(),
        bytes: bytes_written,
        rows,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_labels_disambiguate_only_duplicate_names_with_stable_short_ids() {
        let members = vec![
            (
                "11111111-0000-0000-0000-000000000001".to_string(),
                "Research".to_string(),
            ),
            (
                "11111111-0000-0000-0000-000000000002".to_string(),
                "Research".to_string(),
            ),
            (
                "22222222-0000-0000-0000-000000000003".to_string(),
                "Archive".to_string(),
            ),
        ];
        let labels = disambiguated_owner_labels(&members);
        assert_eq!(
            labels["22222222-0000-0000-0000-000000000003"],
            "Archive",
            "a unique name is not decorated"
        );
        // The two Research IDs share their first 8 characters, so the stable
        // suffix extends until the two prefixes differ.
        assert_eq!(
            labels["11111111-0000-0000-0000-000000000001"],
            "Research (11111111-0000-0000-0000-000000000001)"
        );
        assert_eq!(
            labels["11111111-0000-0000-0000-000000000002"],
            "Research (11111111-0000-0000-0000-000000000002)"
        );
        // Distinct IDs with a distinct 8-char prefix get exactly 8 characters.
        let distinct = vec![
            ("aaaaaaaa-1".to_string(), "Same".to_string()),
            ("bbbbbbbb-2".to_string(), "Same".to_string()),
        ];
        let distinct_labels = disambiguated_owner_labels(&distinct);
        assert_eq!(distinct_labels["aaaaaaaa-1"], "Same (aaaaaaaa)");
        assert_eq!(distinct_labels["bbbbbbbb-2"], "Same (bbbbbbbb)");
    }

    #[test]
    fn owner_labels_for_keeps_order_dedupes_and_falls_back_to_the_raw_id() {
        let labels = BTreeMap::from([
            ("lib-a".to_string(), "Library A".to_string()),
            ("lib-b".to_string(), "Library B".to_string()),
        ]);
        assert_eq!(
            owner_labels_for(
                &["lib-a".to_string(), "lib-b".to_string(), "lib-a".to_string()],
                &labels
            ),
            vec!["Library A".to_string(), "Library B".to_string()]
        );
        assert_eq!(
            owner_labels_for(&["ghost".to_string()], &labels),
            vec!["ghost".to_string()],
            "an unknown owner ID is never silently dropped"
        );
    }
}
