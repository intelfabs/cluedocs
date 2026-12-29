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

/// Collapses the suffix of a prefix around a hit without scanning the whole
/// prefix. Only the kept collapsed characters, one extra character proving
/// truncation, and any adjacent whitespace runs are visited.
fn bounded_before_context(raw_before: &str, max_chars: usize) -> String {
    let has_separator = raw_before
        .chars()
        .next_back()
        .map(char::is_whitespace)
        .unwrap_or(false);
    let mut chars = raw_before.char_indices().rev().peekable();
    // collapse_ws trims trailing whitespace; remember where the content ends.
    while matches!(chars.peek(), Some(&(_, ch)) if ch.is_whitespace()) {
        chars.next();
    }
    let trimmed_end = match chars.peek() {
        Some(&(start, ch)) => start + ch.len_utf8(),
        None => 0,
    };
    // Walk collapsed characters from the right, remembering where the kept
    // suffix starts in the raw string.
    let mut have = 0usize;
    let mut cut_start = trimmed_end;
    while have < max_chars {
        let Some(&(start, ch)) = chars.peek() else {
            break;
        };
        if ch.is_whitespace() {
            let mut run_start = start;
            while let Some(&(index, current)) = chars.peek() {
                if !current.is_whitespace() {
                    break;
                }
                chars.next();
                run_start = index;
            }
            // Leading whitespace is trimmed; an internal run collapses to one
            // space whose source range begins at the run's first character.
            if run_start > 0 {
                have += 1;
                cut_start = run_start;
            }
        } else {
            chars.next();
            have += 1;
            cut_start = start;
        }
    }
    // One more collapsed character to the left means truncation. A whitespace
    // run at the very start is trimmed and does not count as that character.
    let mut truncated = false;
    if have == max_chars {
        if let Some(&(start, ch)) = chars.peek() {
            if ch.is_whitespace() {
                let mut run_start = start;
                while let Some(&(index, current)) = chars.peek() {
                    if !current.is_whitespace() {
                        break;
                    }
                    chars.next();
                    run_start = index;
                }
                truncated = run_start > 0;
            } else {
                truncated = true;
            }
        }
    }
    let mut out = String::with_capacity(
        (trimmed_end - cut_start)
            .saturating_add(4)
            .saturating_add(usize::from(has_separator)),
    );
    if truncated {
        out.push('…');
    }
    // Re-expand the kept raw slice with the same collapse_ws rules. The slice
    // starts either at a non-whitespace character or at the start of an
    // internal whitespace run, and ends at the last non-whitespace character.
    let mut forward = raw_before[cut_start..trimmed_end].chars().peekable();
    while let Some(&ch) = forward.peek() {
        if ch.is_whitespace() {
            while matches!(forward.peek(), Some(&current) if current.is_whitespace()) {
                forward.next();
            }
            out.push(' ');
        } else {
            out.push(ch);
            forward.next();
        }
    }
    if has_separator {
        out.push(' ');
    }
    out
}

/// Collapses the prefix of a suffix around a hit without scanning the whole
/// suffix. Work stops after one collapsed character beyond the limit.
fn bounded_after_context(raw_after: &str, max_chars: usize) -> String {
    let mut chars = raw_after.char_indices().peekable();
    let first_is_whitespace = matches!(chars.peek(), Some(&(_, ch)) if ch.is_whitespace());
    // collapse_ws trims leading whitespace. If nothing but whitespace remains,
    // the folded suffix is empty and no separator is emitted.
    while matches!(chars.peek(), Some(&(_, ch)) if ch.is_whitespace()) {
        chars.next();
    }
    if chars.peek().is_none() {
        return String::new();
    }
    let mut out = String::with_capacity(
        max_chars
            .saturating_add(4)
            .min(raw_after.len().saturating_add(4)),
    );
    if first_is_whitespace {
        out.push(' ');
    }
    let mut emitted = 0usize;
    let mut truncated = false;
    loop {
        let Some(&(_, ch)) = chars.peek() else {
            break;
        };
        if emitted == max_chars {
            // Decide whether another collapsed character follows: skip a
            // whitespace run, then check for trailing content beyond it.
            if ch.is_whitespace() {
                while matches!(chars.peek(), Some(&(_, current)) if current.is_whitespace()) {
                    chars.next();
                }
            }
            truncated = chars.peek().is_some();
            break;
        }
        if ch.is_whitespace() {
            while matches!(chars.peek(), Some(&(_, current)) if current.is_whitespace()) {
                chars.next();
            }
            // Trailing whitespace is trimmed; an internal run emits one space.
            if chars.peek().is_some() {
                out.push(' ');
                emitted += 1;
            }
        } else {
            out.push(ch);
            emitted += 1;
            chars.next();
        }
    }
    if truncated {
        out.push('…');
    }
    out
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
    let before = bounded_before_context(&raw[..raw_start], before_chars);
    let matched = collapse_ws(&raw[raw_start..raw_end]);
    let after = bounded_after_context(&raw[raw_end..], after_chars);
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

    fn assert_map_is_aligned(raw: &str, normalized: &NormalizedText) {
        assert_eq!(
            normalized.map.len(),
            normalized.text.len(),
            "every normalized UTF-8 byte needs one map entry"
        );
        for (offset, &(start, end)) in normalized.map.iter().enumerate() {
            assert!(
                start < end,
                "map entry {offset} for normalized byte {:?} is empty",
                normalized.text.as_bytes()[offset]
            );
            assert!(
                end <= raw.len(),
                "map entry {offset} ends past raw input"
            );
            assert!(
                raw.is_char_boundary(start) && raw.is_char_boundary(end),
                "map entry {offset} is not aligned to raw UTF-8 characters"
            );
        }
    }

    #[test]
    fn whitespace_folding_covers_unicode_classes_and_keeps_byte_map_aligned() {
        // Every character here satisfies Rust's Unicode White_Space contract;
        // normalization must fold all of them, not just ASCII spaces.
        let unicode_whitespace = [
            ' ', '\t', '\n', '\r', '\u{000B}', '\u{000C}', '\u{0085}', '\u{00A0}',
            '\u{1680}', '\u{2000}', '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}',
            '\u{2005}', '\u{2006}', '\u{2007}', '\u{2008}', '\u{2009}', '\u{200A}',
            '\u{2028}', '\u{2029}', '\u{202F}', '\u{205F}', '\u{3000}',
        ];
        let all_whitespace: String = unicode_whitespace.iter().collect();
        assert!(unicode_whitespace.iter().all(|ch| ch.is_whitespace()));

        let raw = format!(
            "{all_whitespace}Alpha{all_whitespace}Beta{all_whitespace}"
        );
        assert_eq!(normalize_for_search(&raw), "alpha beta");
        assert_eq!(normalize_cased(&raw), "Alpha Beta");
        assert_eq!(collapse_ws(&raw), "Alpha Beta");
        assert_eq!(normalize_query_for_search(&raw), "alpha beta");
        assert_eq!(normalize_query_cased(&raw), "Alpha Beta");

        let folded = normalize_with_map(&raw, true);
        assert_map_is_aligned(&raw, &folded);
        // The single folded separator maps to the complete first interior
        // whitespace run, while neither edge run emits anything.
        assert_eq!(folded.text, "alpha beta");
        assert_eq!(&folded.text[5..6], " ");
        let (space_start, space_end) = folded.map[5];
        let alpha_start = all_whitespace.len();
        assert_eq!(space_start, alpha_start + "Alpha".len());
        assert_eq!(space_end, space_start + all_whitespace.len());
        assert!(raw[space_start..space_end].chars().all(char::is_whitespace));
        assert_eq!(folded.map[0], (alpha_start, alpha_start + "A".len()));

        for only_whitespace in [
            "",
            " ",
            "\t\r\n",
            "\u{00A0}\u{2003}\u{3000}",
            &all_whitespace,
        ] {
            let empty = normalize_with_map(only_whitespace, true);
            assert_eq!(empty.text, "");
            assert!(empty.map.is_empty());
            assert_eq!(collapse_ws(only_whitespace), "");
        }
    }

    #[test]
    fn normalization_preserves_combining_marks_emoji_and_expansion_byte_map() {
        // No NFC/NFD recomposition, no ASCII-only lowercasing, and no
        // stripping of combining marks or emoji.
        let raw = "Cafe\u{0301} CAFÉ İİ 😀 e\u{0301}";
        let normalized = normalize_with_map(raw, true);
        assert_eq!(normalized.text, "cafe\u{0301} café i\u{0307}i\u{0307} 😀 e\u{0301}");
        assert_map_is_aligned(raw, &normalized);
        assert_eq!(normalize_for_search(raw), normalized.text);
        assert_eq!(normalize_cased(raw), raw);
        assert_eq!(collapse_ws(raw), raw);

        let first_decomposed_e = raw.find("e\u{0301}").unwrap();
        let e_offset = normalized.text.find("e\u{0301}").unwrap();
        assert_eq!(normalized.map[e_offset], (first_decomposed_e, first_decomposed_e + 1));
        assert_eq!(
            normalized.map[e_offset + 1],
            (first_decomposed_e + 1, first_decomposed_e + "e\u{0301}".len())
        );
        assert_eq!(
            normalized.map[e_offset + 2],
            (first_decomposed_e + 1, first_decomposed_e + "e\u{0301}".len())
        );

        let first_i_dot = raw.find('İ').unwrap();
        let expansion_offset = normalized.text.find("i\u{0307}").unwrap();
        assert_eq!(
            &normalized.map[expansion_offset..expansion_offset + "i\u{0307}".len()],
            &[
                (first_i_dot, first_i_dot + 'İ'.len_utf8()),
                (first_i_dot, first_i_dot + 'İ'.len_utf8()),
                (first_i_dot, first_i_dot + 'İ'.len_utf8()),
            ]
        );

        // The two combining-mark spellings of é are distinct byte strings.
        let composed = normalize_with_map("É", true);
        let decomposed = normalize_with_map("e\u{0301}", true);
        assert_eq!(composed.text, "é");
        assert_eq!(decomposed.text, "e\u{0301}");
        assert_ne!(composed.text, decomposed.text);
        assert_eq!(composed.map, vec![(0, 2), (0, 2)]);
        assert_eq!(decomposed.map, vec![(0, 1), (1, 3), (1, 3)]);
    }

    #[test]
    fn build_context_folds_unicode_whitespace_and_truncates_whole_characters() {
        let raw = "a\u{2003}\u{2003}😀é hit\u{2003}tail";
        let start = raw.find("hit").unwrap();
        let (before, matched, after) = build_context(raw, start, start + 3, 72, 96);
        assert_eq!(before, "a 😀é ");
        assert_eq!(matched, "hit");
        assert_eq!(after, " tail");

        // Truncation is by Unicode scalar value, never by byte or UTF-16 unit.
        let raw = "😀😀😀😀hit";
        let start = raw.find("hit").unwrap();
        let (before, matched, after) = build_context(raw, start, start + 3, 2, 2);
        assert_eq!(before, "…😀😀");
        assert_eq!(matched, "hit");
        assert_eq!(after, "");

        // Whitespace-only context surrounding a hit is distinguished from
        // whitespace after trimming: the left edge supplies a separator, but
        // a whitespace-only right side does not emit a trailing space.
        let raw = " \t\n hit \u{3000} ";
        let start = raw.find("hit").unwrap();
        let (before, matched, after) = build_context(raw, start, start + 3, 72, 96);
        assert_eq!(before, " ");
        assert_eq!(matched, "hit");
        assert_eq!(after, "");

        // A caller that supplies a non-character-boundary span gets the
        // raw-only fallback instead of slicing inside UTF-8.
        let raw = "é hit";
        let invalid = build_context(raw, 1, 2, 20, 20);
        assert_eq!(invalid, ("é hit".to_string(), String::new(), String::new()));
    }

    #[test]
    fn canonical_excerpt_empty_marks_and_join_crossing_follow_source_ranges() {
        // Empty highlighted spans use the first normalized byte after the
        // source boundary, with later context pulling that insertion forward.
        let leading = canonical_excerpt("", "", "after");
        assert_eq!(leading.text, "after");
        assert_eq!((leading.marked_start, leading.marked_end), (0, 0));

        let middle = canonical_excerpt("before ", "", "after");
        assert_eq!(middle.text, "before after");
        assert_eq!((middle.marked_start, middle.marked_end), (7, 7));

        let trailing = canonical_excerpt("before", "", " \u{3000}");
        assert_eq!(trailing.text, "before");
        assert_eq!((trailing.marked_start, trailing.marked_end), (6, 6));

        // When spaces on both sides of an empty match collapse into one source
        // range crossing the boundary, that collapsed separator is marked.
        let crossing_empty = canonical_excerpt("before ", "", " after");
        assert_eq!(crossing_empty.text, "before after");
        assert_eq!(
            (crossing_empty.marked_start, crossing_empty.marked_end),
            (6, 7)
        );

        // A whitespace run crossing either join collapses once while the
        // highlight still covers the matched wording's normalized bytes.
        let crossing_left = canonical_excerpt("before\u{2003}", "hit", " after");
        let plain_left = canonical_excerpt("before ", "hit", " after");
        assert_eq!(crossing_left, plain_left);
        assert_eq!(&crossing_left.text[7..10], "hit");

        let crossing_right = canonical_excerpt("before ", "hit", "\u{00A0}after");
        let plain_right = canonical_excerpt("before ", "hit", " after");
        assert_eq!(crossing_right, plain_right);

        // An expanding highlighted character covers all its normalized bytes.
        let expanding = canonical_excerpt("x ", "İ", " y");
        assert_eq!(expanding.text, "x i\u{0307} y");
        assert_eq!(
            &expanding.text[expanding.marked_start..expanding.marked_end],
            "i\u{0307}"
        );
    }

    // Test-only reconstruction of the pre-P6 build_context algorithm. New
    // bounded extraction must produce the same before/matched/after strings and
    // therefore the same raw spans and offsets for every input.
    fn reference_suffix_chars(input: &str, max_chars: usize) -> (String, bool) {
        let count = input.chars().count();
        if count <= max_chars {
            return (input.to_string(), false);
        }
        (input.chars().skip(count - max_chars).collect(), true)
    }

    fn reference_prefix_chars(input: &str, max_chars: usize) -> (String, bool) {
        let count = input.chars().count();
        if count <= max_chars {
            return (input.to_string(), false);
        }
        (input.chars().take(max_chars).collect(), true)
    }

    fn reference_build_context(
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
        let (mut before_cut, before_truncated) = reference_suffix_chars(&before_full, before_chars);
        let (mut after_cut, after_truncated) = reference_prefix_chars(&after_full, after_chars);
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

    fn char_boundaries(raw: &str) -> Vec<usize> {
        raw.char_indices()
            .map(|(index, _)| index)
            .chain(std::iter::once(raw.len()))
            .collect()
    }

    fn assert_matches_reference(raw: &str, start: usize, end: usize, limits: &[(usize, usize)]) {
        for &(before_chars, after_chars) in limits {
            assert_eq!(
                build_context(raw, start, end, before_chars, after_chars),
                reference_build_context(raw, start, end, before_chars, after_chars),
                "raw={raw:?} span={start}..{end} limits={before_chars}/{after_chars}"
            );
        }
    }

    fn check_representative_spans(raw: &str, limits: &[(usize, usize)]) {
        let boundaries = char_boundaries(raw);
        let short = boundaries.len() <= 64;
        if short {
            for (position, &start) in boundaries.iter().enumerate() {
                for &end in &boundaries[position..] {
                    assert_matches_reference(raw, start, end, limits);
                }
            }
        } else {
            for &boundary in &boundaries {
                assert_matches_reference(raw, 0, boundary, limits);
                assert_matches_reference(raw, boundary, raw.len(), limits);
            }
            for pair in boundaries.windows(2) {
                assert_matches_reference(raw, pair[0], pair[1], limits);
            }
            for needle in ["alpha", "hit", "a", "İ", "e\u{0301}", "😀", "gamma delta "] {
                for (start, _) in raw.match_indices(needle) {
                    let end = start + needle.len();
                    let start_position = boundaries
                        .iter()
                        .position(|&boundary| boundary == start)
                        .expect("match starts on a char boundary");
                    let end_position = boundaries
                        .iter()
                        .position(|&boundary| boundary == end)
                        .expect("match ends on a char boundary");
                    let before = boundaries[start_position.saturating_sub(1)];
                    let after = boundaries[(end_position + 1).min(boundaries.len() - 1)];
                    for &(span_start, span_end) in &[
                        (start, end),
                        (before, end),
                        (start, after),
                        (before, after),
                    ] {
                        assert_matches_reference(raw, span_start, span_end, limits);
                    }
                }
            }
        }
        // Exact-limit neighborhoods are always checked explicitly.
        let center = raw.len() / 2;
        let before = raw
            .char_indices()
            .map(|(index, _)| index)
            .filter(|&index| index <= center)
            .next_back()
            .unwrap_or(0);
        let after = boundaries
            .iter()
            .copied()
            .find(|&index| index >= center)
            .unwrap_or(raw.len());
        for &(start, end) in &[(0, raw.len()), (before, after), (0, after), (before, raw.len())] {
            assert_matches_reference(raw, start, end, limits);
        }
    }

    #[test]
    fn bounded_context_matches_the_old_oracle_for_curated_and_boundary_spans() {
        let curated = [
            String::new(),
            " ".to_string(),
            "\t\r\n".to_string(),
            "\u{00a0}\u{2003}\u{3000}".to_string(),
            "A  Social\nmedia   post. End".to_string(),
            "a\u{2003}\u{2003}😀é hit\u{2003}tail".to_string(),
            " \t\n hit \u{3000} ".to_string(),
            "é hit".to_string(),
            "😀😀😀😀hit".to_string(),
            "alpha alpha,alpha;alpha/alpha alpha-alpha alpha.".to_string(),
            "  left\t\u{00A0}\u{2003}middle \u{3000}\n right  ".to_string(),
            "İİİİ alpha İİİİ e\u{0301}😀".to_string(),
        ];
        let default_limits = [(72, 96), (0, 0), (1, 1), (2, 3), (4, 4), (72, 96)];
        for raw in &curated {
            check_representative_spans(raw, &default_limits);
        }
        let longer = [
            format!("{}alpha{}", "b".repeat(73), "c".repeat(97)),
            format!("{}alpha{}", "b".repeat(72), "c".repeat(96)),
            format!(
                "{}{} alpha {}{}",
                "\u{2003}".repeat(30),
                "\t ".repeat(10),
                " ".repeat(50),
                "\u{3000}".repeat(30)
            ),
            format!("alpha{}alpha{}tail", "\u{3000}".repeat(40), " ".repeat(60)),
            format!("{}alpha{}", "İ".repeat(80), "İ".repeat(100)),
            format!("{}alpha{}", "😀".repeat(80), "😀".repeat(100)),
            format!("{}alpha{}", "e\u{0301}".repeat(80), "e\u{0301}".repeat(100)),
        ];
        let longer_limits = [(72, 96), (0, 0), (1, 1), (71, 95), (73, 97), (200, 200)];
        for raw in &longer {
            check_representative_spans(raw, &longer_limits);
        }
    }

    #[test]
    fn bounded_context_matches_the_old_oracle_on_long_blocks_and_all_hits() {
        // Long repeated block with hits at start, middle and end.
        let block = "alpha beta gamma delta ".repeat(128);
        for (start, _) in block.match_indices("alpha") {
            assert_matches_reference(&block, start, start + "alpha".len(), &[(72, 96), (3, 5)]);
        }
        let huge = "alpha beta gamma delta ".repeat(2048);
        for start in [0usize, 1024 * 22, huge.len() - 5] {
            assert_matches_reference(&huge, start, start + 5, &[(72, 96)]);
        }

        // Adjacent hits separated only by punctuation or whitespace.
        let adjacent = "alpha,alpha;alpha/alpha alpha-alpha alpha";
        for (start, _) in adjacent.match_indices("alpha") {
            assert_matches_reference(&adjacent, start, start + 5, &[(72, 96), (2, 2), (0, 0)]);
        }

        // Long whitespace runs before, inside and after matched text.
        let whitespace = format!(
            "alpha{}alpha{}middle{}alpha{}tail",
            " ".repeat(5000),
            "\u{3000}\u{00A0}".repeat(20),
            " ".repeat(3000),
            "\t".repeat(4000)
        );
        for (start, _) in whitespace.match_indices("alpha") {
            assert_matches_reference(&whitespace, start, start + 5, &[(72, 96), (5, 5)]);
        }
        // A match whose own raw span contains a huge whitespace run.
        let phrase = format!(
            "{}social{}media{}post{}",
            "x".repeat(80),
            " ".repeat(4000),
            "\u{2003}".repeat(2000),
            "y".repeat(120)
        );
        let phrase_start = phrase.find("social").unwrap();
        let phrase_end = phrase.find("post").unwrap() + 4;
        assert_matches_reference(&phrase, phrase_start, phrase_end, &[(72, 96), (10, 10)]);

        // Lowercase expansion and multi-byte characters at the kept limits.
        let expansion = format!("{}alpha{}", "İ".repeat(80), "İ".repeat(100));
        let alpha_start = expansion.find("alpha").unwrap();
        assert_matches_reference(&expansion, alpha_start, alpha_start + 5, &[(72, 96), (71, 95)]);
        for index in [0usize, 78, 165, 219, 363] {
            assert_matches_reference(&expansion, index, index + "İ".len(), &[(72, 96), (1, 1)]);
        }
        let combining = format!("{}alpha{}", "e\u{0301}".repeat(80), "e\u{0301}".repeat(100));
        let combining_start = combining.find("alpha").unwrap();
        assert_matches_reference(&combining, combining_start, combining_start + 5, &[(72, 96)]);
    }

    #[test]
    fn bounded_context_keeps_exact_limits_separators_and_ellipses() {
        let b72 = format!("{} alpha", "b".repeat(72));
        let start = b72.find("alpha").unwrap();
        let (before, matched, after) = build_context(&b72, start, start + 5, 72, 96);
        assert_eq!(before, format!("{} ", "b".repeat(72)));
        assert_eq!(matched, "alpha");
        assert_eq!(after, "");

        let b73 = format!("{} alpha", "b".repeat(73));
        let start = b73.find("alpha").unwrap();
        let (before, _, _) = build_context(&b73, start, start + 5, 72, 96);
        assert_eq!(before, format!("…{} ", "b".repeat(72)));

        let c96 = format!("alpha {}", "c".repeat(96));
        let (before, _, after) = build_context(&c96, 0, 5, 72, 96);
        assert_eq!(before, "");
        assert_eq!(after, format!(" {}", "c".repeat(96)));
        let c96_trailing = format!("alpha {}   ", "c".repeat(96));
        let (_, _, after) = build_context(&c96_trailing, 0, 5, 72, 96);
        assert_eq!(after, format!(" {}", "c".repeat(96)));

        let c97 = format!("alpha {}", "c".repeat(97));
        let (_, _, after) = build_context(&c97, 0, 5, 72, 96);
        assert_eq!(after, format!(" {}…", "c".repeat(96)));

        let whitespace = " \t\u{00a0}\u{2003}alpha \u{3000}\t\u{00a0} ";
        let start = whitespace.find("alpha").unwrap();
        let (before, matched, after) =
            build_context(whitespace, start, start + 5, 72, 96);
        assert_eq!(before, " ");
        assert_eq!(matched, "alpha");
        assert_eq!(after, "");
    }
}
