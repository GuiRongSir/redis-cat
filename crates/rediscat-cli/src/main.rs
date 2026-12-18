use anyhow::{Context, Result};
use redis_core::RedisSession;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()),
        )
        .init();

    let url = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "redis://127.0.0.1:6379/0".to_string());

    let mut session = RedisSession::connect_url(&url)
        .await
        .with_context(|| format!("connect to {url}"))?;
    let latency_ms = session.ping().await.context("PING")?;
    let info = session.info(Some("server")).await.context("INFO")?;

    println!("PONG {latency_ms}ms");
    if let Some(version) = info.server_version() {
        println!("redis_version {version}");
    }
    if let Some(mode) = info.redis_mode() {
        println!("redis_mode {mode}");
    }
    Ok(())
}
