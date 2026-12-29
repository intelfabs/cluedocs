use crate::error::{ClueDocsError, Result};
use crate::model::SearchMode;
use crate::normalize::{
    build_context, normalize_cased, normalize_for_search, normalize_with_map,
};

fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_'
}

#[derive(Debug, Clone)]
pub struct CompiledQuery {
    pub mode: SearchMode,
    pub match_case: bool,
    /// Canonical string used for matching: folded when case-insensitive.
    pub needle: String,
    pub starts_with_word: bool,
    pub ends_with_word: bool,
}

#[derive(Debug, Clone)]
pub struct BlockMatch {
    pub normalized_start: usize,
    pub normalized_end: usize,
    pub raw_start: usize,
    pub raw_end: usize,
    pub matched_text: String,
    pub context_before: String,
    pub context_after: String,
}

impl CompiledQuery {
    pub fn compile(query: &str, mode: SearchMode, match_case: bool) -> Result<Self> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Err(ClueDocsError::InvalidQuery(
                "Enter a word or phrase to search for.".into(),
            ));
        }
        match mode {
            SearchMode::Exact => {
                if trimmed.chars().count() > 512 {
                    return Err(ClueDocsError::InvalidQuery(
                        "That phrase is longer than 512 characters. Shorten it and try again."
                            .into(),
                    ));
                }
                let needle = if match_case {
                    normalize_cased(trimmed)
                } else {
                    normalize_for_search(trimmed)
                };
                if needle.is_empty() {
                    return Err(ClueDocsError::InvalidQuery(
                        "Enter a word or phrase to search for.".into(),
                    ));
                }
                let starts_with_word = needle.chars().next().map(is_word_char).unwrap_or(false);
                let ends_with_word = needle.chars().next_back().map(is_word_char).unwrap_or(false);
                Ok(Self {
                    mode,
                    match_case,
                    needle,
                    starts_with_word,
                    ends_with_word,
                })
            }
            SearchMode::Prefix => {
                if trimmed.contains(char::is_whitespace) {
                    return Err(ClueDocsError::InvalidQuery(
                        "Word family takes one word or prefix, such as invit or invit*. Use Exact phrase for more than one word."
                            .into(),
                    ));
                }
                let prefix = trimmed.trim_end_matches('*');
                if prefix.is_empty() {
                    return Err(ClueDocsError::InvalidQuery(
                        "Enter a word or prefix after the word family, such as invit or invit*."
                            .into(),
                    ));
                }
                if prefix.contains('*') {
                    return Err(ClueDocsError::InvalidQuery(
                        "Use * only at the end of a word family, such as invit*.".into(),
                    ));
                }
                if !prefix.chars().all(is_word_char) || prefix.chars().count() > 64 {
                    return Err(ClueDocsError::InvalidQuery(
                        "Word family accepts letters and numbers only, such as invit or invit*."
                            .into(),
                    ));
                }
                let needle = if match_case {
                    normalize_cased(prefix)
                } else {
                    normalize_for_search(prefix)
                };
                Ok(Self {
                    mode,
                    match_case,
                    needle,
                    starts_with_word: true,
                    ends_with_word: false,
                })
            }
        }
    }

    /// Finds all non-overlapping literal matches in already-normalized text.
    pub fn match_ranges(&self, normalized: &str) -> Vec<(usize, usize)> {
        match self.mode {
            SearchMode::Exact => self.match_exact(normalized),
            SearchMode::Prefix => self.match_prefix(normalized),
        }
    }

    fn match_exact(&self, text: &str) -> Vec<(usize, usize)> {
        let mut ranges = Vec::new();
        let mut from = 0usize;
        while from <= text.len() {
            let Some(relative) = text[from..].find(&self.needle) else {
                break;
            };
            let start = from + relative;
            let end = start + self.needle.len();
            let before_ok = if self.starts_with_word && start > 0 {
                !text[..start]
                    .chars()
                    .next_back()
                    .map(is_word_char)
                    .unwrap_or(false)
            } else {
                true
            };
            let after_ok = if self.ends_with_word && end < text.len() {
                !text[end..]
                    .chars()
                    .next()
                    .map(is_word_char)
                    .unwrap_or(false)
            } else {
                true
            };
            if before_ok && after_ok {
                ranges.push((start, end));
                from = end;
            } else {
                let step = text[start..]
                    .chars()
                    .next()
                    .map(char::len_utf8)
                    .unwrap_or(1);
                from = start + step;
            }
        }
        ranges
    }

    fn match_prefix(&self, text: &str) -> Vec<(usize, usize)> {
        let mut ranges = Vec::new();
        let mut token_start: Option<usize> = None;
        for (index, ch) in text.char_indices() {
            if is_word_char(ch) {
                if token_start.is_none() {
                    token_start = Some(index);
                }
            } else if let Some(start) = token_start.take() {
                let end = index;
                if text[start..end].starts_with(&self.needle) {
                    ranges.push((start, end));
                }
            }
        }
        if let Some(start) = token_start {
            if text[start..].starts_with(&self.needle) {
                ranges.push((start, text.len()));
            }
        }
        ranges
    }

    /// Finds matches in a raw block, mapping normalized byte spans back to raw
    /// UTF-8 offsets for highlights and snippets.
    pub fn find_in_block(
        &self,
        raw: &str,
        stored_normalized: &str,
    ) -> Vec<BlockMatch> {
        let normalized_for_match: String;
        let normalized = if self.match_case {
            normalized_for_match = normalize_cased(raw);
            normalized_for_match.as_str()
        } else {
            stored_normalized
        };
        let ranges = self.match_ranges(normalized);
        if ranges.is_empty() {
            return Vec::new();
        }
        // Recompute with mapping only for blocks that actually match.
        let mapped = normalize_with_map(raw, !self.match_case);
        let mut results = Vec::with_capacity(ranges.len());
        for (start, end) in ranges {
            if end > mapped.map.len() || start >= end {
                continue;
            }
            let raw_start = mapped.map[start].0;
            let raw_end = mapped.map[end - 1].1;
            if raw_start > raw_end
                || raw_end > raw.len()
                || !raw.is_char_boundary(raw_start)
                || !raw.is_char_boundary(raw_end)
            {
                continue;
            }
            let (context_before, matched_text, context_after) =
                build_context(raw, raw_start, raw_end, 72, 96);
            results.push(BlockMatch {
                normalized_start: start,
                normalized_end: end,
                raw_start,
                raw_end,
                matched_text,
                context_before,
                context_after,
            });
        }
        results
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(text: &str, mode: SearchMode, case: bool) -> CompiledQuery {
        CompiledQuery::compile(text, mode, case).unwrap()
    }

    #[test]
    fn exact_phrase_requires_whole_words_and_whitespace_only_flexibility() {
        let q = q("social media post", SearchMode::Exact, false);
        let raw = "A Social   media\npost. Then social media posts and social media posting and social-media post.";
        let hits = q.find_in_block(raw, &normalize_for_search(raw));
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].matched_text, "Social media post");
        assert_eq!(&raw[hits[0].raw_start..hits[0].raw_end], "Social   media\npost");
    }

    #[test]
    fn repeated_hits_in_one_block_are_counted_separately() {
        let q = q("invite", SearchMode::Exact, false);
        let raw = "Invite one; invite two; INVITE three. Invited is different.";
        let hits = q.find_in_block(raw, &normalize_for_search(raw));
        assert_eq!(hits.len(), 3);
    }

    #[test]
    fn prefix_matches_whole_tokens_beginning_with_prefix() {
        let q = q("invit*", SearchMode::Prefix, false);
        let raw = "invite invites invited inviting invitation reinvite invisible";
        let hits = q.find_in_block(raw, &normalize_for_search(raw));
        let words: Vec<_> = hits.iter().map(|hit| hit.matched_text.as_str()).collect();
        assert_eq!(words, vec!["invite", "invites", "invited", "inviting", "invitation"]);
    }

    #[test]
    fn prefix_accepts_without_star() {
        let a = q("invit", SearchMode::Prefix, false);
        let b = q("invit*", SearchMode::Prefix, false);
        assert_eq!(a.needle, b.needle);
    }

    #[test]
    fn case_sensitive_mode_uses_original_case() {
        let q = q("Social Media", SearchMode::Exact, true);
        let raw = "social media and Social Media and Social   Media and social Media.";
        let hits = q.find_in_block(raw, &normalize_for_search(raw));
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].matched_text, "Social Media");
    }

    #[test]
    fn invalid_word_family_is_rejected_clearly() {
        assert!(CompiledQuery::compile("two words", SearchMode::Prefix, false).is_err());
        assert!(CompiledQuery::compile("*", SearchMode::Prefix, false).is_err());
        assert!(CompiledQuery::compile("in*vit", SearchMode::Prefix, false).is_err());
        assert!(CompiledQuery::compile("   ", SearchMode::Exact, false).is_err());
    }

    #[test]
    fn punctuation_edges_work_without_fake_matches() {
        let draft_query = q("(draft)", SearchMode::Exact, false);
        let raw = "See (draft), then (draft). Not (drafted).";
        let hits = draft_query.find_in_block(raw, &normalize_for_search(raw));
        assert_eq!(hits.len(), 2); // pattern has punctuation-only edges
        let cpp_query = q("C++", SearchMode::Exact, false);
        let raw = "C++ and C+++ and AC++";
        let hits = cpp_query.find_in_block(raw, &normalize_for_search(raw));
        assert_eq!(hits.len(), 2);
    }

    fn assert_block_contract(
        query: &CompiledQuery,
        raw: &str,
        stored_normalized: &str,
        hits: &[BlockMatch],
    ) {
        let normalized = if query.match_case {
            normalize_cased(raw)
        } else {
            stored_normalized.to_string()
        };
        let mapped = normalize_with_map(raw, !query.match_case);
        if !query.match_case {
            assert_eq!(normalized, mapped.text);
        }
        let mut previous_end = 0;
        for (index, hit) in hits.iter().enumerate() {
            assert!(hit.raw_start < hit.raw_end);
            assert!(hit.raw_end <= raw.len());
            assert!(raw.is_char_boundary(hit.raw_start));
            assert!(raw.is_char_boundary(hit.raw_end));
            assert!(hit.raw_start >= previous_end, "raw hit {index} overlaps its predecessor");
            previous_end = hit.raw_end;

            assert!(hit.normalized_start < hit.normalized_end);
            assert!(hit.normalized_end <= normalized.len());
            assert!(normalized.is_char_boundary(hit.normalized_start));
            assert!(normalized.is_char_boundary(hit.normalized_end));
            assert_eq!(hit.normalized_start, hit.normalized_start.min(mapped.map.len()));
            assert_eq!(mapped.map[hit.normalized_start].0, hit.raw_start);
            assert_eq!(mapped.map[hit.normalized_end - 1].1, hit.raw_end);

            let raw_slice = &raw[hit.raw_start..hit.raw_end];
            assert_eq!(crate::normalize::collapse_ws(raw_slice), hit.matched_text);
            let normalized_slice = &normalized[hit.normalized_start..hit.normalized_end];
            match query.mode {
                SearchMode::Exact => assert_eq!(normalized_slice, query.needle),
                SearchMode::Prefix => {
                    assert!(normalized_slice.starts_with(&query.needle));
                    assert!(normalized_slice.chars().all(is_word_char));
                }
            }
            let (before, matched, after) = build_context(raw, hit.raw_start, hit.raw_end, 72, 96);
            assert_eq!(hit.context_before, before);
            assert_eq!(hit.matched_text, matched);
            assert_eq!(hit.context_after, after);
        }
    }

    #[test]
    fn exact_matching_handles_case_modes_unicode_whitespace_and_edge_punctuation() {
        let raw = "A Social\tMedia\u{00A0}POST. Then social\n\u{2003}media\u{3000}post and social media posts. Social Media Post.";
        let stored = normalize_for_search(raw);
        let folded = q("social media post", SearchMode::Exact, false);
        let hits = folded.find_in_block(raw, &stored);
        assert_block_contract(&folded, raw, &stored, &hits);
        assert_eq!(hits.len(), 3);
        assert_eq!(hits[0].matched_text, "Social Media POST");
        assert_eq!(
            &raw[hits[0].raw_start..hits[0].raw_end],
            "Social\tMedia\u{00A0}POST"
        );
        assert_eq!(
            &raw[hits[1].raw_start..hits[1].raw_end],
            "social\n\u{2003}media\u{3000}post"
        );
        assert_eq!(hits[2].matched_text, "Social Media Post");

        let cased = q("Social Media Post", SearchMode::Exact, true);
        let cased_hits = cased.find_in_block(raw, &stored);
        assert_block_contract(&cased, raw, &stored, &cased_hits);
        assert_eq!(cased_hits.len(), 1);
        assert_eq!(cased_hits[0].matched_text, "Social Media Post");
        assert_eq!(
            &raw[cased_hits[0].raw_start..cased_hits[0].raw_end],
            "Social Media Post"
        );
        let wrong_case = q("SOCIAL MEDIA POST", SearchMode::Exact, true);
        assert!(wrong_case.find_in_block(raw, &stored).is_empty());

        let raw = "alpha alpha_beta beta_alpha _alpha alpha__ (alpha), alpha.";
        let stored = normalize_for_search(raw);
        let alpha = q("alpha", SearchMode::Exact, false);
        let alpha_hits = alpha.find_in_block(raw, &stored);
        assert_block_contract(&alpha, raw, &stored, &alpha_hits);
        assert_eq!(alpha_hits.len(), 3);
        let slices: Vec<_> = alpha_hits
            .iter()
            .map(|hit| &raw[hit.raw_start..hit.raw_end])
            .collect();
        assert_eq!(slices, ["alpha", "alpha", "alpha"]);
        assert_eq!(alpha_hits[0].raw_start, 0);
        assert_eq!(alpha_hits[1].raw_start, raw.find("(alpha)").unwrap() + 1);
        assert_eq!(alpha_hits[2].raw_start, raw.rfind("alpha.").unwrap());

        let underscore = q("_", SearchMode::Exact, false);
        let underscore_hits = underscore.find_in_block(raw, &stored);
        assert_block_contract(&underscore, raw, &stored, &underscore_hits);
        assert!(underscore_hits.is_empty(), "underscore alone is embedded in word tokens");
        let raw = "_ _alpha alpha_ __";
        let stored = normalize_for_search(raw);
        let hits = underscore.find_in_block(raw, &stored);
        assert_block_contract(&underscore, raw, &stored, &hits);
        assert_eq!(hits.len(), 1);
        assert_eq!(&raw[hits[0].raw_start..hits[0].raw_end], "_");

        let raw = "See (draft), then (draft). Not (drafted). C++ and C+++ and AC++.";
        let stored = normalize_for_search(raw);
        let draft = q("(draft)", SearchMode::Exact, false);
        let draft_hits = draft.find_in_block(raw, &stored);
        assert_block_contract(&draft, raw, &stored, &draft_hits);
        assert_eq!(draft_hits.len(), 2);
        let cpp = q("C++", SearchMode::Exact, false);
        let cpp_hits = cpp.find_in_block(raw, &stored);
        assert_block_contract(&cpp, raw, &stored, &cpp_hits);
        let cpp_slices: Vec<_> = cpp_hits
            .iter()
            .map(|hit| &raw[hit.raw_start..hit.raw_end])
            .collect();
        assert_eq!(cpp_slices, ["C++", "C++"]);
        assert_eq!(cpp_hits[1].raw_start, raw.find("C+++").unwrap());
    }

    #[test]
    fn prefix_matching_respects_whole_tokens_underscores_and_case() {
        let raw = "invite invites invited invité invitation invitee reinvite invisible INVITE alpha_beta alpha _alpha";
        let stored = normalize_for_search(raw);
        let folded = q("invit*", SearchMode::Prefix, false);
        let hits = folded.find_in_block(raw, &stored);
        assert_block_contract(&folded, raw, &stored, &hits);
        let words: Vec<_> = hits.iter().map(|hit| &raw[hit.raw_start..hit.raw_end]).collect();
        assert_eq!(
            words,
            [
                "invite",
                "invites",
                "invited",
                "invité",
                "invitation",
                "invitee",
                "INVITE"
            ]
        );
        let cased = q("INVIT*", SearchMode::Prefix, true);
        let cased_hits = cased.find_in_block(raw, &stored);
        assert_block_contract(&cased, raw, &stored, &cased_hits);
        assert_eq!(cased_hits.len(), 1);
        assert_eq!(
            &raw[cased_hits[0].raw_start..cased_hits[0].raw_end],
            "INVITE"
        );

        let alpha = q("alpha*", SearchMode::Prefix, false);
        let alpha_hits = alpha.find_in_block(raw, &stored);
        assert_block_contract(&alpha, raw, &stored, &alpha_hits);
        let alpha_words: Vec<_> = alpha_hits
            .iter()
            .map(|hit| &raw[hit.raw_start..hit.raw_end])
            .collect();
        assert_eq!(alpha_words, ["alpha_beta", "alpha"]);
        let leading_underscore = q("_a*", SearchMode::Prefix, false);
        let underscore_hits = leading_underscore.find_in_block(raw, &stored);
        assert_block_contract(&leading_underscore, raw, &stored, &underscore_hits);
        assert_eq!(underscore_hits.len(), 1);
        assert_eq!(
            &raw[underscore_hits[0].raw_start..underscore_hits[0].raw_end],
            "_alpha"
        );
    }

    #[test]
    fn unicode_combining_marks_emoji_and_lowercase_expansion_keep_utf8_spans() {
        let raw = "éhit é hit 😀hit hit_ hit. cafe\u{0301} café İSTANBUL i\u{0307}stanbul İ";
        let stored = normalize_for_search(raw);
        let hit = q("hit", SearchMode::Exact, false);
        let hits = hit.find_in_block(raw, &stored);
        assert_block_contract(&hit, raw, &stored, &hits);
        let hit_slices: Vec<_> = hits
            .iter()
            .map(|item| &raw[item.raw_start..item.raw_end])
            .collect();
        assert_eq!(hit_slices, ["hit", "hit", "hit"]);
        assert_eq!(&raw[..hits[0].raw_start], "éhit é ");
        assert_eq!(&raw[..hits[1].raw_start], "éhit é hit 😀");
        assert_eq!(&raw[..hits[2].raw_start], "éhit é hit 😀hit hit_ ");

        let emoji_phrase = q("😀hit", SearchMode::Exact, false);
        let emoji_hits = emoji_phrase.find_in_block(raw, &stored);
        assert_block_contract(&emoji_phrase, raw, &stored, &emoji_hits);
        assert_eq!(emoji_hits.len(), 1);
        assert_eq!(
            &raw[emoji_hits[0].raw_start..emoji_hits[0].raw_end],
            "😀hit"
        );

        // Composed and decomposed spellings are distinct even though both have
        // the same visible meaning. No normalization silently merges them.
        let composed = q("café", SearchMode::Exact, false);
        let composed_hits = composed.find_in_block(raw, &stored);
        assert_block_contract(&composed, raw, &stored, &composed_hits);
        assert_eq!(composed_hits.len(), 1);
        assert_eq!(
            &raw[composed_hits[0].raw_start..composed_hits[0].raw_end],
            "café"
        );
        let decomposed = q("cafe\u{0301}", SearchMode::Exact, false);
        let decomposed_hits = decomposed.find_in_block(raw, &stored);
        assert_block_contract(&decomposed, raw, &stored, &decomposed_hits);
        assert_eq!(decomposed_hits.len(), 1);
        assert_eq!(
            &raw[decomposed_hits[0].raw_start..decomposed_hits[0].raw_end],
            "cafe\u{0301}"
        );

        // U+0130 expands to three normalized UTF-8 bytes. Every expanded byte
        // maps back to the same raw character, and the raw slice stays intact.
        let dotted = q("İ", SearchMode::Exact, false);
        let dotted_hits = dotted.find_in_block(raw, &stored);
        assert_block_contract(&dotted, raw, &stored, &dotted_hits);
        assert_eq!(dotted_hits.len(), 3);
        assert_eq!(dotted_hits[0].raw_end - dotted_hits[0].raw_start, 'İ'.len_utf8());
        assert_eq!(dotted_hits[1].raw_end - dotted_hits[1].raw_start, "i\u{0307}".len());
        assert_eq!(dotted_hits[2].raw_end - dotted_hits[2].raw_start, 'İ'.len_utf8());
        for hit in &dotted_hits {
            assert_eq!(hit.normalized_end - hit.normalized_start, "i\u{0307}".len());
        }
        assert_eq!(&raw[dotted_hits[0].raw_start..dotted_hits[0].raw_end], "İ");
        assert_eq!(&raw[dotted_hits[1].raw_start..dotted_hits[1].raw_end], "i\u{0307}");
        assert_eq!(&raw[dotted_hits[2].raw_start..dotted_hits[2].raw_end], "İ");

        let cased_dotted = q("İ", SearchMode::Exact, true);
        let cased_hits = cased_dotted.find_in_block(raw, &stored);
        assert_block_contract(&cased_dotted, raw, &stored, &cased_hits);
        assert_eq!(cased_hits.len(), 1, "Match case only matches the standalone raw İ");
        assert_eq!(&raw[cased_hits[0].raw_start..cased_hits[0].raw_end], "İ");

        // Adjacent expanded characters stay separate, non-overlapping hits.
        let adjacent = "İİ";
        let adjacent_stored = normalize_for_search(adjacent);
        let adjacent_hits = dotted.find_in_block(adjacent, &adjacent_stored);
        assert_block_contract(&dotted, adjacent, &adjacent_stored, &adjacent_hits);
        assert_eq!(adjacent_hits.len(), 2);
        assert_eq!(
            (&adjacent_hits[0].raw_start, &adjacent_hits[0].raw_end),
            (&0, &'İ'.len_utf8())
        );
        assert_eq!(
            (&adjacent_hits[1].raw_start, &adjacent_hits[1].raw_end),
            (&'İ'.len_utf8(), &adjacent.len())
        );
    }

    #[test]
    fn repeated_hits_are_non_overlapping_and_resume_after_rejected_candidates() {
        let raw = "aaaa banana aa aa ana ana";
        let stored = normalize_for_search(raw);
        let aa = q("aa", SearchMode::Exact, false);
        let aa_hits = aa.find_in_block(raw, &stored);
        assert_block_contract(&aa, raw, &stored, &aa_hits);
        assert_eq!(aa_hits.len(), 2);
        assert_eq!(
            aa_hits
                .iter()
                .map(|hit| &raw[hit.raw_start..hit.raw_end])
                .collect::<Vec<_>>(),
            ["aa", "aa"]
        );
        assert_eq!(
            (aa_hits[0].raw_start, aa_hits[0].raw_end),
            (raw.find(" aa aa").unwrap() + 1, raw.find(" aa aa").unwrap() + 3)
        );
        assert_eq!(
            (aa_hits[1].raw_start, aa_hits[1].raw_end),
            (raw.rfind("aa").unwrap(), raw.rfind("aa").unwrap() + 2)
        );

        let ana = q("ana", SearchMode::Exact, false);
        let ana_hits = ana.find_in_block(raw, &stored);
        assert_block_contract(&ana, raw, &stored, &ana_hits);
        assert_eq!(
            ana_hits.len(),
            2,
            "ana inside banana is rejected at word boundaries; standalone ana still matches"
        );
        assert_eq!(
            ana_hits
                .iter()
                .map(|hit| &raw[hit.raw_start..hit.raw_end])
                .collect::<Vec<_>>(),
            ["ana", "ana"]
        );

        let raw = "+++";
        let stored = normalize_for_search(raw);
        let plus = q("++", SearchMode::Exact, false);
        let hits = plus.find_in_block(raw, &stored);
        assert_block_contract(&plus, raw, &stored, &hits);
        assert_eq!(hits.len(), 1);
        assert_eq!((hits[0].raw_start, hits[0].raw_end), (0, 2));
    }

    #[test]
    fn query_validation_covers_length_boundaries_bad_prefixes_and_whitespace() {
        for (query, mode, fragment) in [
            ("", SearchMode::Exact, "Enter a word or phrase"),
            (" \t\n\u{3000}", SearchMode::Exact, "Enter a word or phrase"),
            ("two words", SearchMode::Prefix, "takes one word or prefix"),
            ("*", SearchMode::Prefix, "after the word family"),
            ("   **  ", SearchMode::Prefix, "after the word family"),
            ("in*vit", SearchMode::Prefix, "only at the end"),
            ("C++", SearchMode::Prefix, "letters and numbers only"),
            ("(draft)", SearchMode::Prefix, "letters and numbers only"),
        ] {
            let error = CompiledQuery::compile(query, mode, false).unwrap_err();
            assert!(
                matches!(&error, ClueDocsError::InvalidQuery(message) if message.contains(fragment)),
                "query {query:?} in {mode:?} produced {error}"
            );
        }

        assert_eq!(
            CompiledQuery::compile(&"a".repeat(512), SearchMode::Exact, false)
                .unwrap()
                .needle,
            "a".repeat(512)
        );
        let too_long = "a".repeat(513);
        assert!(
            matches!(
                CompiledQuery::compile(&too_long, SearchMode::Exact, false),
                Err(ClueDocsError::InvalidQuery(message)) if message.contains("longer than 512")
            )
        );
        // Surrounding whitespace does not count toward the exact-phrase cap.
        let padded = format!("  {}  ", "a".repeat(512));
        assert!(CompiledQuery::compile(&padded, SearchMode::Exact, true).is_ok());

        assert!(CompiledQuery::compile(&"a".repeat(64), SearchMode::Prefix, false).is_ok());
        let too_long_prefix = "a".repeat(65);
        assert!(
            matches!(
                CompiledQuery::compile(&too_long_prefix, SearchMode::Prefix, false),
                Err(ClueDocsError::InvalidQuery(message)) if message.contains("letters and numbers only")
            )
        );
        // Valid prefix punctuation is limited to the trailing star: underscore
        // and trailing stars are accepted, internal stars are not.
        assert!(CompiledQuery::compile("_a***", SearchMode::Prefix, false).is_ok());
        assert!(CompiledQuery::compile("two words", SearchMode::Prefix, false).is_err());
        assert!(CompiledQuery::compile("(draft)", SearchMode::Exact, true).is_ok());
        assert!(CompiledQuery::compile("C++", SearchMode::Exact, true).is_ok());
    }
}
