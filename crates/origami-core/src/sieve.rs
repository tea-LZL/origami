//! Server-side Sieve synchronisation: map the local rules to a ManageSieve
//! script, upload it under a fixed name and activate it.
//!
//! The local rule language is richer than Sieve, so the mapping is
//! conservative: a rule is either rendered completely or reported as skipped
//! with a reason. The script never touches other server scripts.

use std::collections::{HashMap, HashSet};

use io_managesieve::client::{
    ManagesieveClient, ManagesieveClientStd, ManagesieveClientStdConnectOptions,
};
use io_managesieve::rfc5804::capability::ManagesieveCapabilities;
use io_managesieve::session::ManagesieveSessionOpenOptions;
use io_sasl::login::SaslLoginCreds;
use io_sasl::mechanism::Sasl;
use io_sasl::rfc4616::plain::SaslPlainCreds;
use io_sasl::rfc7628::oauthbearer::SaslOauthbearerCreds;
use io_sasl::xoauth2::SaslXoauth2Creds;
use pimalaya_stream_04::proxy::Proxy;
use secrecy::SecretString;
use serde::Serialize;
use url::Url;

use crate::config::{AccountConfig, AuthMechanism};
use crate::model::{Mailbox, MailboxRole};
use crate::rules::{Rule, RuleAction};
use crate::{Error, Result};

/// Name of the script Origami owns on the server. Other scripts are left
/// untouched.
pub const SIEVE_SCRIPT_NAME: &str = "origami";
/// Standard ManageSieve port (RFC 5804 registers only this one).
pub const SIEVE_PORT: u16 = 4190;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SieveSyncReport {
    pub script_name: String,
    /// Enabled rules evaluated for the script.
    pub rules_total: usize,
    /// Rules rendered into the uploaded script.
    pub rules_synced: usize,
    pub skipped: Vec<SkippedRule>,
    /// Whether the server script was replaced and activated. False when no
    /// rule could be mapped, leaving the existing script untouched.
    pub uploaded: bool,
    /// Compiler warnings returned by the server, when any.
    pub warnings: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedRule {
    pub rule: String,
    pub reason: String,
}

struct GeneratedScript {
    script: String,
    rules_total: usize,
    rules_synced: usize,
    skipped: Vec<SkippedRule>,
}

struct ConditionPlan {
    tests: Vec<String>,
    needs_flags: bool,
}

struct ActionPlan {
    steps: Vec<String>,
    needs_flags: bool,
    needs_fileinto: bool,
}

struct SieveOptions {
    url: Url,
    sasl: Option<Sasl>,
    starttls: bool,
    allow_cleartext_auth: bool,
}

/// Upload the current rules as the `origami` Sieve script and activate it.
///
/// Blocking; call from `spawn_blocking`. The server compiles the script during
/// `PUTSCRIPT`, so a syntax error surfaces as an error instead of a silent
/// no-op.
pub fn sync_rules(
    account: &AccountConfig,
    rules: &[Rule],
    folders: &[Mailbox],
) -> Result<SieveSyncReport> {
    let options = options_from_account(account)?;
    let (mut client, capabilities) = connect(options)?;
    let extensions: HashSet<String> = capabilities
        .sieve()
        .into_iter()
        .map(|extension| extension.to_ascii_lowercase())
        .collect();
    let generated = render_script(rules, folders, &extensions);
    if !should_upload(&generated) {
        // Never replace an active script with one that has no rules: that
        // would silently disable server-side filtering.
        let _ = client.logout();
        return Ok(SieveSyncReport {
            script_name: SIEVE_SCRIPT_NAME.to_string(),
            rules_total: generated.rules_total,
            rules_synced: generated.rules_synced,
            skipped: generated.skipped,
            uploaded: false,
            warnings: None,
        });
    }
    let warning = client
        .put_script(
            SIEVE_SCRIPT_NAME.to_string(),
            generated.script.clone().into_bytes(),
        )
        .map_err(sieve_err)?;
    client
        .activate_script(Some(SIEVE_SCRIPT_NAME.to_string()))
        .map_err(sieve_err)?;
    let _ = client.logout();
    Ok(SieveSyncReport {
        script_name: SIEVE_SCRIPT_NAME.to_string(),
        rules_total: generated.rules_total,
        rules_synced: generated.rules_synced,
        skipped: generated.skipped,
        uploaded: true,
        warnings: warning,
    })
}

fn should_upload(generated: &GeneratedScript) -> bool {
    generated.rules_synced > 0
}

fn options_from_account(account: &AccountConfig) -> Result<SieveOptions> {
    let imap = account.imap.as_ref().ok_or_else(|| {
        Error::Config("ManageSieve sync needs the account's IMAP host and credentials".into())
    })?;
    let sieve = account.sieve.as_ref();
    let host = sieve
        .and_then(|config| config.host.clone())
        .unwrap_or_else(|| imap.host.clone());
    let port = sieve.and_then(|config| config.port).unwrap_or(SIEVE_PORT);
    let tls = sieve.and_then(|config| config.tls).unwrap_or(false);
    let starttls = if tls {
        false
    } else {
        sieve.and_then(|config| config.starttls).unwrap_or(true)
    };
    let username = sieve
        .and_then(|config| config.username.clone())
        .unwrap_or_else(|| imap.username.clone());
    let auth = sieve.and_then(|config| config.auth).unwrap_or(imap.auth);
    let secret = sieve
        .and_then(|config| config.secret.as_ref())
        .or(imap.secret.as_ref())
        .ok_or_else(|| Error::Config("no password configured for ManageSieve".into()))?
        .resolve()?;
    let secret = SecretString::from(secret);
    let scheme = if tls { "sieves" } else { "sieve" };
    let authority = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.clone()
    };
    let url = Url::parse(&format!("{scheme}://{authority}:{port}"))
        .map_err(|error| Error::Config(format!("invalid ManageSieve server URL: {error}")))?;
    let sasl = match auth {
        AuthMechanism::Login => Sasl::Login(SaslLoginCreds {
            username,
            password: secret,
        }),
        AuthMechanism::Plain => Sasl::Plain(SaslPlainCreds {
            authzid: None,
            authcid: username,
            passwd: secret,
        }),
        AuthMechanism::Xoauth2 => Sasl::Xoauth2(SaslXoauth2Creds {
            username,
            token: secret,
        }),
        AuthMechanism::Oauthbearer => Sasl::Oauthbearer(SaslOauthbearerCreds {
            username,
            host: host.clone(),
            port,
            token: secret,
        }),
    };
    Ok(SieveOptions {
        url,
        sasl: Some(sasl),
        starttls,
        // Reaching cleartext requires an explicit `tls = false` and
        // `starttls = false` in the account's `sieve` block.
        allow_cleartext_auth: !tls && !starttls,
    })
}

fn connect(options: SieveOptions) -> Result<(ManagesieveClientStd, ManagesieveCapabilities)> {
    let opts = ManagesieveClientStdConnectOptions {
        // Match io-imap/io-smtp: connect directly instead of resolving a
        // system proxy from the environment.
        proxy: Proxy::None,
        sasl: options.sasl,
        session: ManagesieveSessionOpenOptions {
            starttls: options.starttls,
            allow_cleartext_auth: options.allow_cleartext_auth,
        },
        ..Default::default()
    };
    ManagesieveClientStd::connect(&options.url, opts).map_err(sieve_err)
}

fn sieve_err(error: impl std::fmt::Display) -> Error {
    Error::Backend(format!("ManageSieve: {error}"))
}

fn render_script(
    rules: &[Rule],
    folders: &[Mailbox],
    extensions: &HashSet<String>,
) -> GeneratedScript {
    let flags_supported = extensions.contains("imap4flags");
    let fileinto_supported = extensions.contains("fileinto");
    let folder_names: HashMap<&str, &str> = folders
        .iter()
        .map(|folder| (folder.id.as_str(), folder.name.as_str()))
        .collect();
    let junk = folders
        .iter()
        .find(|folder| folder.role == MailboxRole::Junk)
        .map(|folder| folder.name.as_str());

    let mut enabled: Vec<&Rule> = rules.iter().filter(|rule| rule.enabled).collect();
    enabled.sort_by(|left, right| {
        left.position
            .cmp(&right.position)
            .then_with(|| left.id.cmp(&right.id))
    });
    let rules_total = enabled.len();

    let mut blocks = Vec::new();
    let mut skipped = Vec::new();
    let mut requires_flags = false;
    let mut requires_fileinto = false;
    for rule in enabled {
        let condition = match plan_conditions(&rule.match_query) {
            Ok(condition) => condition,
            Err(reason) => {
                skipped.push(SkippedRule {
                    rule: rule.name.clone(),
                    reason,
                });
                continue;
            }
        };
        let actions = match plan_actions(&rule.actions, &folder_names, junk, flags_supported) {
            Ok(actions) => actions,
            Err(reason) => {
                skipped.push(SkippedRule {
                    rule: rule.name.clone(),
                    reason,
                });
                continue;
            }
        };
        if condition.needs_flags && !flags_supported {
            skipped.push(SkippedRule {
                rule: rule.name.clone(),
                reason: "server does not support imap4flags".into(),
            });
            continue;
        }
        if actions.needs_flags && !flags_supported {
            skipped.push(SkippedRule {
                rule: rule.name.clone(),
                reason: "server does not support imap4flags".into(),
            });
            continue;
        }
        if actions.needs_fileinto && !fileinto_supported {
            skipped.push(SkippedRule {
                rule: rule.name.clone(),
                reason: "server does not support fileinto".into(),
            });
            continue;
        }
        requires_flags |= condition.needs_flags || actions.needs_flags;
        requires_fileinto |= actions.needs_fileinto;

        let test = if condition.tests.len() == 1 {
            condition.tests[0].clone()
        } else {
            format!("allof({})", condition.tests.join(", "))
        };
        let mut block = format!("# {}\r\nif {} {{\r\n", comment_text(&rule.name), test);
        for step in &actions.steps {
            block.push_str("  ");
            block.push_str(step);
            block.push_str("\r\n");
        }
        if rule.stop || actions.needs_fileinto {
            // Local filing removes the source rows, so later rules never see
            // the message. Sieve fileinto alone does not end evaluation.
            block.push_str("  stop;\r\n");
        }
        block.push_str("}\r\n");
        blocks.push(block);
    }

    let mut script = String::from("# Generated by Origami. Edits are overwritten on sync.\r\n");
    let mut requires = Vec::new();
    if requires_fileinto {
        requires.push("\"fileinto\"");
    }
    if requires_flags {
        requires.push("\"imap4flags\"");
    }
    if !requires.is_empty() {
        script.push_str(&format!("require [{}];\r\n\r\n", requires.join(", ")));
    }
    script.push_str(&blocks.join("\r\n"));

    GeneratedScript {
        script,
        rules_total,
        rules_synced: blocks.len(),
        skipped,
    }
}

/// Only the subset of the local query language that maps losslessly to a
/// delivery-time Sieve test is accepted; anything else skips the rule.
fn plan_conditions(query: &str) -> std::result::Result<ConditionPlan, String> {
    let mut tests = Vec::new();
    let mut needs_flags = false;
    for token in query.split_whitespace() {
        let (field, value) = token.split_once(':').unwrap_or(("", token));
        match field.to_ascii_lowercase().as_str() {
            "from" => add_header_test(&mut tests, "From", value),
            "to" => add_header_test(&mut tests, "To", value),
            "subject" => add_header_test(&mut tests, "Subject", value),
            "label" | "tag" => {
                return Err("label/tag conditions cannot be mapped to Sieve".into());
            }
            "account" => {
                return Err("account conditions cannot be mapped to Sieve".into());
            }
            "folder" => {
                // The script runs at delivery to INBOX; any other folder
                // scope has no server-side equivalent.
                if !value.eq_ignore_ascii_case("INBOX") {
                    return Err(format!("folder:{value} is not an INBOX delivery condition"));
                }
            }
            "is" if value.eq_ignore_ascii_case("unread") => {
                needs_flags = true;
                tests.push("not hasflag \"\\\\Seen\"".to_string());
            }
            "is" if value.eq_ignore_ascii_case("read") => {
                needs_flags = true;
                tests.push("hasflag \"\\\\Seen\"".to_string());
            }
            "is" if value.eq_ignore_ascii_case("starred") => {
                needs_flags = true;
                tests.push("hasflag \"\\\\Flagged\"".to_string());
            }
            "has" if value.eq_ignore_ascii_case("attachment") => {
                return Err("attachment conditions cannot be mapped to Sieve".into());
            }
            _ => {
                // The local compiler treats unknown prefixes (and unsupported
                // field values) as a bare metadata term.
                let term = sieve_string(token);
                tests.push(format!(
                    "anyof(header :contains \"From\" \"{term}\", \
                     header :contains \"To\" \"{term}\", \
                     header :contains \"Subject\" \"{term}\")"
                ));
            }
        }
    }
    if tests.is_empty() {
        return Err("condition has no Sieve-mappable test".into());
    }
    Ok(ConditionPlan { tests, needs_flags })
}

fn add_header_test(tests: &mut Vec<String>, header: &str, value: &str) {
    if value.is_empty() {
        // `from:` with no value is a no-op in the local compiler.
        return;
    }
    tests.push(format!(
        "header :contains \"{header}\" \"{}\"",
        sieve_string(value)
    ));
}

fn plan_actions(
    actions: &[RuleAction],
    folders: &HashMap<&str, &str>,
    junk: Option<&str>,
    flags_supported: bool,
) -> std::result::Result<ActionPlan, String> {
    let mut steps = Vec::new();
    let mut needs_flags = false;
    let mut needs_fileinto = false;
    for action in actions {
        match action {
            RuleAction::Move { folder } => {
                let name = folders
                    .get(folder.as_str())
                    .ok_or_else(|| "destination folder is not on this account".to_string())?;
                needs_fileinto = true;
                steps.push(format!("fileinto \"{}\";", sieve_string(name)));
            }
            RuleAction::Junk => {
                let name = junk.ok_or_else(|| "account has no Junk folder".to_string())?;
                needs_fileinto = true;
                steps.push(format!("fileinto \"{}\";", sieve_string(name)));
                if flags_supported {
                    needs_flags = true;
                    steps.push("addflag \"$Junk\";".to_string());
                    steps.push("removeflag \"$NotJunk\";".to_string());
                }
            }
            RuleAction::AddLabels { labels } => {
                needs_flags = true;
                for label in labels {
                    steps.push(format!("addflag \"{}\";", sieve_string(label.trim())));
                }
            }
            RuleAction::RemoveLabels { labels } => {
                needs_flags = true;
                for label in labels {
                    steps.push(format!("removeflag \"{}\";", sieve_string(label.trim())));
                }
            }
            RuleAction::MarkRead => {
                needs_flags = true;
                steps.push("addflag \"\\\\Seen\";".to_string());
            }
            RuleAction::MarkUnread => {
                needs_flags = true;
                steps.push("removeflag \"\\\\Seen\";".to_string());
            }
            RuleAction::Flag => {
                needs_flags = true;
                steps.push("addflag \"\\\\Flagged\";".to_string());
            }
            RuleAction::Unflag => {
                needs_flags = true;
                steps.push("removeflag \"\\\\Flagged\";".to_string());
            }
        }
    }
    Ok(ActionPlan {
        steps,
        needs_flags,
        needs_fileinto,
    })
}

/// Escape a value for a Sieve quoted string.
fn sieve_string(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\r' | '\n' => escaped.push(' '),
            _ => escaped.push(character),
        }
    }
    escaped
}

fn comment_text(name: &str) -> String {
    let name = name.replace(['\r', '\n'], " ");
    if name.trim().is_empty() {
        "rule".to_string()
    } else {
        name
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(name: &str, query: &str, actions: Vec<RuleAction>, stop: bool) -> Rule {
        Rule {
            id: name.into(),
            name: name.into(),
            position: 0,
            enabled: true,
            stop,
            match_query: query.into(),
            actions,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn mailbox(id: &str, name: &str, role: MailboxRole) -> Mailbox {
        Mailbox {
            id: id.into(),
            account_id: "account".into(),
            name: name.into(),
            role,
            subscribed: true,
            total: 0,
            unread: 0,
        }
    }

    fn extensions(names: &[&str]) -> HashSet<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn renders_supported_conditions_and_actions() {
        let folders = vec![
            mailbox("f-tax", "Taxes", MailboxRole::Other),
            mailbox("f-junk", "Junk", MailboxRole::Junk),
        ];
        let rules = vec![rule(
            "invoice",
            "from:billing subject:invoice",
            vec![
                RuleAction::Move {
                    folder: "f-tax".into(),
                },
                RuleAction::MarkRead,
            ],
            true,
        )];

        let generated = render_script(&rules, &folders, &extensions(&["fileinto", "imap4flags"]));

        assert_eq!(generated.rules_total, 1);
        assert_eq!(generated.rules_synced, 1);
        assert!(generated
            .script
            .contains("require [\"fileinto\", \"imap4flags\"];"));
        assert!(generated.script.contains(
            "if allof(header :contains \"From\" \"billing\", header :contains \"Subject\" \"invoice\")"
        ));
        assert!(generated.script.contains("fileinto \"Taxes\";"));
        assert!(generated.script.contains(r#"addflag "\\Seen";"#));
        assert!(generated.script.contains("  stop;"));
    }

    #[test]
    fn bare_terms_match_from_to_and_subject() {
        let generated = render_script(
            &[rule("bare", "alice", vec![RuleAction::MarkRead], false)],
            &[],
            &extensions(&["imap4flags"]),
        );

        assert!(generated.script.contains(
            "anyof(header :contains \"From\" \"alice\", header :contains \"To\" \"alice\", header :contains \"Subject\" \"alice\")"
        ));
    }

    #[test]
    fn skips_conditions_without_a_sieve_equivalent() {
        let cases = [
            ("has:attachment", "attachment conditions"),
            ("label:tax", "label/tag conditions"),
            ("account:work", "account conditions"),
            ("folder:Archive", "folder:Archive"),
        ];
        for (query, reason) in cases {
            let generated = render_script(
                &[rule("skip", query, vec![RuleAction::MarkRead], false)],
                &[],
                &extensions(&["imap4flags"]),
            );
            assert_eq!(generated.rules_synced, 0, "query {query}");
            assert!(
                generated.skipped[0].reason.contains(reason),
                "query {query}: {}",
                generated.skipped[0].reason
            );
        }
    }

    #[test]
    fn skips_rules_when_required_extensions_are_missing() {
        let flags = render_script(
            &[rule(
                "read",
                "from:alice",
                vec![RuleAction::MarkRead],
                false,
            )],
            &[],
            &extensions(&["fileinto"]),
        );
        assert_eq!(flags.rules_synced, 0);
        assert!(flags.skipped[0].reason.contains("imap4flags"));

        let folders = vec![mailbox("f-tax", "Taxes", MailboxRole::Other)];
        let fileinto = render_script(
            &[rule(
                "move",
                "from:alice",
                vec![RuleAction::Move {
                    folder: "f-tax".into(),
                }],
                false,
            )],
            &folders,
            &extensions(&["imap4flags"]),
        );
        assert_eq!(fileinto.rules_synced, 0);
        assert!(fileinto.skipped[0].reason.contains("fileinto"));
    }

    #[test]
    fn junk_files_and_marks_the_keyword_when_supported() {
        let folders = vec![mailbox("f-junk", "Spam", MailboxRole::Junk)];
        let generated = render_script(
            &[rule("junk", "from:spammer", vec![RuleAction::Junk], false)],
            &folders,
            &extensions(&["fileinto", "imap4flags"]),
        );

        assert!(generated.script.contains("fileinto \"Spam\";"));
        assert!(generated
            .script
            .contains("require [\"fileinto\", \"imap4flags\"];"));
        assert!(generated.script.contains("addflag \"$Junk\";"));
        assert!(generated.script.contains("removeflag \"$NotJunk\";"));
    }

    #[test]
    fn escapes_quotes_and_backslashes_in_values() {
        let generated = render_script(
            &[rule(
                "escape",
                "subject:a\"b\\c",
                vec![RuleAction::MarkRead],
                false,
            )],
            &[],
            &extensions(&["imap4flags"]),
        );

        assert!(generated.script.contains(r#""a\"b\\c""#));
    }

    #[test]
    fn disabled_rules_are_not_counted_or_reported() {
        let mut disabled = rule("off", "from:alice", vec![RuleAction::MarkRead], false);
        disabled.enabled = false;
        let generated = render_script(&[disabled], &[], &extensions(&["imap4flags"]));

        assert_eq!(generated.rules_total, 0);
        assert_eq!(generated.rules_synced, 0);
        assert!(generated.skipped.is_empty());
    }

    #[test]
    fn an_unmappable_rule_set_is_never_uploaded() {
        let unsupported = render_script(
            &[rule(
                "attach",
                "has:attachment",
                vec![RuleAction::MarkRead],
                false,
            )],
            &[],
            &extensions(&["fileinto", "imap4flags"]),
        );
        assert!(!should_upload(&unsupported));

        let supported = render_script(
            &[rule(
                "read",
                "from:alice",
                vec![RuleAction::MarkRead],
                false,
            )],
            &[],
            &extensions(&["fileinto", "imap4flags"]),
        );
        assert!(should_upload(&supported));
    }

    #[test]
    fn filing_rules_stop_evaluation_without_an_explicit_stop() {
        let folders = vec![mailbox("f-tax", "Taxes", MailboxRole::Other)];
        let generated = render_script(
            &[rule(
                "move",
                "from:billing",
                vec![RuleAction::Move {
                    folder: "f-tax".into(),
                }],
                false,
            )],
            &folders,
            &extensions(&["fileinto"]),
        );

        assert!(generated
            .script
            .contains("fileinto \"Taxes\";\r\n  stop;\r\n"));
    }

    #[test]
    fn generated_scripts_use_crlf_line_endings() {
        let generated = render_script(
            &[rule(
                "read",
                "from:alice",
                vec![RuleAction::MarkRead],
                false,
            )],
            &[],
            &extensions(&["imap4flags"]),
        );

        assert!(generated.script.contains("\r\n"));
        assert!(!generated.script.replace("\r\n", "").contains('\n'));
    }
}
