use serde::{Deserialize, Serialize};

/// One message pushed to a subscriber. `payload` is the raw bytes decoded
/// leniently, so a binary publish still reaches the interface instead of
/// failing the whole subscription.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubSubMessage {
    /// The channel the message was published to — never the pattern that
    /// matched it, which is what `from_pattern` distinguishes.
    pub channel: String,
    pub payload: String,
    /// True when the message arrived through a `PSUBSCRIBE` pattern.
    pub from_pattern: bool,
}

/// One row of `PUBSUB NUMSUB`: a channel and how many clients the server
/// currently hears it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubSubChannelStat {
    pub channel: String,
    pub subscribers: i64,
}

/// One subscription held on a connection. `name` is either an exact channel or
/// a glob, and `pattern` says which — the two are separate namespaces on the
/// server, so an interface cannot treat them as one list of strings.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubSubSubscription {
    pub name: String,
    pub pattern: bool,
}

/// What the server can say about live publish/subscribe traffic right now.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubSubOverview {
    /// Channels with at least one subscriber, `PUBSUB CHANNELS` paired with
    /// its counts.
    pub channels: Vec<PubSubChannelStat>,
    /// Pattern subscriptions held by every client, from `PUBSUB NUMPAT`.
    pub patterns: i64,
}
