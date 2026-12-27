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

/// Identity of a rendered excerpt: its normalized visible text plus the
/// normalized byte range occupied by the highlighted wording.
///
/// Two excerpts are the same only when both fields match. The range is kept in
/// byte offsets into `text` so callers can distinguish the same sentence with
/// the highlight on different words.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CanonicalExcerpt {
    pub text: String,
    pub marked_start: usize,
    pub marked_end: usize,
}

/// Canonicalizes the visible `(contextBefore, matchedText, contextAfter)`
/// excerpt without changing its punctuation, symbols, or truncation markers.
///
/// The tuple is concatenated first while recording the highlighted source
/// span, then normalized with the same whitespace folding and Unicode
/// lowercase used by search. Because lowercasing can expand a character (for
/// example `İ` becomes `i` plus a combining dot), the marked range is derived
/// from the normalized-to-source byte map rather than copied from the input.
pub fn canonical_excerpt(
    context_before: &str,
    matched_text: &str,
    context_after: &str,
) -> CanonicalExcerpt {
    let marked_source_start = context_before.len();
    let marked_source_end = marked_source_start + matched_text.len();
    let mut combined = String::with_capacity(marked_source_end + context_after.len());
    combined.push_str(context_before);
    combined.push_str(matched_text);
    combined.push_str(context_after);

    let normalized = normalize_with_map(&combined, true);
    let mut marked_start = None;
    let mut marked_end = None;
    for (offset, &(source_start, source_end)) in normalized.map.iter().enumerate() {
        if source_start < marked_source_end && source_end > marked_source_start {
            marked_start.get_or_insert(offset);
            marked_end = Some(offset + 1);
        }
    }

    let (start, end) = match (marked_start, marked_end) {
        (Some(start), Some(end)) => (start, end),
        _ => {
            // An empty highlighted span has no mapped output bytes. Place it at
            // the first normalized byte that still originates after the source
            // boundary (or at the end when only trimmed whitespace follows).
            let insertion = normalized
                .map
                .iter()
                .position(|&(_, source_end)| source_end > marked_source_start)
                .unwrap_or(normalized.map.len());
            (insertion, insertion)
        }
    };

    CanonicalExcerpt {
        text: normalized.text,
        marked_start: start,
        marked_end: end,
    }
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

    #[test]
    fn canonical_excerpt_folds_case_and_whitespace_runs() {
        let mixed_case = canonical_excerpt("We study ", "Invite", " readers");
        let same = canonical_excerpt("WE STUDY ", "INVITE", " READERS");
        assert_eq!(mixed_case, same);
        assert_eq!(mixed_case.text, "we study invite readers");
        assert_eq!(
            &mixed_case.text[mixed_case.marked_start..mixed_case.marked_end],
            "invite"
        );

        let spaced = canonical_excerpt("We   study\n", "social\t media", " post   now");
        let plain = canonical_excerpt("We study ", "social media", " post now");
        assert_eq!(spaced, plain);
        assert_eq!(
            &spaced.text[spaced.marked_start..spaced.marked_end],
            "social media"
        );
    }

    #[test]
    fn canonical_excerpt_preserves_punctuation_hyphens_and_diacritics() {
        let hyphen = canonical_excerpt("A ", "well-being", " starts");
        let joined = canonical_excerpt("A ", "wellbeing", " starts");
        assert_ne!(hyphen, joined);
        assert_eq!(hyphen.text, "a well-being starts");

        let period = canonical_excerpt("Stop ", "now", ".");
        let question = canonical_excerpt("Stop ", "now", "?");
        assert_ne!(period, question);

        let accented = canonical_excerpt("Un ", "café", " préféré");
        let plain = canonical_excerpt("Un ", "cafe", " prefere");
        assert_ne!(accented, plain);
        assert_eq!(accented.text, "un café préféré");
    }

    #[test]
    fn canonical_excerpt_distinguishes_highlight_position_and_truncation() {
        let first_word = canonical_excerpt("one ", "two", " three");
        let last_word = canonical_excerpt("one two ", "three", "");
        assert_eq!(first_word.text, last_word.text);
        assert_eq!((first_word.marked_start, first_word.marked_end), (4, 7));
        assert_eq!((last_word.marked_start, last_word.marked_end), (8, 13));
        assert_ne!(first_word, last_word);

        let truncated_before = canonical_excerpt("…before ", "hit", " after");
        let untruncated_before = canonical_excerpt("before ", "hit", " after");
        assert_ne!(truncated_before, untruncated_before);

        let truncated_after = canonical_excerpt("before ", "hit", " after…");
        let untruncated_after = canonical_excerpt("before ", "hit", " after");
        assert_ne!(truncated_after, untruncated_after);
    }

    #[test]
    fn canonical_excerpt_maps_highlight_across_lowercase_expansion() {
        // U+0130 lowercases to two characters ("i" + combining dot above), so
        // every byte of the marked source character must map into the range.
        let marked_expansion = canonical_excerpt("x", "İ", "y");
        assert_eq!(marked_expansion.text, "xi\u{307}y");
        assert_eq!(
            &marked_expansion.text
                [marked_expansion.marked_start..marked_expansion.marked_end],
            "i\u{307}"
        );
        assert!(marked_expansion.text.is_char_boundary(marked_expansion.marked_start));
        assert!(marked_expansion.text.is_char_boundary(marked_expansion.marked_end));

        let prefix_expansion = canonical_excerpt("İ ", "INVITE", " İ");
        assert_eq!(prefix_expansion.text, "i\u{307} invite i\u{307}");
        assert_eq!(
            &prefix_expansion.text
                [prefix_expansion.marked_start..prefix_expansion.marked_end],
            "invite"
        );
    }
}
