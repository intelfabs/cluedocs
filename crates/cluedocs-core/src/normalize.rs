//! Deterministic text normalization shared by indexing, search, snippets, and previews.
//!
//! Search normalization is deliberately modest: all Unicode whitespace runs
//! become one ASCII space, edges are trimmed, and case-insensitive search folds
//! with Unicode lowercase. Nothing here re-composes characters, stems, removes
//! hyphens, adds spaces between runs, or guesses.

#[derive(Debug, Clone)]
pub struct NormalizedText {
    pub text: String,
    /// For every byte of `text`, the corresponding byte range in the raw block.
    pub map: Vec<(usize, usize)>,
}

/// Normalizes raw text and optionally lowercases it, retaining a raw-offset map.
pub fn normalize_with_map(raw: &str, lowercase: bool) -> NormalizedText {
    let mut text = String::with_capacity(raw.len());
    let mut map: Vec<(usize, usize)> = Vec::with_capacity(raw.len());
    let mut pending_ws: Option<(usize, usize)> = None;
    let mut emitted = false;

    let emit = |ch: char, start: usize, end: usize, text: &mut String, map: &mut Vec<(usize, usize)>| {
        let before = text.len();
        text.push(ch);
        let added = text.len() - before;
        for _ in 0..added {
            map.push((start, end));
        }
    };

    for (start, ch) in raw.char_indices() {
        let end = start + ch.len_utf8();
        if ch.is_whitespace() {
            if emitted {
                pending_ws = Some(match pending_ws {
                    Some((s, _)) => (s, end),
                    None => (start, end),
                });
            }
            continue;
        }
        if let Some((s, e)) = pending_ws.take() {
            emit(' ', s, e, &mut text, &mut map);
        }
        emitted = true;
        if lowercase {
            for folded in ch.to_lowercase() {
                emit(folded, start, end, &mut text, &mut map);
            }
        } else {
            emit(ch, start, end, &mut text, &mut map);
        }
    }

    NormalizedText { text, map }
}

/// Search normalization used for the persisted `normalized_text` column.
pub fn normalize_for_search(raw: &str) -> String {
    normalize_with_map(raw, true).text
}

/// Whitespace-folded, case-preserving text used for Match case queries.
pub fn normalize_cased(raw: &str) -> String {
    normalize_with_map(raw, false).text
}

/// Human-readable context folding: trim, collapse whitespace, preserve case.
pub fn collapse_ws(raw: &str) -> String {
    let trimmed = raw.trim();
    let mut out = String::with_capacity(trimmed.len());
    let mut in_ws = false;
    for ch in trimmed.chars() {
        if ch.is_whitespace() {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out
}

fn suffix_chars(input: &str, max_chars: usize) -> (String, bool) {
    let count = input.chars().count();
    if count <= max_chars {
        return (input.to_string(), false);
    }
    (input.chars().skip(count - max_chars).collect(), true)
}

fn prefix_chars(input: &str, max_chars: usize) -> (String, bool) {
    let count = input.chars().count();
    if count <= max_chars {
        return (input.to_string(), false);
    }
    (input.chars().take(max_chars).collect(), true)
}

/// Returns normalized context before/after a raw byte span.
pub fn build_context(
    raw: &str,
    raw_start: usize,
    raw_end: usize,
    before_chars: usize,
    after_chars: usize,
) -> (String, String, String) {
    let raw_start = raw_start.min(raw.len());
    let raw_end = raw_end.min(raw.len()).max(raw_start);
    if !raw.is_char_boundary(raw_start) || !raw.is_char_boundary(raw_end) {
        return (collapse_ws(raw), String::new(), String::new());
    }
    let raw_before = &raw[..raw_start];
    let raw_after = &raw[raw_end..];
    let before_full = collapse_ws(raw_before);
    let matched = collapse_ws(&raw[raw_start..raw_end]);
    let after_full = collapse_ws(raw_after);
    let before_has_separator = raw_before
        .chars()
        .next_back()
        .map(char::is_whitespace)
        .unwrap_or(false);
    let after_has_separator = !after_full.is_empty()
        && raw_after
            .chars()
            .next()
            .map(char::is_whitespace)
            .unwrap_or(false);
    let (mut before_cut, before_truncated) = suffix_chars(&before_full, before_chars);
    let (mut after_cut, after_truncated) = prefix_chars(&after_full, after_chars);
    if before_has_separator {
        before_cut.push(' ');
    }
    if after_has_separator {
        after_cut.insert(0, ' ');
    }
    let before = if before_truncated {
        format!("…{before_cut}")
    } else {
        before_cut
    };
    let after = if after_truncated {
        format!("{after_cut}…")
    } else {
        after_cut
    };
    (before, matched, after)
}

/// Lowercase and fold whitespace in a user query.
pub fn normalize_query_for_search(query: &str) -> String {
    normalize_for_search(query)
}

pub fn normalize_query_cased(query: &str) -> String {
    normalize_cased(query)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_whitespace_and_trims() {
        assert_eq!(normalize_for_search("  Social\t \n media\r\nPOST. "), "social media post.");
        assert_eq!(collapse_ws(" a \n  b "), "a b");
    }

    #[test]
    fn mapping_recovers_raw_offsets_across_whitespace() {
        let raw = "A  Social\nmedia   post. End";
        let n = normalize_with_map(raw, true);
        let start = n.text.find("social media post").unwrap();
        let end = start + "social media post".len();
        let raw_start = n.map[start].0;
        let raw_end = n.map[end - 1].1;
        assert_eq!(&raw[raw_start..raw_end], "Social\nmedia   post");
        let (before, matched, after) = build_context(raw, raw_start, raw_end, 20, 20);
        assert_eq!(before, "A ");
        assert_eq!(matched, "Social media post");
        assert_eq!(after, ". End");
    }

    #[test]
    fn lowercase_expansion_keeps_byte_map_valid() {
        let raw = "İNVITE";
        let n = normalize_with_map(raw, true);
        assert_eq!(n.map.len(), n.text.len());
        let start = n.text.find("nvite").unwrap();
        let raw_start = n.map[start].0;
        let raw_end = n.map[start + 4].1;
        assert_eq!(&raw[raw_start..raw_end], "NVITE");
    }

    #[test]
    fn context_truncates_with_markers() {
        let raw = "0123456789 hello abcdefghij";
        let s = raw.find("hello").unwrap();
        let (before, matched, after) = build_context(raw, s, s + 5, 4, 4);
        assert_eq!(before, "…6789 ");
        assert_eq!(matched, "hello");
        assert_eq!(after, " abcd…");
    }
}
