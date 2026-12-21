//! Verification-code (OTP) extraction from message bodies.
//!
//! Pure, provider-neutral heuristics: no I/O, no logging, and the detected
//! code is never persisted or transmitted. `origami-app` surfaces the result
//! on the message DTO and the UI only renders and copies it.

/// Where a detected code was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CodeSource {
    /// The plain-text body.
    Text,
    /// Text rendered from the HTML body (tags, attributes and entities
    /// resolved).
    Html,
}

/// A one-time verification code detected in a message.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationCode {
    /// The code exactly as it appears in the message (leading zeros kept).
    pub code: String,
    /// Which body the code was found in.
    pub source: CodeSource,
}

/// Lowest score a candidate may have and still be surfaced. Below this the
/// extractor returns `None` rather than risk a wrong banner.
const THRESHOLD: i32 = 5;

/// How many bytes around a candidate count as its context.
const WINDOW: usize = 40;

/// Longest code we accept, and shortest (in bytes; candidates are ASCII).
const MAX_CODE_LEN: usize = 8;
const MIN_CODE_LEN: usize = 4;

/// Positive context keywords and their weights.
const KEYWORDS: &[(&str, i32)] = &[
    ("verification code", 8),
    ("security code", 8),
    ("one-time", 8),
    ("one time", 8),
    ("passcode", 8),
    ("otp", 7),
    ("2fa", 7),
    ("verification", 6),
    ("pin", 6),
    ("code", 5),
    ("security", 4),
];

/// Context that suggests the number is *not* a one-time code.
const NEGATIVE_KEYWORDS: &[(&str, i32)] = &[
    ("promo", 4),
    ("coupon", 4),
    ("discount", 4),
    ("voucher", 4),
    ("gift", 3),
    ("invite", 3),
    ("referral", 3),
    ("phone", 4),
    ("fax", 4),
    ("copyright", 4),
    ("order", 3),
    ("invoice", 3),
    ("tracking", 3),
    ("reference", 3),
    ("receipt", 3),
    ("price", 3),
    ("total", 3),
    ("amount", 3),
    ("postal", 3),
    ("zip", 3),
    ("serial", 3),
    ("package", 3),
    ("shipment", 3),
    ("ticket", 2),
    ("date", 2),
];

/// Extract the most likely verification code from a message body.
///
/// The plain-text body is tried first; when it yields nothing the HTML body is
/// rendered to text (tags, attributes dropped, entities decoded) and scanned.
/// Returns `None` when no candidate is confident enough, or when two different
/// codes tie for the best score.
pub fn extract_verification_code(
    text: Option<&str>,
    html: Option<&str>,
) -> Option<VerificationCode> {
    if let Some(code) = text.and_then(best_code) {
        return Some(VerificationCode {
            code,
            source: CodeSource::Text,
        });
    }
    let code = best_code(&html_to_text(html?))?;
    Some(VerificationCode {
        code,
        source: CodeSource::Html,
    })
}

/// Best-scoring candidate in `input`, or `None` below [`THRESHOLD`] or on a
/// tie between two different codes.
fn best_code(input: &str) -> Option<String> {
    use std::collections::HashMap;

    // Keyword matching is ASCII-case-insensitive; `to_ascii_lowercase` keeps
    // byte offsets identical to `input` so candidate ranges stay valid.
    let lower = input.to_ascii_lowercase();
    let mut scored: HashMap<&str, i32> = HashMap::new();
    for (start, end) in candidates(input) {
        let score = score_candidate(&lower, start, end);
        if score < THRESHOLD {
            continue;
        }
        let code = &input[start..end];
        let entry = scored.entry(code).or_insert(score);
        *entry = (*entry).max(score);
    }
    let top = scored.values().copied().max()?;
    let mut winners = scored.iter().filter(|&(_, score)| *score == top);
    let code = *winners.next()?.0;
    if winners.next().is_some() {
        return None;
    }
    Some(code.to_string())
}

/// Maximal ASCII-alphanumeric runs of 4-8 bytes that contain a digit.
///
/// Taking maximal runs means a 9+ character token (`123456789`, `abc123456`)
/// yields no candidate at all instead of a truncated match.
fn candidates(input: &str) -> Vec<(usize, usize)> {
    let bytes = input.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_alphanumeric() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_alphanumeric() {
            i += 1;
        }
        let end = i;
        if (MIN_CODE_LEN..=MAX_CODE_LEN).contains(&(end - start))
            && input[start..end].bytes().any(|b| b.is_ascii_digit())
        {
            out.push((start, end));
        }
    }
    out
}

/// Score one candidate: nearby positive keywords, minus context and
/// structural penalties.
fn score_candidate(lower: &str, start: usize, end: usize) -> i32 {
    let window_start = floor_boundary(lower, start.saturating_sub(WINDOW));
    let window_end = ceil_boundary(lower, end.saturating_add(WINDOW).min(lower.len()));
    let window = &lower[window_start..window_end];
    let cand_start = start - window_start;
    let cand_end = end - window_start;

    let (score, strongest_label) = positive_score(window, cand_start, cand_end);

    // "code" alone is a weak label: marketing mail says "Use code SAVE20". An
    // alphanumeric candidate needs a label stronger than a bare "code" (a
    // verification/one-time/2FA/passcode/PIN label), so mixed shapes are only
    // surfaced when they are clearly labelled.
    let weak_label_penalty =
        if strongest_label <= 5 && lower[start..end].bytes().any(|b| b.is_ascii_alphabetic()) {
            4
        } else {
            0
        };

    let mut context_penalty = 0;
    for &(keyword, weight) in NEGATIVE_KEYWORDS {
        if nearest_span(window, keyword, cand_start, cand_end).is_some_and(|(_, _, gap)| gap <= 20)
        {
            context_penalty += weight;
        }
    }
    // Context words are capped so one stray word cannot veto an otherwise
    // clearly-labelled code. Structural penalties (year/price/phone/URL) are
    // applied in full: a nearby label must never promote them into a code.
    score - weak_label_penalty - context_penalty.min(6) - structural_penalties(lower, start, end)
}

/// Sum of non-overlapping keyword matches near the candidate, plus the weight
/// of the strongest label that actually counted (zero-proximity matches score
/// nothing and are not labels).
///
/// When matches overlap (`verification code` vs `verification` vs `code`),
/// only the longest span scores, so one occurrence counts once.
fn positive_score(window: &str, cand_start: usize, cand_end: usize) -> (i32, i32) {
    let mut spans: Vec<(usize, usize, i32, usize)> = Vec::new();
    for &(keyword, weight) in KEYWORDS {
        if let Some((start, end, gap)) = nearest_span(window, keyword, cand_start, cand_end) {
            spans.push((start, end, weight, gap));
        }
    }
    spans.sort_by_key(|&(start, end, ..)| std::cmp::Reverse(end - start));
    let mut taken: Vec<(usize, usize)> = Vec::new();
    let mut score = 0;
    let mut strongest = 0;
    for (start, end, weight, gap) in spans {
        if taken
            .iter()
            .any(|&(taken_start, taken_end)| start < taken_end && taken_start < end)
        {
            continue;
        }
        taken.push((start, end));
        let factor = proximity(gap);
        if factor == 0 {
            continue;
        }
        score += weight * factor / 4;
        strongest = strongest.max(weight);
    }
    (score, strongest)
}

/// Penalties from the shape of the candidate itself and its immediate
/// surroundings (years, prices, phone fragments, URL fragments).
fn structural_penalties(input: &str, start: usize, end: usize) -> i32 {
    let candidate = &input[start..end];
    let mut penalty = 0;

    if candidate.len() == 4 {
        if let Ok(year) = candidate.parse::<u32>() {
            if (1900..=2099).contains(&year) {
                penalty += 4;
            }
        }
    }

    match input[..start].chars().next_back() {
        Some('$' | '€' | '£' | '¥') => penalty += 6,
        Some('/' | '=' | '&' | '?' | '#') => penalty += 4,
        _ => {}
    }

    if candidate.bytes().all(|b| b.is_ascii_digit())
        && (has_digit_neighbour(input, start, Direction::Left)
            || has_digit_neighbour(input, end, Direction::Right))
    {
        penalty += 5;
    }

    penalty
}

enum Direction {
    Left,
    Right,
}

/// Whether a digit group (or phone punctuation) sits within a few separator
/// characters of `at`, e.g. the `4567` in `+1 555 123 4567` or `1.2.123456`.
fn has_digit_neighbour(input: &str, at: usize, direction: Direction) -> bool {
    let mut separators = 0;
    match direction {
        Direction::Left => {
            for c in input[..at].chars().rev() {
                match c {
                    ' ' | '-' | '.' | '/' | '\u{a0}' => separators += 1,
                    '+' | '(' | ')' => return true,
                    _ => return c.is_ascii_digit(),
                }
                if separators > 3 {
                    return false;
                }
            }
        }
        Direction::Right => {
            for c in input[at..].chars() {
                match c {
                    ' ' | '-' | '.' | '/' | '\u{a0}' => separators += 1,
                    '+' | '(' | ')' => return true,
                    _ => return c.is_ascii_digit(),
                }
                if separators > 3 {
                    return false;
                }
            }
        }
    }
    false
}

/// Nearest whole-word occurrence of `keyword` in `window`: byte span and the
/// gap in bytes between it and the candidate range, or `None` when absent.
fn nearest_span(
    window: &str,
    keyword: &str,
    cand_start: usize,
    cand_end: usize,
) -> Option<(usize, usize, usize)> {
    let mut best: Option<(usize, usize, usize)> = None;
    let mut from = 0;
    while from < window.len() {
        let Some(rel) = window[from..].find(keyword) else {
            break;
        };
        let occ_start = from + rel;
        let occ_end = occ_start + keyword.len();
        if is_word_bounded(window, occ_start, occ_end) {
            let gap = if occ_end <= cand_start {
                cand_start - occ_end
            } else {
                occ_start.saturating_sub(cand_end)
            };
            if best.is_none_or(|(_, _, current)| gap < current) {
                best = Some((occ_start, occ_end, gap));
            }
        }
        from = occ_start + 1;
    }
    best
}

/// Whole-word check: `pin` must not match inside `shipping`.
fn is_word_bounded(s: &str, start: usize, end: usize) -> bool {
    let before = s[..start]
        .chars()
        .next_back()
        .is_none_or(|c| !c.is_ascii_alphanumeric());
    let after = s[end..]
        .chars()
        .next()
        .is_none_or(|c| !c.is_ascii_alphanumeric());
    before && after
}

/// Proximity factor in quarters: adjacent keywords count fully and the score
/// fades to nothing a sentence away.
fn proximity(gap: usize) -> i32 {
    if gap <= 8 {
        4
    } else if gap <= 20 {
        3
    } else if gap <= 30 {
        2
    } else {
        0
    }
}

fn floor_boundary(s: &str, mut index: usize) -> usize {
    while index > 0 && !s.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn ceil_boundary(s: &str, mut index: usize) -> usize {
    while index < s.len() && !s.is_char_boundary(index) {
        index += 1;
    }
    index
}

/// Render an HTML body to visible text: comments, script/style content and all
/// tags (attributes included) are dropped, block tags become whitespace, and
/// entities are decoded. Attribute values are never scanned.
fn html_to_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while !rest.is_empty() {
        let Some(lt) = rest.find('<') else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..lt]);
        rest = &rest[lt..];

        if let Some(after) = rest.strip_prefix("<!--") {
            rest = after.find("-->").map_or("", |end| &after[end + 3..]);
            continue;
        }

        let Some(tag_end) = find_tag_end(rest) else {
            // Unterminated tag: fail closed. Rescanning a half-written tag as
            // text would surface attribute values as visible content.
            out.push(' ');
            break;
        };
        let tag = &rest[..=tag_end];
        rest = &rest[tag_end + 1..];

        let closing = tag.starts_with("</");
        let name = tag_name(tag).to_ascii_lowercase();

        if !closing && matches!(name.as_str(), "script" | "style") && !tag.ends_with("/>") {
            let close = format!("</{name}");
            rest = match find_ignore_case(rest, &close) {
                Some(pos) => {
                    let after = &rest[pos..];
                    after.find('>').map_or("", |end| &after[end + 1..])
                }
                None => "",
            };
            out.push(' ');
            continue;
        }

        if is_block_tag(&name) {
            out.push(' ');
        }
    }
    decode_entities(&out)
}

/// Byte index of the tag-closing `>`, ignoring `>` inside quoted attributes.
fn find_tag_end(tag: &str) -> Option<usize> {
    let mut quote: Option<char> = None;
    for (index, c) in tag.char_indices().skip(1) {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None => match c {
                '"' | '\'' => quote = Some(c),
                '>' => return Some(index),
                _ => {}
            },
        }
    }
    None
}

/// Element name of a tag slice (`<p ...>` -> `p`, `</p>` -> `p`).
fn tag_name(tag: &str) -> &str {
    let inner = tag.trim_start_matches('<').trim_start_matches('/');
    let end = inner
        .find(|c: char| !c.is_ascii_alphanumeric())
        .unwrap_or(inner.len());
    &inner[..end]
}

/// Tags whose boundaries separate words; inline tags (`<b>`, `<span>`) are
/// dropped without a separator so `<b>181</b><b>083</b>` still reads `181083`.
fn is_block_tag(name: &str) -> bool {
    matches!(
        name,
        "address"
            | "article"
            | "aside"
            | "blockquote"
            | "br"
            | "caption"
            | "dd"
            | "div"
            | "dl"
            | "dt"
            | "footer"
            | "form"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "header"
            | "hr"
            | "li"
            | "main"
            | "nav"
            | "ol"
            | "p"
            | "pre"
            | "section"
            | "table"
            | "tbody"
            | "td"
            | "tfoot"
            | "th"
            | "thead"
            | "tr"
            | "ul"
    )
}

fn decode_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp..];
        let semi = after
            .char_indices()
            .take(12)
            .find(|&(_, c)| c == ';')
            .map(|(index, _)| index);
        let Some(semi) = semi else {
            out.push('&');
            rest = &after[1..];
            continue;
        };
        match decode_entity(&after[1..semi]) {
            Some(decoded) => {
                out.push(decoded);
                rest = &after[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &after[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn decode_entity(entity: &str) -> Option<char> {
    match entity {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "nbsp" => Some(' '),
        _ => {
            let number = entity.strip_prefix('#')?;
            let value = if let Some(hex) = number
                .strip_prefix('x')
                .or_else(|| number.strip_prefix('X'))
            {
                u32::from_str_radix(hex, 16).ok()?
            } else {
                number.parse::<u32>().ok()?
            };
            char::from_u32(value)
        }
    }
}

/// ASCII-case-insensitive substring search (needle must be ASCII).
fn find_ignore_case(haystack: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    (0..=haystack.len() - needle.len()).find(|&index| {
        haystack
            .get(index..index + needle.len())
            .is_some_and(|window| window.eq_ignore_ascii_case(needle))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn from_text(text: &str) -> Option<VerificationCode> {
        extract_verification_code(Some(text), None)
    }

    fn code_from_text(text: &str) -> Option<String> {
        from_text(text).map(|found| found.code)
    }

    #[test]
    fn extracts_verification_code_phrase() {
        let found = from_text("Your Verification Code is 181083").expect("code");
        assert_eq!(found.code, "181083");
        assert_eq!(found.source, CodeSource::Text);
    }

    #[test]
    fn keeps_leading_zeros() {
        assert_eq!(code_from_text("Code: 092112").as_deref(), Some("092112"));
    }

    #[test]
    fn extracts_otp() {
        assert_eq!(code_from_text("OTP 123456").as_deref(), Some("123456"));
    }

    #[test]
    fn extracts_four_digit_security_code() {
        assert_eq!(
            code_from_text("security code 4821").as_deref(),
            Some("4821")
        );
    }

    #[test]
    fn extracts_pin() {
        assert_eq!(code_from_text("Your PIN is 4821").as_deref(), Some("4821"));
    }

    #[test]
    fn ignores_years() {
        assert_eq!(code_from_text("Copyright 2026"), None);
        assert_eq!(code_from_text("Copyright 2026 Origami"), None);
    }

    #[test]
    fn ignores_prices() {
        assert_eq!(code_from_text("$19.99"), None);
        assert_eq!(code_from_text("Total: $1999.00"), None);
    }

    #[test]
    fn ignores_phone_numbers() {
        assert_eq!(code_from_text("+1 555 123 4567"), None);
        assert_eq!(code_from_text("Call us: +1 555 123 4567"), None);
        assert_eq!(code_from_text("Your code: +1 555 123 4567"), None);
    }

    #[test]
    fn ignores_order_numbers() {
        assert_eq!(code_from_text("Order 123456 shipped"), None);
    }

    #[test]
    fn ignores_long_digit_runs() {
        assert_eq!(code_from_text("Reference 1234567890"), None);
    }

    #[test]
    fn ignores_marketing_codes() {
        assert_eq!(code_from_text("Use code SAVE20"), None);
        assert_eq!(code_from_text("Promo code: 123456"), None);
        assert_eq!(code_from_text("Coupon code 8888"), None);
        assert_eq!(code_from_text("Gift card code: 4321"), None);
    }

    #[test]
    fn extracts_clearly_labelled_alphanumeric_code() {
        assert_eq!(
            code_from_text("Your verification code is AB12CD").as_deref(),
            Some("AB12CD")
        );
        // A bare "code" label is not enough for a mixed-letter candidate.
        assert_eq!(code_from_text("code: AB12CD"), None);
    }

    #[test]
    fn labelled_year_is_not_a_code() {
        assert_eq!(
            code_from_text("Your verification code is valid 30 days in 2026"),
            None
        );
    }

    #[test]
    fn labelled_price_is_not_a_code() {
        assert_eq!(
            code_from_text("Do not share your verification code. Item: $1999."),
            None
        );
    }

    #[test]
    fn labelled_phone_is_not_a_code() {
        assert_eq!(
            code_from_text("Verification code sent. Call +1 555 123 4567 for help."),
            None
        );
    }

    #[test]
    fn keyword_must_be_a_whole_word() {
        // `pin` inside `shipping`, `code` inside `encode`.
        assert_eq!(code_from_text("shipping 123456"), None);
        assert_eq!(code_from_text("encode 123456"), None);
    }

    #[test]
    fn ignores_empty_input() {
        assert_eq!(extract_verification_code(None, None), None);
        assert_eq!(extract_verification_code(Some(""), Some("")), None);
        assert_eq!(extract_verification_code(Some("   "), None), None);
    }

    #[test]
    fn prefers_the_clearly_labelled_code() {
        let text = "Your verification code is 111111. Your order code is 222222.";
        assert_eq!(code_from_text(text).as_deref(), Some("111111"));
    }

    #[test]
    fn ties_show_nothing() {
        assert_eq!(code_from_text("code: 111111 ... code: 222222"), None);
    }

    #[test]
    fn repeated_same_code_is_not_a_tie() {
        assert_eq!(
            code_from_text("code: 111111 ... code: 111111").as_deref(),
            Some("111111")
        );
    }

    #[test]
    fn extracts_from_html_text() {
        let html = "<p>Your verification code is <b>181083</b></p>";
        let found = extract_verification_code(None, Some(html)).expect("code");
        assert_eq!(found.code, "181083");
        assert_eq!(found.source, CodeSource::Html);
    }

    #[test]
    fn never_reads_html_attributes() {
        let html = r#"<a href="https://example.test/verify?code=123456" title="code 123456">Click here</a>"#;
        assert_eq!(extract_verification_code(None, Some(html)), None);
    }

    #[test]
    fn attribute_code_does_not_shadow_visible_code() {
        let html = r#"<div data-code="123456">Your code is 654321</div>"#;
        let found = extract_verification_code(None, Some(html)).expect("code");
        assert_eq!(found.code, "654321");
    }

    #[test]
    fn inline_tags_do_not_split_the_code() {
        let html = "<p>Your code is <b>18</b><i>1083</i></p>";
        let found = extract_verification_code(None, Some(html)).expect("code");
        assert_eq!(found.code, "181083");
    }

    #[test]
    fn unterminated_attribute_is_not_scanned_as_text() {
        // The quote never closes, so the "code 123456" is an attribute value,
        // not visible text; a fail-closed strip must not emit it.
        let html = r#"<a title="code 123456>Click</a>"#;
        assert_eq!(extract_verification_code(None, Some(html)), None);
    }

    #[test]
    fn unterminated_tag_keeps_text_before_it() {
        let html = r#"<p>Code: 654321</p><a title="oops>"#;
        let found = extract_verification_code(None, Some(html)).expect("code");
        assert_eq!(found.code, "654321");
    }

    #[test]
    fn decodes_html_entities() {
        let html = "<p>Code:&#160;092112</p>";
        let found = extract_verification_code(None, Some(html)).expect("code");
        assert_eq!(found.code, "092112");
    }

    #[test]
    fn ignores_script_and_comment_content() {
        let html = "<!-- code: 123456 --><script>var code = '654321';</script><p>Hello</p>";
        assert_eq!(extract_verification_code(None, Some(html)), None);
    }

    #[test]
    fn serializes_for_the_message_dto() {
        let from_text = from_text("Your verification code is 181083").expect("code");
        assert_eq!(
            serde_json::to_string(&from_text).expect("json"),
            r#"{"code":"181083","source":"text"}"#
        );

        let from_html = extract_verification_code(None, Some("<p>Code: 092112</p>")).expect("code");
        assert_eq!(
            serde_json::to_string(&from_html).expect("json"),
            r#"{"code":"092112","source":"html"}"#
        );
    }

    #[test]
    fn plain_text_wins_over_html() {
        let found = extract_verification_code(Some("Code: 111111"), Some("<p>Code: 222222</p>"))
            .expect("code");
        assert_eq!(found.code, "111111");
        assert_eq!(found.source, CodeSource::Text);
    }
}
