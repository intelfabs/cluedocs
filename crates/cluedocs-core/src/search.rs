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
}
