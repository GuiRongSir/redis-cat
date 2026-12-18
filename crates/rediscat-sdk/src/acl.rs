use serde::{Deserialize, Serialize};

/// One account from `ACL LIST`, as the server describes it now.
///
/// The line a server prints is a list of rules, not a record: `on`, `~cache:*`,
/// `-@all +@read`. The fields here are those rules sorted into the few facts the
/// panel shows, so the UI never has to know the syntax.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AclUser {
    pub name: String,
    /// `on` — an account switched off cannot authenticate at all.
    pub enabled: bool,
    /// `nopass` — the account logs in without a password.
    pub nopass: bool,
    /// Password hashes exactly as the server printed them (`#<hex>`); the
    /// plaintext is never read back out of the server.
    pub password_hashes: Vec<String>,
    /// Key patterns with the `~` marker removed, so `*` is all keys.
    pub key_patterns: Vec<String>,
    /// Pub/Sub patterns with the `&` marker removed.
    pub channel_patterns: Vec<String>,
    /// Command rules in the order the server listed them, e.g. `-@all +@read`.
    pub command_rules: Vec<String>,
    /// Flags that have no place of their own yet (`sanitize-payload`, ...).
    pub flags: Vec<String>,
}

/// What the editor asks to write for one account. A name that does not exist
/// yet creates the account; an existing one is changed in place.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AclUserDraft {
    pub name: String,
    pub enabled: bool,
    /// The account authenticates without a password. Mutually exclusive with
    /// `password`.
    pub nopass: bool,
    /// A new password, which replaces every old one. `None` keeps them.
    pub password: Option<String>,
    pub key_patterns: Vec<String>,
    pub channel_patterns: Vec<String>,
    /// `+command`, `-command` and `+@category` rules, applied after `-@all`.
    pub command_rules: Vec<String>,
}
