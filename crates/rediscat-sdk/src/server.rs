use serde::{Deserialize, Serialize};

/// One entry from `SLOWLOG GET`. `duration_us` is microseconds; `time_unix` is
/// the second-granularity server timestamp of when the command ran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlowlogEntry {
    pub id: i64,
    pub time_unix: i64,
    pub duration_us: i64,
    /// Command name plus its arguments, already split by the server.
    pub args: Vec<String>,
    /// `ip:port` of the connection that issued the command. Servers older than
    /// 4.0 stop the reply at the arguments, so this stays optional.
    #[serde(default)]
    pub client_addr: Option<String>,
}

/// One row from `CLIENT LIST`. Fields mirror the reply's `key=value` tokens;
/// anything the server omits falls back to an empty string.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub id: String,
    pub addr: String,
    pub name: String,
    pub age: String,
    pub idle: String,
    pub flags: String,
    pub db: String,
    pub cmd: String,
    /// The account the connection authenticated as. Removing an account has to
    /// name the connections still running under it, and this is the only
    /// field that says which ones they are.
    pub user: String,
}

/// A single `CONFIG GET` pair. `value` is editable in the UI and written back
/// with `CONFIG SET`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigEntry {
    pub param: String,
    pub value: String,
}
