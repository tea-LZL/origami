//! Local security analysis: remote-content tracker classification,
//! tracking-parameter link cleaning, and per-message stats used by the
//! Security Center panel. Pure, network-free helpers so they are cheap
//! to call when a message is opened and easy to unit test.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSecurityAnalysis {
    pub trackers_blocked: u32,
    pub links_cleaned: u32,
    pub tracker_urls: Vec<String>,
    pub cleaned_urls: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSecurityStats {
    pub account_db_id: String,
    pub name: String,
    pub email: String,
    pub trackers_blocked: u64,
    pub links_cleaned: u64,
    pub messages_opened: u64,
}

/// Well-known email marketing / open-tracking hosts, mapped to the
/// human-readable provider shown in the message details view.
const TRACKER_DOMAINS: &[(&str, &str)] = &[
    ("list-manage.com", "Mailchimp"),
    ("mailchimp.com", "Mailchimp"),
    ("mandrillapp.com", "Mailchimp"),
    ("mc.sendgrid.net", "SendGrid"),
    ("sendgrid.net", "SendGrid"),
    ("hubspot.com", "HubSpot"),
    ("hubspotlinks.com", "HubSpot"),
    ("hubspotemail.net", "HubSpot"),
    ("exacttarget.com", "Salesforce Marketing Cloud"),
    ("marketingcloudapps.com", "Salesforce Marketing Cloud"),
    ("pardot.com", "Salesforce"),
    ("klaviyo.com", "Klaviyo"),
    ("braze.com", "Braze"),
    ("appboy.com", "Braze"),
    ("customer.io", "Customer.io"),
    ("mailgun.org", "Mailgun"),
    ("mailgun.net", "Mailgun"),
    ("postmarkapp.com", "Postmark"),
    ("amazonses.com", "Amazon SES"),
    ("awstrack.me", "Amazon SES"),
    ("constantcontact.com", "Constant Contact"),
    ("createsend.com", "Campaign Monitor"),
    ("cmail19.com", "Campaign Monitor"),
    ("cmail20.com", "Campaign Monitor"),
    ("activecampaign.com", "ActiveCampaign"),
    ("activehosted.com", "ActiveCampaign"),
    ("convertkit.com", "ConvertKit"),
    ("convertkit-mail.com", "ConvertKit"),
    ("mailerlite.com", "MailerLite"),
    ("mlsend.com", "MailerLite"),
    ("mailjet.com", "Mailjet"),
    ("mailjet.net", "Mailjet"),
    ("sparkpostmail.com", "SparkPost"),
    ("sendinblue.com", "Brevo"),
    ("brevo.com", "Brevo"),
    ("iterable.com", "Iterable"),
    ("mailtrack.io", "Mailtrack"),
    ("readnotify.com", "ReadNotify"),
    ("bananatag.com", "BananaTag"),
    ("yesware.com", "Yesware"),
    ("mixmax.com", "Mixmax"),
    ("email.mg.substack.com", "Substack"),
    ("open.substack.com", "Substack"),
];

const TRACKER_PATH_MARKERS: &[&str] = &[
    "/track/open",
    "/track/pixel",
    "/tracking/open",
    "/wf/open",
    "/trk/open",
    "/email/open",
    "/email/pixel",
    "/external/track",
    "/open.php",
    "/pixel.php",
    "/pixel.gif",
    "/open.gif",
    "/track.gif",
    "/tracking.gif",
    "/spacer.gif",
    "/1x1.gif",
    "/t.gif",
    "/o.gif",
    "/beacon",
];

fn known_provider(host: &str) -> Option<&'static str> {
    TRACKER_DOMAINS.iter().find_map(|(domain, provider)| {
        if host == *domain || host.ends_with(&format!(".{domain}")) {
            Some(*provider)
        } else {
            None
        }
    })
}

/// Classify a remote URL as a tracker. Returns the provider label when
/// the URL matches a known tracking host or a tracking-pixel path.
pub fn classify_tracker_url(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if let Some(provider) = known_provider(&host) {
        return Some(provider.to_string());
    }
    let path = url.path().to_ascii_lowercase();
    if TRACKER_PATH_MARKERS
        .iter()
        .any(|marker| path_has_marker(&path, marker))
    {
        return Some("Tracking pixel".to_string());
    }
    None
}

/// Match a tracker path marker at a segment/extension boundary so legitimate
/// assets like `/email/opencode-logotype.png` do not match `/email/open`.
fn path_has_marker(path: &str, marker: &str) -> bool {
    path.match_indices(marker).any(|(index, _)| {
        let end = index + marker.len();
        matches!(path[end..].chars().next(), None | Some('/') | Some('.'))
    })
}

fn is_remote_url(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("//")
}

fn normalize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("//") {
        format!("https://{rest}")
    } else {
        trimmed.to_string()
    }
}

fn decode_entities(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
}

fn parse_attrs(input: &str) -> Vec<(String, String)> {
    let bytes = input.as_bytes();
    let mut attrs = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b'/' {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let name = input[name_start..i].to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = String::new();
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let start = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                value = decode_entities(&input[start..i]);
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                let start = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                value = decode_entities(&input[start..i]);
            }
        }
        attrs.push((name, value));
    }
    attrs
}

fn attr<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn dimension_is_pixel(value: &str) -> bool {
    let first = value
        .trim()
        .split(|c: char| !c.is_ascii_digit() && c != '.')
        .next()
        .unwrap_or("");
    first.parse::<f32>().map(|n| n <= 1.0).unwrap_or(false)
}

fn style_looks_hidden(style: &str) -> bool {
    let lower = style.to_ascii_lowercase().replace(' ', "");
    lower.contains("display:none")
        || lower.contains("visibility:hidden")
        || lower.contains("opacity:0")
        || lower.contains("max-height:0")
        || lower.contains("width:1px")
        || lower.contains("height:1px")
        || lower.contains("width:0")
        || lower.contains("height:0")
}

fn is_hidden_image(attrs: &[(String, String)]) -> bool {
    let width_pixel = attr(attrs, "width")
        .map(dimension_is_pixel)
        .unwrap_or(false);
    let height_pixel = attr(attrs, "height")
        .map(dimension_is_pixel)
        .unwrap_or(false);
    let style_hidden = attr(attrs, "style")
        .map(style_looks_hidden)
        .unwrap_or(false);
    style_hidden || (width_pixel && height_pixel)
}

fn extract_css_urls(style: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let lower = style.to_ascii_lowercase();
    let mut search_from = 0;
    while let Some(rel) = lower[search_from..].find("url(") {
        let start = search_from + rel + 4;
        let rest = &style[start..];
        let trimmed = rest.trim_start();
        let offset = start + (rest.len() - trimmed.len());
        let end_quote = trimmed.chars().next().filter(|c| *c == '\'' || *c == '"');
        let (raw, consumed) = if let Some(quote) = end_quote {
            let inner = &trimmed[1..];
            match inner.find(quote) {
                Some(pos) => (inner[..pos].to_string(), pos + 2),
                None => break,
            }
        } else {
            match trimmed.find(')') {
                Some(pos) => (trimmed[..pos].to_string(), pos + 1),
                None => break,
            }
        };
        urls.push(decode_entities(raw.trim()));
        search_from = offset + consumed;
        if search_from >= style.len() {
            break;
        }
    }
    urls
}

const TRACKING_QUERY_KEYS: &[&str] = &[
    "gclid",
    "gclsrc",
    "fbclid",
    "msclkid",
    "yclid",
    "twclid",
    "igshid",
    "s_cid",
    "mc_cid",
    "mc_eid",
    "mkt_tok",
    "_hsenc",
    "_hsmi",
    "__hssc",
    "__hstc",
    "__hsfp",
    "hsctatracking",
    "oly_enc_id",
    "oly_anon_id",
    "vero_id",
    "vero_conv",
    "__s",
    "ncid",
    "cmpid",
    "mbid",
    "rdt_cid",
];

fn is_tracking_param(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("utm_")
        || lower.starts_with("itm_")
        || lower.starts_with("int_")
        || lower.starts_with("mtm_")
        || lower.starts_with("hsa_")
        || lower.starts_with("pk_")
        || lower.starts_with("piwik_")
        || lower.starts_with("ga_")
        || lower.starts_with("elq")
        || TRACKING_QUERY_KEYS.contains(&lower.as_str())
}

/// Return the cleaned URL when it contains known tracking query
/// parameters; `None` when nothing was removed.
pub fn clean_tracking_url(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let mut removed = false;
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter_map(|(key, value)| {
            if is_tracking_param(&key) {
                removed = true;
                None
            } else {
                Some((key.into_owned(), value.into_owned()))
            }
        })
        .collect();
    if !removed {
        return None;
    }
    let mut cleaned = url;
    cleaned.set_query(None);
    if !kept.is_empty() {
        let mut pairs = cleaned.query_pairs_mut();
        for (key, value) in kept {
            pairs.append_pair(&key, &value);
        }
    }
    Some(cleaned.to_string())
}

/// Scan raw message HTML once and count unique tracker URLs and links
/// with tracking parameters removed. Cheap string scanning (no full DOM).
pub fn analyze_message_html(html: &str) -> MessageSecurityAnalysis {
    let bytes = html.as_bytes();
    let mut trackers: BTreeSet<String> = BTreeSet::new();
    let mut cleaned_links: BTreeSet<String> = BTreeSet::new();
    let mut i = 0usize;
    while i < bytes.len() {
        let Some(rel) = html[i..].find('<') else {
            break;
        };
        i += rel;
        if i + 1 >= bytes.len() {
            break;
        }
        // Skip comments, doctypes and processing instructions.
        if bytes[i + 1] == b'!' {
            if html[i..].starts_with("<!--") {
                if let Some(end) = html[i + 4..].find("-->") {
                    i = i + 4 + end + 3;
                } else {
                    break;
                }
            } else if let Some(end) = html[i..].find('>') {
                i += end + 1;
            } else {
                break;
            }
            continue;
        }
        if bytes[i + 1] == b'?' || bytes[i + 1] == b'/' {
            if let Some(end) = html[i..].find('>') {
                i += end + 1;
            } else {
                break;
            }
            continue;
        }
        // Find the closing '>' respecting quotes.
        let mut j = i + 1;
        let mut quote: Option<u8> = None;
        while j < bytes.len() {
            let c = bytes[j];
            match quote {
                Some(q) if c == q => quote = None,
                Some(_) => {}
                None if c == b'"' || c == b'\'' => quote = Some(c),
                None if c == b'>' => break,
                None => {}
            }
            j += 1;
        }
        if j >= bytes.len() {
            break;
        }
        let tag_body = &html[i + 1..j];
        i = j + 1;
        let mut name_end = 0;
        for (idx, ch) in tag_body.char_indices() {
            if ch.is_ascii_whitespace() || ch == '/' {
                name_end = idx;
                break;
            }
            name_end = idx + ch.len_utf8();
        }
        let tag = tag_body[..name_end].to_ascii_lowercase();
        if tag == "script" || tag == "style" {
            // Skip raw text content so script strings are not counted.
            let close = format!("</{tag}");
            let lower = html[i..].to_ascii_lowercase();
            if let Some(end) = lower.find(&close) {
                i += end;
            } else {
                break;
            }
            continue;
        }
        let attrs = parse_attrs(&tag_body[name_end..]);
        if tag == "img" {
            let src = attr(&attrs, "src")
                .or_else(|| attr(&attrs, "data-src"))
                .map(str::trim)
                .filter(|value| is_remote_url(value));
            if let Some(src) = src {
                let url = normalize_url(src);
                let provider = classify_tracker_url(&url);
                if provider.is_some() || is_hidden_image(&attrs) {
                    trackers.insert(url);
                }
            }
        } else if tag == "a" {
            if let Some(href) = attr(&attrs, "href").map(str::trim) {
                if is_remote_url(href) {
                    let url = normalize_url(href);
                    if clean_tracking_url(&url).is_some() {
                        cleaned_links.insert(url);
                    }
                }
            }
        }
        if let Some(style) = attr(&attrs, "style") {
            for raw in extract_css_urls(style) {
                if !is_remote_url(&raw) {
                    continue;
                }
                let url = normalize_url(&raw);
                if classify_tracker_url(&url).is_some() {
                    trackers.insert(url);
                }
            }
        }
    }
    MessageSecurityAnalysis {
        trackers_blocked: trackers.len() as u32,
        links_cleaned: cleaned_links.len() as u32,
        tracker_urls: trackers.into_iter().collect(),
        cleaned_urls: cleaned_links.into_iter().collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_known_providers_and_tracking_paths() {
        assert_eq!(
            classify_tracker_url("https://abc.list-manage.com/track/open.php?u=1").as_deref(),
            Some("Mailchimp")
        );
        assert_eq!(
            classify_tracker_url("https://email.example.com/wf/open?x=1").as_deref(),
            Some("Tracking pixel")
        );
        assert_eq!(
            classify_tracker_url("https://cdn.example.com/photo.jpg"),
            None
        );
        assert_eq!(
            classify_tracker_url("https://opencode.ai/console/email/opencode-logotype.png"),
            None
        );
        assert_eq!(
            classify_tracker_url("https://email.example.com/email/open?x=1").as_deref(),
            Some("Tracking pixel")
        );
        assert_eq!(
            classify_tracker_url("https://www.neteasegamer.com/api/external/track/mail?p=x")
                .as_deref(),
            Some("Tracking pixel")
        );
        assert_eq!(classify_tracker_url("cid:inline"), None);
    }

    #[test]
    fn analyzes_trackers_and_cleaned_links_once_per_message() {
        let html = r#"
            <p>Hello</p>
            <img src="https://abc.list-manage.com/track/open.php?u=1" width="1" height="1">
            <img src="https://cdn.example.com/logo.png" width="100" height="40">
            <img src="https://unknown.example.com/pixel.gif" width="2" height="2" style="display: none">
            <a href="https://example.com/page?utm_source=mail&fbclid=abc&id=7">Read</a>
            <a href="https://example.com/other?mc_eid=xyz">Other</a>
            <a href="https://example.com/clean?id=8">Clean</a>
            <div style="background: url('https://abc.list-manage.com/track/open.php?u=2')"></div>
        "#;
        let result = analyze_message_html(html);
        assert_eq!(result.trackers_blocked, 3);
        assert_eq!(result.links_cleaned, 2);
        assert!(result
            .tracker_urls
            .iter()
            .any(|url| url.contains("list-manage.com")));
    }

    #[test]
    fn cleans_tracking_params_and_keeps_meaningful_ones() {
        assert_eq!(
            clean_tracking_url("https://example.com/a?id=7&utm_source=x&gclid=y&fbclid=z"),
            Some("https://example.com/a?id=7".to_string())
        );
        assert_eq!(
            clean_tracking_url("https://example.com/a?utm_source=x#frag"),
            Some("https://example.com/a#frag".to_string())
        );
        assert_eq!(clean_tracking_url("https://example.com/a?id=7"), None);
        assert_eq!(
            clean_tracking_url("mailto:user@example.com?utm_source=x"),
            None
        );
    }

    #[test]
    fn counts_hidden_pixel_without_known_domain() {
        let html = r#"<img src="https://offers.example.org/open.gif" style="width:1px;height:1px;opacity:0">"#;
        let result = analyze_message_html(html);
        assert_eq!(result.trackers_blocked, 1);
        assert_eq!(result.links_cleaned, 0);
    }
}
