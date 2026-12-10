//! SMTP sender over pimalaya's `io-smtp` (see ADR-0002).
//!
//! `send_message` derives the RFC 5321 envelope from the message headers
//! (From: → MAIL FROM; To:/Cc:/Bcc: → RCPT TO), the same approach as
//! himalaya's `src/smtp/backend.rs`.

use std::borrow::Cow;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use io_smtp::client::SmtpClientStd;
use io_smtp::rfc5321::{
    SmtpDomain, SmtpEhloDomain, SmtpForwardPath, SmtpLocalPart, SmtpMailbox, SmtpReversePath,
};
use mail_parser::MessageParser;
use pimalaya_stream::sasl::{Sasl, SaslLogin, SaslOauthbearer, SaslPlain, SaslXoauth2};
use secrecy::SecretString;
use url::Url;

use crate::backend::SmtpSender;
use crate::config::{AuthMechanism, SmtpConfig};
use crate::{Error, Result};

/// SMTP implementation of [`SmtpSender`]. Cheap to clone (shared session).
#[derive(Clone)]
pub struct OrigamiSmtp {
    client: Arc<Mutex<SmtpClientStd>>,
}

impl OrigamiSmtp {
    /// Connect (TCP/TLS/STARTTLS + greeting + EHLO + SASL).
    pub async fn connect(config: &SmtpConfig) -> Result<Self> {
        let config = config.clone();
        let client = tokio::task::spawn_blocking(move || connect_blocking(&config))
            .await
            .map_err(|e| Error::Backend(format!("task join error: {e}")))??;
        Ok(Self {
            client: Arc::new(Mutex::new(client)),
        })
    }
}

#[async_trait]
impl SmtpSender for OrigamiSmtp {
    async fn send_message(&self, raw: &[u8]) -> Result<()> {
        let (reverse, forwards) = derive_envelope(raw)?;
        // Blind recipients belong in the SMTP envelope (RCPT TO) but not in
        // the transmitted headers (RFC 5322 §3.6.3). The copy kept in Sent is
        // appended from the original raw and still records the Bcc list.
        let message = strip_bcc_header(raw);
        let client = Arc::clone(&self.client);
        tokio::task::spawn_blocking(move || {
            let mut client = client
                .lock()
                .map_err(|_| Error::Backend("SMTP session lock poisoned".into()))?;
            client
                .send(reverse, forwards, message)
                .map_err(|e| Error::Backend(e.to_string()))
        })
        .await
        .map_err(|e| Error::Backend(format!("task join error: {e}")))?
    }
}

fn connect_blocking(config: &SmtpConfig) -> Result<SmtpClientStd> {
    let scheme = if config.tls { "smtps" } else { "smtp" };
    let default_port = if config.tls {
        465
    } else if config.starttls {
        587
    } else {
        25
    };
    let port = config.port.unwrap_or(default_port);
    let url = Url::parse(&format!("{scheme}://{}:{port}", config.host))
        .map_err(|e| Error::Config(format!("invalid SMTP server URL: {e}")))?;
    let tls = pimalaya_stream::tls::Tls::default();
    let sasl = build_sasl(config, &url)?;
    // EHLO identity: address-literal, same as himalaya (no FQDN guessing).
    let domain: SmtpEhloDomain<'static> = Ipv4Addr::LOCALHOST.into();

    SmtpClientStd::connect(&url, &tls, config.starttls, domain, sasl)
        .map_err(|e| Error::Backend(e.to_string()))
}

fn build_sasl(config: &SmtpConfig, url: &Url) -> Result<Option<Sasl>> {
    let username = config.username.clone();
    let secret = config
        .secret
        .as_ref()
        .ok_or_else(|| Error::Config(format!("no secret configured for {}", config.host)))?
        .resolve()?;
    let secret = SecretString::from(secret);

    let sasl = match config.auth {
        AuthMechanism::Login => SaslLogin {
            username,
            password: secret,
        }
        .into(),
        AuthMechanism::Plain => SaslPlain {
            authzid: None,
            authcid: username,
            passwd: secret,
        }
        .into(),
        AuthMechanism::Xoauth2 => SaslXoauth2 {
            username,
            token: secret,
        }
        .into(),
        AuthMechanism::Oauthbearer => SaslOauthbearer {
            username,
            host: url.host_str().unwrap_or_default().to_string(),
            port: url.port().unwrap_or(465),
            token: secret,
        }
        .into(),
    };
    Ok(Some(sasl))
}

/// Remove every `Bcc:` header line and its folded continuations from the
/// header block, leaving the body untouched (RFC 5322 §3.6.3).
///
/// A Bcc-only message keeps one empty `Bcc:` header: the grammar allows
/// `"Bcc:" [address-list / CFWS]`, and it tells recipients that blind copies
/// were sent without revealing them. Messages with a `To:` or `Cc:` drop the
/// header entirely.
fn strip_bcc_header(raw: &[u8]) -> Vec<u8> {
    let keep_empty_bcc = !header_block_has_destination(raw);
    let mut out = Vec::with_capacity(raw.len());
    let mut offset = 0;
    let mut skipping = false;
    let mut wrote_empty_bcc = false;
    while offset < raw.len() {
        let Some(line_end) = find_crlf(raw, offset) else {
            if !skipping {
                out.extend_from_slice(&raw[offset..]);
            }
            break;
        };
        let line = &raw[offset..line_end];
        if line.is_empty() {
            // Blank line ends the header block; copy the rest verbatim.
            out.extend_from_slice(&raw[offset..]);
            break;
        }
        let folded = line.first().is_some_and(|b| *b == b' ' || *b == b'\t');
        if skipping {
            if folded {
                offset = line_end + 2;
                continue;
            }
            skipping = false;
        }
        if !folded && starts_with_field(line, b"bcc:") {
            skipping = true;
            if keep_empty_bcc && !wrote_empty_bcc {
                out.extend_from_slice(b"Bcc:\r\n");
                wrote_empty_bcc = true;
            }
            offset = line_end + 2;
            continue;
        }
        out.extend_from_slice(line);
        out.extend_from_slice(b"\r\n");
        offset = line_end + 2;
    }
    out
}

/// Whether the header block already carries a `To:` or `Cc:` destination.
fn header_block_has_destination(raw: &[u8]) -> bool {
    let mut offset = 0;
    while offset < raw.len() {
        let Some(line_end) = find_crlf(raw, offset) else {
            break;
        };
        let line = &raw[offset..line_end];
        if line.is_empty() {
            break;
        }
        let folded = line.first().is_some_and(|b| *b == b' ' || *b == b'\t');
        if !folded && (starts_with_field(line, b"to:") || starts_with_field(line, b"cc:")) {
            return true;
        }
        offset = line_end + 2;
    }
    false
}

fn starts_with_field(line: &[u8], name: &[u8]) -> bool {
    line.len() >= name.len() && line[..name.len()].eq_ignore_ascii_case(name)
}

fn find_crlf(raw: &[u8], from: usize) -> Option<usize> {
    raw.get(from..)?
        .windows(2)
        .position(|window| window == b"\r\n")
        .map(|position| from + position)
}

/// Derive the RFC 5321 envelope from RFC 5322 headers.
fn derive_envelope(
    raw: &[u8],
) -> Result<(SmtpReversePath<'static>, Vec<SmtpForwardPath<'static>>)> {
    let parsed = MessageParser::default()
        .parse_headers(raw)
        .ok_or_else(|| Error::Backend("cannot parse message headers".into()))?;

    let from = collect_addresses(parsed.from())
        .into_iter()
        .next()
        .ok_or_else(|| Error::Backend("no `From:` header in message".into()))?;
    let reverse = SmtpReversePath::SmtpMailbox(parse_mailbox(&from)?);

    let mut forwards = Vec::new();
    for group in [parsed.to(), parsed.cc(), parsed.bcc()] {
        for address in collect_addresses(group) {
            forwards.push(SmtpForwardPath(parse_mailbox(&address)?));
        }
    }
    if forwards.is_empty() {
        return Err(Error::Backend("no recipients in message".into()));
    }
    Ok((reverse, forwards))
}

fn collect_addresses(address: Option<&mail_parser::Address<'_>>) -> Vec<String> {
    let Some(address) = address else {
        return Vec::new();
    };
    let mut out = Vec::new();
    match address {
        mail_parser::Address::List(list) => {
            for addr in list.iter() {
                if let Some(a) = &addr.address {
                    out.push(a.to_string());
                }
            }
        }
        mail_parser::Address::Group(groups) => {
            for group in groups.iter() {
                for addr in group.addresses.iter() {
                    if let Some(a) = &addr.address {
                        out.push(a.to_string());
                    }
                }
            }
        }
    }
    out
}

fn parse_mailbox(address: &str) -> Result<SmtpMailbox<'static>> {
    let (local, domain) = address
        .rsplit_once('@')
        .ok_or_else(|| Error::Backend(format!("invalid address `{address}`")))?;
    Ok(SmtpMailbox {
        local_part: SmtpLocalPart(Cow::Owned(local.to_string())),
        domain: SmtpEhloDomain::SmtpDomain(SmtpDomain(Cow::Owned(domain.to_string()))),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compose::{build_message, Draft};

    #[test]
    fn built_message_yields_one_forward_path_per_recipient() {
        let draft = Draft {
            from_name: None,
            from_addr: "me@example.org".into(),
            to: vec![
                "IndividualCRS@fnb.co.za".into(),
                "nightw227@gmail.com".into(),
            ],
            cc: vec!["cc@example.net".into()],
            bcc: vec![],
            subject: "verify".into(),
            html: "<p>hi</p>".into(),
            text: None,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        let raw = build_message(&draft).unwrap();

        let (_, forwards) = derive_envelope(&raw).unwrap();

        let locals: Vec<_> = forwards
            .iter()
            .map(|forward| forward.0.local_part.0.as_ref())
            .collect();
        assert_eq!(locals, ["IndividualCRS", "nightw227", "cc"]);
    }

    #[test]
    fn bcc_header_and_folded_continuations_are_removed() {
        let raw = b"From: me@example.org\r\nTo: you@example.net\r\nBcc: hidden@example.com,\r\n other@example.com\r\nSubject: hi\r\n\r\nbody\r\n";
        let wire = String::from_utf8(strip_bcc_header(raw)).unwrap();
        assert!(!wire.to_ascii_lowercase().contains("bcc:"));
        assert!(!wire.contains("hidden@example.com"));
        assert!(!wire.contains("other@example.com"));
        assert!(wire.starts_with("From: me@example.org\r\nTo: you@example.net\r\n"));
        assert!(wire.ends_with("Subject: hi\r\n\r\nbody\r\n"));
    }

    #[test]
    fn messages_without_bcc_are_unchanged() {
        let raw = b"From: me@example.org\r\nTo: you@example.net\r\n\r\nbody";
        assert_eq!(strip_bcc_header(raw), raw);
    }

    #[test]
    fn bcc_only_message_keeps_one_empty_bcc_header() {
        let raw = b"From: me@example.org\r\nBcc: hidden@example.com\r\nSubject: hi\r\n\r\nbody";
        let wire = String::from_utf8(strip_bcc_header(raw)).unwrap();
        assert_eq!(
            wire,
            "From: me@example.org\r\nBcc:\r\nSubject: hi\r\n\r\nbody"
        );
    }

    #[test]
    fn bcc_only_draft_routes_recipient_and_hides_the_address() {
        let draft = Draft {
            from_name: None,
            from_addr: "me@example.org".into(),
            to: vec![],
            cc: vec![],
            bcc: vec!["hidden@example.com".into()],
            subject: "quiet".into(),
            html: "<p>hi</p>".into(),
            text: None,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        let raw = build_message(&draft).unwrap();

        let (_, forwards) = derive_envelope(&raw).unwrap();
        assert_eq!(forwards.len(), 1);

        let wire = String::from_utf8(strip_bcc_header(&raw)).unwrap();
        assert!(!wire.contains("hidden@example.com"));
        assert!(wire.lines().any(|line| line == "Bcc:"));
        assert!(!wire
            .lines()
            .any(|line| line.starts_with("Bcc: ") || line.starts_with("Bcc: <")));
    }

    #[test]
    fn bcc_recipients_stay_in_the_envelope_but_not_the_wire_headers() {
        let draft = Draft {
            from_name: None,
            from_addr: "me@example.org".into(),
            to: vec!["you@example.net".into()],
            cc: vec![],
            bcc: vec!["hidden@example.com".into()],
            subject: "quiet copy".into(),
            html: "<p>hi</p>".into(),
            text: None,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        let raw = build_message(&draft).unwrap();

        let (_, forwards) = derive_envelope(&raw).unwrap();
        let locals: Vec<_> = forwards
            .iter()
            .map(|forward| forward.0.local_part.0.as_ref())
            .collect();
        assert_eq!(locals, ["you", "hidden"]);

        let wire = String::from_utf8(strip_bcc_header(&raw)).unwrap();
        assert!(!wire.to_ascii_lowercase().contains("bcc:"));
        assert!(!wire.contains("hidden@example.com"));
    }
}
