//! Local auto-filing rules: ordered filters that run once on newly arrived
//! mail. Conditions use the same query language as search; actions are
//! limited to filing, labelling, and flag changes that already have offline
//! outbox coverage. No rule can delete, forward, or send.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::{Error, Result};

pub const MAX_RULES: usize = 50;
pub const MAX_ACTIONS: usize = 8;
pub const MAX_QUERY_BYTES: usize = 512;
pub const MAX_NAME_CHARS: usize = 80;
pub const MAX_LABELS: usize = 16;
pub const MAX_LABEL_BYTES: usize = 64;
/// Bulk passes (first sync, UIDVALIDITY resync) only evaluate recent mail, so
/// adding an account cannot silently reorganise its whole archive.
pub const RULE_BACKFILL_WINDOW_SECS: i64 = 7 * 24 * 60 * 60;
/// How long a filed message's per-rule application record is kept. Long
/// enough to cover a mailbox's full resync cadence; pruned by account sync.
pub const RULE_APPLICATION_RETENTION_SECS: i64 = 180 * 24 * 60 * 60;

pub fn new_rule_id() -> String {
    uuid::Uuid::now_v7().to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub id: String,
    pub name: String,
    pub position: i64,
    pub enabled: bool,
    pub stop: bool,
    pub match_query: String,
    pub actions: Vec<RuleAction>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RuleAction {
    /// Move matching messages to another folder of the same account.
    Move {
        folder: String,
    },
    AddLabels {
        labels: Vec<String>,
    },
    RemoveLabels {
        labels: Vec<String>,
    },
    MarkRead,
    MarkUnread,
    Flag,
    Unflag,
    /// Move to the account's Junk-role folder (skipped when absent).
    Junk,
}

/// IMAP keywords are atoms: printable ASCII minus atom-specials.
pub fn is_valid_imap_keyword(label: &str) -> bool {
    !label.is_empty()
        && label.bytes().all(|byte| {
            (0x21..=0x7e).contains(&byte)
                && !matches!(byte, b'(' | b')' | b'{' | b'%' | b'*' | b'"' | b'\\' | b']')
        })
}

impl RuleAction {
    pub fn is_move_like(&self) -> bool {
        matches!(self, Self::Move { .. } | Self::Junk)
    }

    fn kind_key(&self) -> &'static str {
        match self {
            Self::Move { .. } => "move",
            Self::AddLabels { .. } => "add_labels",
            Self::RemoveLabels { .. } => "remove_labels",
            Self::MarkRead => "mark_read",
            Self::MarkUnread => "mark_unread",
            Self::Flag => "flag",
            Self::Unflag => "unflag",
            Self::Junk => "junk",
        }
    }

    fn validate(&self) -> Result<()> {
        match self {
            Self::Move { folder } => {
                if folder.trim().is_empty() {
                    return Err(Error::Config("rule move needs a destination folder".into()));
                }
            }
            Self::AddLabels { labels } | Self::RemoveLabels { labels } => {
                if labels.is_empty() {
                    return Err(Error::Config(
                        "rule label action needs at least one label".into(),
                    ));
                }
                if labels.len() > MAX_LABELS {
                    return Err(Error::Config(format!(
                        "a rule can change at most {MAX_LABELS} labels at once"
                    )));
                }
                for label in labels {
                    let label = label.trim();
                    if label.is_empty() {
                        return Err(Error::Config("rule label cannot be empty".into()));
                    }
                    if label.starts_with('\\') {
                        return Err(Error::Config(
                            "system flags cannot be used as rule labels".into(),
                        ));
                    }
                    if label.len() > MAX_LABEL_BYTES {
                        return Err(Error::Config(format!(
                            "rule labels are limited to {MAX_LABEL_BYTES} bytes"
                        )));
                    }
                    if !is_valid_imap_keyword(label) {
                        return Err(Error::Config(format!(
                            "invalid label `{label}`: labels may only use ASCII letters, numbers, and punctuation without spaces, parentheses, %, *, ], quotes, or backslashes"
                        )));
                    }
                }
            }
            Self::MarkRead | Self::MarkUnread | Self::Flag | Self::Unflag | Self::Junk => {}
        }
        Ok(())
    }
}

impl Rule {
    pub fn validate(&self) -> Result<()> {
        let name = self.name.trim();
        if name.is_empty() {
            return Err(Error::Config("rule name is required".into()));
        }
        if name.chars().count() > MAX_NAME_CHARS {
            return Err(Error::Config(format!(
                "rule names are limited to {MAX_NAME_CHARS} characters"
            )));
        }
        let query = self.match_query.trim();
        if query.is_empty() {
            return Err(Error::Config(
                "a rule needs a condition; an empty rule would match every message".into(),
            ));
        }
        if query.len() > MAX_QUERY_BYTES {
            return Err(Error::Config(format!(
                "rule conditions are limited to {MAX_QUERY_BYTES} bytes"
            )));
        }
        // Empty field values such as `from:` compile to no restriction and
        // would silently match every message; an empty `folder:` would also
        // bypass the special-folder scope guard.
        if query.split_whitespace().any(|token| {
            matches!(
                token.to_ascii_lowercase().as_str(),
                "from:" | "to:" | "subject:" | "label:" | "tag:" | "account:" | "folder:"
            )
        }) {
            return Err(Error::Config(
                "rule conditions cannot contain an empty field filter".into(),
            ));
        }
        if self.actions.is_empty() {
            return Err(Error::Config("a rule needs at least one action".into()));
        }
        if self.actions.len() > MAX_ACTIONS {
            return Err(Error::Config(format!(
                "a rule can have at most {MAX_ACTIONS} actions"
            )));
        }
        let mut kinds = HashSet::new();
        let mut move_like = 0;
        for action in &self.actions {
            action.validate()?;
            if !kinds.insert(action.kind_key()) {
                return Err(Error::Config(format!(
                    "duplicate rule action `{}`",
                    action.kind_key()
                )));
            }
            if action.is_move_like() {
                move_like += 1;
            }
        }
        if move_like > 1 {
            return Err(Error::Config(
                "a rule can move messages to only one destination".into(),
            ));
        }
        Ok(())
    }

    /// A rule may target Trash/Junk/Drafts/Sent only when its condition names
    /// a folder explicitly.
    pub fn names_folder(&self) -> bool {
        self.match_query
            .split_whitespace()
            .any(|token| token.to_ascii_lowercase().starts_with("folder:"))
    }

    /// Actions are applied with flags/labels first and filing last, so a
    /// queued flag never targets a source row that a move just removed.
    pub fn ordered_actions(&self) -> Vec<&RuleAction> {
        let mut actions: Vec<&RuleAction> = self
            .actions
            .iter()
            .filter(|action| !action.is_move_like())
            .collect();
        actions.extend(self.actions.iter().filter(|action| action.is_move_like()));
        actions
    }
}

/// Validate a complete rule set against the global cap.
pub fn validate_rule_set(rules: &[Rule]) -> Result<()> {
    if rules.len() > MAX_RULES {
        return Err(Error::Config(format!(
            "at most {MAX_RULES} rules can be saved"
        )));
    }
    for rule in rules {
        rule.validate()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(query: &str, actions: Vec<RuleAction>) -> Rule {
        Rule {
            id: "r1".into(),
            name: "Rule".into(),
            position: 0,
            enabled: true,
            stop: false,
            match_query: query.into(),
            actions,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn empty_conditions_are_refused() {
        assert!(rule("  ", vec![RuleAction::MarkRead]).validate().is_err());
        assert!(rule("from:", vec![RuleAction::MarkRead])
            .validate()
            .is_err());
        assert!(rule("label: folder:", vec![RuleAction::MarkRead])
            .validate()
            .is_err());
        assert!(rule("is:unread", vec![RuleAction::MarkRead])
            .validate()
            .is_ok());
    }

    #[test]
    fn duplicate_action_kinds_are_refused() {
        assert!(rule(
            "from:a@b.c",
            vec![RuleAction::MarkRead, RuleAction::MarkRead]
        )
        .validate()
        .is_err());
    }

    #[test]
    fn two_filing_actions_are_refused() {
        assert!(rule(
            "from:a@b.c",
            vec![
                RuleAction::Move {
                    folder: "f1".into()
                },
                RuleAction::Junk
            ]
        )
        .validate()
        .is_err());
    }

    #[test]
    fn filing_actions_are_applied_last() {
        let rule = rule(
            "from:a@b.c",
            vec![
                RuleAction::Move {
                    folder: "f1".into(),
                },
                RuleAction::MarkRead,
                RuleAction::AddLabels {
                    labels: vec!["tax".into()],
                },
            ],
        );
        let ordered = rule
            .ordered_actions()
            .into_iter()
            .map(RuleAction::kind_key)
            .collect::<Vec<_>>();
        assert_eq!(ordered, vec!["mark_read", "add_labels", "move"]);
    }

    #[test]
    fn actions_roundtrip_in_the_wire_shape_the_ui_sends() {
        let json = r#"[{"kind":"move","folder":"f1"},{"kind":"add_labels","labels":["tax"]},{"kind":"mark_read"}]"#;
        let actions: Vec<RuleAction> = serde_json::from_str(json).unwrap();
        assert_eq!(
            actions,
            vec![
                RuleAction::Move {
                    folder: "f1".into()
                },
                RuleAction::AddLabels {
                    labels: vec!["tax".into()]
                },
                RuleAction::MarkRead,
            ]
        );
        assert_eq!(serde_json::to_string(&actions).unwrap(), json);
    }

    #[test]
    fn folder_scope_is_detected() {
        assert!(!rule("from:a@b.c", vec![RuleAction::Junk]).names_folder());
        assert!(rule("folder:Trash from:a@b.c", vec![RuleAction::Junk]).names_folder());
    }

    #[test]
    fn invalid_imap_keyword_labels_are_refused() {
        for label in [
            "my label", "café", "(x)", "a]b", "50%", "a*b", "a\"b", "a\\b",
        ] {
            let candidate = rule(
                "from:a@b.c",
                vec![RuleAction::AddLabels {
                    labels: vec![label.into()],
                }],
            );
            assert!(
                candidate.validate().is_err(),
                "accepted invalid label {label}"
            );
        }
        let valid = rule(
            "from:a@b.c",
            vec![RuleAction::AddLabels {
                labels: vec!["tax-2026".into(), "Receipts".into()],
            }],
        );
        assert!(valid.validate().is_ok());
    }
}
