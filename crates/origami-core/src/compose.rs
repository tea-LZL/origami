//! Message composition: build RFC 822 from UI drafts via mail-builder.
//!
//! Rich HTML from the TipTap composer becomes a multipart/alternative
//! message with a derived plain-text part.

use base64::Engine;
use mail_builder::headers::address::Address;
use serde::Deserialize;

use crate::{Error, Result};

/// Matches the composer's inline-image limit (`ui/src/lib/inlineImage.ts`).
const MAX_INLINE_CID_BYTES: usize = 5 * 1024 * 1024;

/// A draft coming from the composer UI.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub from_name: Option<String>,
    pub from_addr: String,
    pub to: Vec<String>,
    #[serde(default)]
    pub cc: Vec<String>,
    #[serde(default)]
    pub bcc: Vec<String>,
    pub subject: String,
    /// Rich HTML body from TipTap.
    pub html: String,
    /// Optional explicit plain-text alternative; derived from `html`
    /// when absent.
    pub text: Option<String>,
    /// RFC 5322 threading headers for replies.
    #[serde(default)]
    pub in_reply_to: Option<String>,
    #[serde(default)]
    pub references: Vec<String>,
    #[serde(default)]
    pub attachments: Vec<DraftAttachment>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftAttachment {
    pub name: String,
    pub mime: String,
    pub data_base64: String,
    /// Content-ID for inline embedded images referenced by `cid:` in the HTML.
    #[serde(default)]
    pub content_id: Option<String>,
}

/// A server-side draft converted into composer fields.
#[derive(Debug, Clone)]
pub struct AdoptedDraft {
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: String,
    pub body: String,
    /// The body is plain text (no usable HTML part).
    pub plain: bool,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    pub attachments: Vec<AdoptedDraftAttachment>,
}

#[derive(Debug, Clone)]
pub struct AdoptedDraftAttachment {
    pub name: String,
    pub mime: String,
    pub size: usize,
    pub data_base64: String,
}

/// Convert a parsed server draft into composer fields. The envelope supplies
/// the recipients and subject; the raw message supplies the body, Bcc header,
/// threading, and attachment bytes, so the UI never rebuilds MIME.
pub fn adopt_from_message(
    raw: &[u8],
    parsed: &crate::message::ParsedMessage,
    to: Vec<String>,
    subject: String,
) -> AdoptedDraft {
    // `ParsedMessage.html` also carries mail-parser's text-to-HTML fallback,
    // so only trust it when a real text/html part exists.
    let real_html = parsed.parts.iter().any(|part| part.html);
    let html = parsed
        .html
        .as_deref()
        .filter(|_| real_html)
        .filter(|body| !body.trim().is_empty());
    let (mut body, plain) = match html {
        Some(html) => (html.to_string(), false),
        None => (parsed.text.clone().unwrap_or_default(), true),
    };
    // Inline any part referenced by `cid:` in the HTML, whether or not the
    // sender marked it Content-Disposition: inline. The composer carries
    // images as data URLs, and only parts up to the app's inline-image cap.
    let mut inlined = std::collections::HashSet::new();
    if !plain {
        let lower = body.to_ascii_lowercase();
        for attachment in &parsed.attachments {
            let Some(cid) = attachment.cid.as_deref() else {
                continue;
            };
            let cid = cid.trim().trim_start_matches('<').trim_end_matches('>');
            if cid.is_empty() {
                continue;
            }
            let cid = cid.to_ascii_lowercase();
            if !lower.contains(&format!("cid:{cid}")) {
                continue;
            }
            let bytes = crate::message::attachment_bytes_at_path(raw, &attachment.part_path)
                .or_else(|| crate::message::attachment_bytes(raw, attachment.index));
            let Some(bytes) = bytes else {
                continue;
            };
            if bytes.len() > MAX_INLINE_CID_BYTES {
                continue;
            }
            let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
            let url = format!("data:{};base64,{data}", attachment.mime);
            body = replace_cid_reference(&body, &cid, &url);
            inlined.insert(attachment.index);
        }
    }
    let mut attachments = Vec::new();
    for attachment in parsed
        .attachments
        .iter()
        .filter(|item| !inlined.contains(&item.index))
    {
        let bytes = crate::message::attachment_bytes_at_path(raw, &attachment.part_path)
            .or_else(|| crate::message::attachment_bytes(raw, attachment.index));
        let Some(bytes) = bytes else {
            continue;
        };
        let name = attachment
            .name
            .clone()
            .unwrap_or_else(|| format!("attachment-{}", attachment.index));
        attachments.push(AdoptedDraftAttachment {
            name,
            mime: attachment.mime.clone(),
            size: bytes.len(),
            data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        });
    }
    AdoptedDraft {
        to,
        cc: parsed
            .headers
            .cc
            .iter()
            .map(|address| address.addr.clone())
            .collect(),
        bcc: parsed
            .headers
            .bcc
            .iter()
            .map(|address| address.addr.clone())
            .collect(),
        subject,
        body,
        plain,
        in_reply_to: parsed.headers.in_reply_to.first().cloned(),
        references: parsed.headers.references.clone(),
        attachments,
    }
}

/// Replace every `cid:<id>` reference with a data URL. Matching is
/// case-insensitive because MIME Content-IDs are not case-sensitive.
fn replace_cid_reference(html: &str, cid: &str, url: &str) -> String {
    let needle = format!("cid:{cid}");
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() + url.len());
    let mut cursor = 0;
    while let Some(offset) = lower[cursor..].find(&needle) {
        let start = cursor + offset;
        out.push_str(&html[cursor..start]);
        out.push_str(url);
        cursor = start + needle.len();
    }
    out.push_str(&html[cursor..]);
    out
}

/// Build a raw RFC 822 message from a draft.
pub fn build_message(draft: &Draft) -> Result<Vec<u8>> {
    build_message_inner(draft, true, None)
}

/// Build a Drafts-mailbox message; incomplete drafts may omit recipients.
pub fn build_draft_message(draft: &Draft) -> Result<Vec<u8>> {
    build_message_inner(draft, false, None)
}

/// Build a Drafts-mailbox message with a caller-chosen Message-ID so a
/// non-UIDPLUS append can be reconciled back to the exact uploaded draft.
pub fn build_draft_message_with_id(draft: &Draft, message_id: &str) -> Result<Vec<u8>> {
    build_message_inner(draft, false, Some(message_id))
}

fn build_message_inner(
    draft: &Draft,
    require_recipients: bool,
    message_id: Option<&str>,
) -> Result<Vec<u8>> {
    if require_recipients && draft.to.is_empty() && draft.cc.is_empty() && draft.bcc.is_empty() {
        return Err(Error::Backend("draft has no recipients".into()));
    }
    let text = draft
        .text
        .clone()
        .unwrap_or_else(|| html_to_text(&draft.html));

    let mut builder = mail_builder::MessageBuilder::new();
    if let Some(message_id) = message_id {
        builder = builder.message_id(message_id);
    }
    builder = match &draft.from_name {
        Some(name) => builder.from((name.as_str(), draft.from_addr.as_str())),
        None => builder.from(draft.from_addr.as_str()),
    };
    if !draft.to.is_empty() {
        builder = builder.to(address_list(&draft.to));
    }
    if !draft.cc.is_empty() {
        builder = builder.cc(address_list(&draft.cc));
    }
    if !draft.bcc.is_empty() {
        builder = builder.bcc(address_list(&draft.bcc));
    }
    if let Some(in_reply_to) = &draft.in_reply_to {
        if !in_reply_to.trim().is_empty() {
            builder = builder.in_reply_to(in_reply_to.clone());
        }
    }
    if !draft.references.is_empty() {
        builder = builder.references(draft.references.clone());
    }
    builder = builder.subject(&draft.subject);
    builder = builder.text_body(text);
    if !draft.html.trim().is_empty() {
        builder = builder.html_body(&draft.html);
    }
    for attachment in &draft.attachments {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&attachment.data_base64)
            .map_err(|error| Error::Backend(format!("invalid attachment data: {error}")))?;
        let content_id = attachment
            .content_id
            .as_deref()
            .map(|cid| {
                cid.trim()
                    .trim_start_matches("cid:")
                    .trim_matches(['<', '>'])
            })
            .filter(|cid| !cid.is_empty());
        builder = match content_id {
            Some(cid) => builder.inline(attachment.mime.as_str(), cid, bytes),
            None => builder.attachment(attachment.mime.as_str(), attachment.name.as_str(), bytes),
        };
    }

    builder
        .write_to_vec()
        .map_err(|e| Error::Backend(format!("cannot build message: {e}")))
}

/// Build an address list. Passing a joined string would serialize as one
/// angle-addr (`<a@x, b@y>`), so the SMTP envelope would treat both as a
/// single recipient.
fn address_list(addresses: &[String]) -> Address<'_> {
    Address::new_list(
        addresses
            .iter()
            .map(|address| Address::from(address.as_str()))
            .collect(),
    )
}

/// Derive a plain-text alternative from composer HTML (naive tag strip;
/// block elements become line breaks).
fn html_to_text(html: &str) -> String {
    mail_parser::decoders::html::html_to_text(html)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_text_only_when_html_empty() {
        let draft = Draft {
            from_name: None,
            from_addr: "me@example.org".into(),
            to: vec!["you@example.org".into()],
            cc: vec![],
            bcc: vec![],
            subject: "plain".into(),
            html: String::new(),
            text: Some("just text".into()),
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };

        let raw = String::from_utf8(build_message(&draft).unwrap()).unwrap();

        assert!(raw.contains("just text"));
        assert!(!raw.contains("multipart/alternative"));
        assert!(!raw.to_lowercase().contains("text/html"));
    }

    #[test]
    fn builds_multipart_alternative() {
        let draft = Draft {
            from_name: Some("Alice".to_string()),
            from_addr: "alice@example.org".to_string(),
            to: vec!["bob@example.net".to_string()],
            cc: vec![],
            bcc: vec![],
            subject: "Hello".to_string(),
            html: "<p>Hi <b>there</b></p>".to_string(),
            text: None,
            in_reply_to: None,
            references: vec![],
            attachments: vec![DraftAttachment {
                name: "note.txt".to_string(),
                mime: "text/plain".to_string(),
                data_base64: base64::engine::general_purpose::STANDARD.encode(b"attachment"),
                content_id: None,
            }],
        };
        let raw = build_message(&draft).unwrap();
        let parsed = mail_parser::MessageParser::default().parse(&raw).unwrap();
        assert_eq!(
            parsed
                .from()
                .and_then(|address| address.first())
                .and_then(|address| address.address.as_deref()),
            Some("alice@example.org")
        );
        assert_eq!(
            parsed
                .to()
                .and_then(|address| address.first())
                .and_then(|address| address.address.as_deref()),
            Some("bob@example.net")
        );
        assert_eq!(parsed.subject(), Some("Hello"));
        assert_eq!(parsed.attachments().count(), 1);
        let text = String::from_utf8(raw).unwrap();
        assert!(text.contains("multipart/alternative"));
    }

    #[test]
    fn serializes_each_recipient_as_its_own_address() {
        let draft = Draft {
            from_name: None,
            from_addr: "me@example.org".into(),
            to: vec![
                "IndividualCRS@fnb.co.za".into(),
                "nightw227@gmail.com".into(),
            ],
            cc: vec!["cc@example.net".into()],
            bcc: vec!["bcc@example.net".into()],
            subject: "verify".into(),
            html: "<p>hi</p>".into(),
            text: None,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };

        let raw = build_message(&draft).unwrap();
        let raw_text = String::from_utf8_lossy(&raw);

        // Joining with ", " would serialize one angle-addr containing both
        // addresses and break the SMTP envelope.
        assert!(raw_text.contains("To: <IndividualCRS@fnb.co.za>, <nightw227@gmail.com>"));
        assert!(!raw_text.contains("<IndividualCRS@fnb.co.za, nightw227@gmail.com>"));

        let parsed = mail_parser::MessageParser::default().parse(&raw).unwrap();
        let listed = |address: Option<&mail_parser::Address<'_>>| -> Vec<String> {
            match address {
                Some(mail_parser::Address::List(list)) => list
                    .iter()
                    .filter_map(|item| item.address.as_deref().map(str::to_owned))
                    .collect(),
                _ => Vec::new(),
            }
        };
        assert_eq!(
            listed(parsed.to()),
            ["IndividualCRS@fnb.co.za", "nightw227@gmail.com"]
        );
        assert_eq!(listed(parsed.cc()), ["cc@example.net"]);
        assert_eq!(listed(parsed.bcc()), ["bcc@example.net"]);
    }

    #[test]
    fn rejects_empty_recipients() {
        let draft = Draft {
            from_name: None,
            from_addr: "a@example.org".to_string(),
            to: vec![],
            cc: vec![],
            bcc: vec![],
            subject: String::new(),
            html: String::new(),
            text: None,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        assert!(build_message(&draft).is_err());
    }

    #[test]
    fn preserves_reply_thread_headers() {
        let draft = Draft {
            from_name: None,
            from_addr: "a@example.org".to_string(),
            to: vec!["b@example.org".to_string()],
            cc: vec![],
            bcc: vec![],
            subject: "Re: hello".to_string(),
            html: "<p>reply</p>".to_string(),
            text: None,
            in_reply_to: Some("parent@example.org".to_string()),
            references: vec![
                "root@example.org".to_string(),
                "parent@example.org".to_string(),
            ],
            attachments: vec![],
        };
        let raw = String::from_utf8(build_message(&draft).unwrap()).unwrap();
        assert!(raw.contains("In-Reply-To: <parent@example.org>"));
        assert!(raw.contains("References: <root@example.org> <parent@example.org>"));
    }

    #[test]
    fn adopts_a_server_draft_with_bcc_and_attachment() {
        let raw = b"From: me@example.org\r\n\
To: a@example.org\r\n\
Cc: c@example.org\r\n\
Bcc: b@example.org\r\n\
Subject: Draft\r\n\
In-Reply-To: <orig@example.org>\r\n\
References: <root@example.org> <orig@example.org>\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"X\"\r\n\
\r\n\
--X\r\n\
Content-Type: multipart/alternative; boundary=\"Y\"\r\n\
\r\n\
--Y\r\n\
Content-Type: text/plain\r\n\
\r\n\
plain body\r\n\
--Y\r\n\
Content-Type: text/html\r\n\
\r\n\
<p>html body</p>\r\n\
--Y--\r\n\
--X\r\n\
Content-Type: application/pdf; name=\"file.pdf\"\r\n\
Content-Disposition: attachment; filename=\"file.pdf\"\r\n\
\r\n\
PDFDATA\r\n\
--X--\r\n";
        let parsed = crate::message::parse(raw).expect("parse draft");
        let adopted = adopt_from_message(
            raw,
            &parsed,
            vec!["a@example.org".to_string()],
            "Draft".to_string(),
        );

        assert_eq!(adopted.to, ["a@example.org"]);
        assert_eq!(adopted.cc, ["c@example.org"]);
        assert_eq!(adopted.bcc, ["b@example.org"]);
        assert_eq!(adopted.body, "<p>html body</p>");
        assert!(!adopted.plain);
        assert_eq!(adopted.in_reply_to.as_deref(), Some("orig@example.org"));
        assert_eq!(adopted.references, ["root@example.org", "orig@example.org"]);
        assert_eq!(adopted.attachments.len(), 1);
        assert_eq!(adopted.attachments[0].name, "file.pdf");
        assert_eq!(adopted.attachments[0].mime, "application/pdf");
        assert_eq!(adopted.attachments[0].size, 7);
    }

    #[test]
    fn cid_references_are_replaced_case_insensitively() {
        let html = r#"<img src="CID:Logo@Example.com"><img src="cid:other@example.com">"#;
        let replaced =
            replace_cid_reference(html, "logo@example.com", "data:image/png;base64,AA==");

        assert!(replaced.contains(r#"src="data:image/png;base64,AA==""#));
        assert_eq!(replaced.matches("data:image/png;base64,AA==").count(), 1);
        assert!(replaced.contains("cid:other@example.com"));
        assert!(!replaced
            .to_ascii_lowercase()
            .contains("cid:logo@example.com"));
    }

    #[test]
    fn builds_inline_attachment_with_content_id_for_cid_embed() {
        let draft = Draft {
            from_name: None,
            from_addr: "me@example.org".into(),
            to: vec!["you@example.org".into()],
            cc: vec![],
            bcc: vec![],
            subject: "inline".into(),
            html: r#"<p>Hello <img src="cid:logo@example.org"></p>"#.into(),
            text: None,
            in_reply_to: None,
            references: vec![],
            attachments: vec![DraftAttachment {
                name: "logo.png".to_string(),
                mime: "image/png".to_string(),
                data_base64: base64::engine::general_purpose::STANDARD.encode(b"image-bytes"),
                content_id: Some("logo@example.org".to_string()),
            }],
        };

        let raw = String::from_utf8(build_message(&draft).unwrap()).unwrap();
        assert!(raw.contains("Content-ID: <logo@example.org>"));
        assert!(raw.contains("Content-Disposition: inline"));
        assert!(raw.contains(r#"src="cid:logo@example.org""#));
        assert!(!raw.contains("Content-Disposition: attachment"));
    }

    #[test]
    fn adopts_a_plain_text_draft_as_plain() {
        let raw = b"From: me@example.org\r\nSubject: Plain\r\n\r\nHello\r\nsecond line\r\n";
        let parsed = crate::message::parse(raw).expect("parse plain draft");
        let adopted = adopt_from_message(raw, &parsed, Vec::new(), "Plain".to_string());

        assert!(adopted.plain);
        assert!(adopted.body.contains("Hello"));
        assert!(adopted.body.contains("second line"));
        assert!(!adopted.body.contains("<html>"));
    }

    #[test]
    fn inlines_a_cid_part_without_content_disposition() {
        let raw = b"From: me@example.org\r\nSubject: Related\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/related; boundary=\"R\"\r\n\
\r\n\
--R\r\n\
Content-Type: text/html\r\n\
\r\n\
<p>Logo <img src=\"cid:logo@example.org\"></p>\r\n\
--R\r\n\
Content-Type: image/png\r\n\
Content-Transfer-Encoding: base64\r\n\
Content-ID: <logo@example.org>\r\n\
\r\n\
aGVsbG8=\r\n\
--R--\r\n";
        let parsed = crate::message::parse(raw).expect("parse related draft");
        let adopted = adopt_from_message(raw, &parsed, Vec::new(), "Related".to_string());

        assert!(adopted.body.contains("data:image/png;base64,aGVsbG8="));
        assert!(!adopted.body.contains("cid:logo@example.org"));
        assert!(adopted.attachments.is_empty());
    }

    #[test]
    fn draft_message_can_carry_a_stable_unique_message_id() {
        let draft = Draft {
            from_name: Some("Me".into()),
            from_addr: "me@example.org".into(),
            to: vec!["you@example.org".into()],
            cc: vec![],
            bcc: vec![],
            subject: "draft id".into(),
            html: "<p>body</p>".into(),
            text: None,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        let raw = build_draft_message_with_id(&draft, "origami-draft-1@origami.local").unwrap();
        let text = String::from_utf8_lossy(&raw);
        assert!(text.contains("Message-ID: <origami-draft-1@origami.local>"));
    }
}
