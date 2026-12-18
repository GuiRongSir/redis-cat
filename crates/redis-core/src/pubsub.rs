//! Live publish/subscribe.
//!
//! A subscribed connection hears no replies to anything else it might want to
//! ask, so it is never the session pool: [`Subscriber`] owns a socket of its
//! own while commands keep using the pooled one. `PUBLISH` and the `PUBSUB`
//! introspection are ordinary commands, so those ride the session.

use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use redis::Client;
use redis::aio::{PubSubSink, PubSubStream};
use redis_ssh::SshTunnel;
use rediscat_sdk::{ConnectionProfile, PubSubChannelStat, PubSubMessage, PubSubOverview};

use crate::{ConnectSecrets, CoreError, RedisSession, build_redis_url};

/// One dedicated subscriber connection, split so subscriptions can change
/// while messages are being read.
pub struct Subscriber {
    sink: PubSubSink,
    stream: PubSubStream,
    /// Kept alive so a tunnelled profile keeps its forward while subscribed.
    _tunnel: Option<Arc<SshTunnel>>,
}

impl Subscriber {
    /// Open a second socket against the same endpoint as the session pool, with
    /// the profile's own handshake timeout.
    pub async fn connect(
        profile: &ConnectionProfile,
        secrets: &ConnectSecrets,
    ) -> Result<Self, CoreError> {
        let reached = RedisSession::reach(profile, secrets).await?;
        let url = build_redis_url(&reached.profile, secrets.password())?;
        let client = Client::open(url.as_str())
            .map_err(|error| CoreError::InvalidConfig(error.to_string()))?;
        let timeout = Duration::from_millis(profile.connect_timeout_ms.clamp(500, 60_000));
        let pubsub = tokio::time::timeout(timeout, client.get_async_pubsub())
            .await
            .map_err(|_| {
                CoreError::Timeout(format!(
                    "subscription handshake timed out after {timeout:?}"
                ))
            })??;
        let (sink, stream) = pubsub.split();
        Ok(Self {
            sink,
            stream,
            _tunnel: reached.tunnel,
        })
    }

    pub async fn subscribe(&mut self, channel: &str) -> Result<(), CoreError> {
        self.sink.subscribe(channel).await?;
        Ok(())
    }

    pub async fn unsubscribe(&mut self, channel: &str) -> Result<(), CoreError> {
        self.sink.unsubscribe(channel).await?;
        Ok(())
    }

    pub async fn psubscribe(&mut self, pattern: &str) -> Result<(), CoreError> {
        self.sink.psubscribe(pattern).await?;
        Ok(())
    }

    pub async fn punsubscribe(&mut self, pattern: &str) -> Result<(), CoreError> {
        self.sink.punsubscribe(pattern).await?;
        Ok(())
    }

    /// The next message the server pushed. `None` means the socket is gone, so
    /// the caller should stop waiting for messages rather than spin.
    pub async fn next_message(&mut self) -> Option<PubSubMessage> {
        let message = self.stream.next().await?;
        Some(PubSubMessage {
            channel: message.get_channel_name().to_string(),
            payload: String::from_utf8_lossy(message.get_payload_bytes()).into_owned(),
            from_pattern: message.from_pattern(),
        })
    }
}

impl RedisSession {
    /// Send one message and report how many clients received it.
    pub async fn publish(&mut self, channel: &str, message: &str) -> Result<i64, CoreError> {
        let receivers = redis::cmd("PUBLISH")
            .arg(channel)
            .arg(message)
            .query_async(&mut self.connection)
            .await?;
        Ok(receivers)
    }

    /// Channels with at least one subscriber, optionally narrowed by glob.
    pub async fn pubsub_channels(
        &mut self,
        pattern: Option<&str>,
    ) -> Result<Vec<String>, CoreError> {
        let mut command = redis::cmd("PUBSUB");
        command.arg("CHANNELS");
        if let Some(pattern) = pattern {
            command.arg(pattern);
        }
        Ok(command.query_async(&mut self.connection).await?)
    }

    /// Subscriber count for each requested channel. Channels nobody hears are
    /// still listed, with a count of zero — that absence is the answer the UI
    /// is asking for.
    pub async fn pubsub_numsub(
        &mut self,
        channels: &[String],
    ) -> Result<Vec<PubSubChannelStat>, CoreError> {
        let mut command = redis::cmd("PUBSUB");
        command.arg("NUMSUB");
        for channel in channels {
            command.arg(channel);
        }
        let flat: Vec<redis::Value> = command.query_async(&mut self.connection).await?;
        Ok(numsub_stats(&flat))
    }

    /// How many pattern subscriptions the server holds.
    pub async fn pubsub_numpat(&mut self) -> Result<i64, CoreError> {
        Ok(redis::cmd("PUBSUB")
            .arg("NUMPAT")
            .query_async(&mut self.connection)
            .await?)
    }

    /// The live picture in one screenful: which channels carry traffic, how
    /// many clients hear each, and how many globs are subscribed overall.
    ///
    /// The two `PUBSUB` subcommands are separate round trips and the server
    /// may answer them at different instants, so a channel that empties in
    /// between simply shows fewer listeners than the listing implied.
    pub async fn pubsub_overview(
        &mut self,
        pattern: Option<&str>,
    ) -> Result<PubSubOverview, CoreError> {
        let channels = self.pubsub_channels(pattern).await?;
        let subscribers = self.pubsub_numsub(&channels).await?;
        let patterns = self.pubsub_numpat().await?;
        Ok(PubSubOverview {
            channels: subscribers,
            patterns,
        })
    }
}

/// Flatten `PUBSUB NUMSUB`'s alternating `channel, count` reply into rows. A
/// truncated reply (an odd tail) drops the incomplete pair rather than
/// inventing a count, and a count the server did not send as a number falls
/// back to zero.
fn numsub_stats(flat: &[redis::Value]) -> Vec<PubSubChannelStat> {
    let mut stats = Vec::with_capacity(flat.len() / 2);
    for row in flat.as_chunks::<2>().0 {
        let channel = match &row[0] {
            redis::Value::BulkString(bytes) => String::from_utf8_lossy(bytes).into_owned(),
            redis::Value::SimpleString(text) => text.clone(),
            _ => continue,
        };
        let subscribers = match &row[1] {
            redis::Value::Int(count) => *count,
            other => crate::server::value_to_text(other).parse().unwrap_or(0),
        };
        stats.push(PubSubChannelStat {
            channel,
            subscribers,
        });
    }
    stats
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bulk(text: &str) -> redis::Value {
        redis::Value::BulkString(text.as_bytes().to_vec())
    }

    #[test]
    fn pairs_channel_with_count() {
        let flat = vec![
            bulk("news"),
            redis::Value::Int(3),
            bulk("alerts"),
            redis::Value::Int(0),
        ];
        let stats = numsub_stats(&flat);
        assert_eq!(
            stats,
            vec![
                PubSubChannelStat {
                    channel: "news".into(),
                    subscribers: 3
                },
                PubSubChannelStat {
                    channel: "alerts".into(),
                    subscribers: 0
                },
            ]
        );
    }

    #[test]
    fn a_channel_is_kept_when_nobody_hears_it() {
        let flat = vec![bulk("news"), redis::Value::Int(0)];
        assert_eq!(numsub_stats(&flat)[0].subscribers, 0);
    }

    #[test]
    fn odd_replies_and_non_numeric_counts_are_dropped() {
        // Truncated tail: the incomplete pair carries no count to report.
        assert!(numsub_stats(&[bulk("news")]).is_empty());
        // A count that arrived as text still means "three listeners".
        let text_count = numsub_stats(&[bulk("news"), bulk("3")]);
        assert_eq!(text_count[0].subscribers, 3);
        // A text count that is not a number is not a licence to guess.
        let nonsense = numsub_stats(&[bulk("news"), bulk("many")]);
        assert_eq!(nonsense[0].subscribers, 0);
    }
}
