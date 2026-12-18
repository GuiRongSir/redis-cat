//! TLS is a property of the wire, not of the code: whether a chain is accepted,
//! whether a client identity is demanded, and what a refusal looks like are all
//! facts about a handshake with a real server. These tests read them from the
//! two nodes `./scripts/test-tls.sh` starts — one that welcomes any client the
//! private CA signed, one that also asks who is calling.
//!
//! ```text
//! ./scripts/test-tls.sh start
//! cargo test -p redis-core --test live_tls -- --ignored
//! ./scripts/test-tls.sh stop
//! ```

use std::path::PathBuf;

use redis_core::{ConnectSecrets, RedisSession};
use rediscat_sdk::{CommandValue, ConnectionProfile, ErrorCode, TlsConfig};

/// The node that only asks for a valid chain, and the one that also demands a
/// client certificate. Both live under the directory the script writes to.
fn any_client_port() -> u16 {
    port("REDISCAT_TLS_PORT", 6392)
}

fn client_cert_port() -> u16 {
    port("REDISCAT_TLS_CLIENT_CERT_PORT", 6393)
}

fn port(name: &str, default: u16) -> u16 {
    match std::env::var(name) {
        Ok(value) => value.parse().expect("a numeric port"),
        Err(_) => default,
    }
}

fn certificates() -> PathBuf {
    std::env::var("REDISCAT_TLS_CERTS")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/tls-test/certs")
        })
}

/// One file of the set the script generated, named in a way that says where to
/// get it when it is missing.
fn file(name: &str) -> String {
    let path = certificates().join(name);
    assert!(
        path.is_file(),
        "{} is missing; run ./scripts/test-tls.sh start",
        path.display()
    );
    path.display().to_string()
}

fn profile(port: u16, tls: TlsConfig) -> ConnectionProfile {
    ConnectionProfile {
        name: "Live TLS".into(),
        host: "127.0.0.1".into(),
        port,
        tls,
        ..ConnectionProfile::default()
    }
}

/// The chain the script's CA signed, and nothing else: no client identity.
fn trusting_the_ca() -> TlsConfig {
    TlsConfig {
        enabled: true,
        ca_cert_path: Some(file("ca.crt")),
        ..TlsConfig::default()
    }
}

fn presenting_a_client_identity() -> TlsConfig {
    TlsConfig {
        client_cert_path: Some(file("client.crt")),
        client_key_path: Some(file("client.key")),
        ..trusting_the_ca()
    }
}

#[tokio::test]
#[ignore = "needs the TLS nodes from ./scripts/test-tls.sh"]
async fn a_chain_signed_by_the_named_ca_is_accepted() {
    let mut session = RedisSession::connect(
        &profile(any_client_port(), trusting_the_ca()),
        &ConnectSecrets::default(),
    )
    .await
    .expect("the server presents a certificate this CA signed");
    session.ping().await.expect("a live server answers PING");

    // The handshake is not the whole story: a command has to survive the
    // encrypted channel in both directions.
    let key = "rediscat:live-tls:round-trip";
    session
        .execute(&["SET".into(), key.into(), "over tls".into()])
        .await
        .expect("SET over TLS");
    let read = session
        .execute(&["GET".into(), key.into()])
        .await
        .expect("GET over TLS");
    assert_eq!(
        read.value,
        CommandValue::String {
            value: "over tls".into()
        }
    );
    session
        .execute(&["DEL".into(), key.into()])
        .await
        .expect("DEL over TLS");
}

#[tokio::test]
#[ignore = "needs the TLS nodes from ./scripts/test-tls.sh"]
async fn a_server_that_asks_who_is_calling_refuses_a_client_without_a_certificate() {
    let refused = RedisSession::connect(
        &profile(client_cert_port(), trusting_the_ca()),
        &ConnectSecrets::default(),
    )
    .await
    .err()
    .expect("the chain is trusted, but no identity was presented");
    // The node closes the handshake rather than answering, so what the user
    // sees has to name the certificate, not the socket.
    assert_eq!(refused.to_ipc().code, ErrorCode::TlsError, "{refused}");

    let mut session = RedisSession::connect(
        &profile(client_cert_port(), presenting_a_client_identity()),
        &ConnectSecrets::default(),
    )
    .await
    .expect("the certificate the CA signed is what the node asks for");
    session
        .ping()
        .await
        .expect("an authenticated client is served");
}

#[tokio::test]
#[ignore = "needs the TLS nodes from ./scripts/test-tls.sh"]
async fn a_certificate_nobody_trusts_is_refused_as_a_tls_failure() {
    let untrusted = RedisSession::connect(
        &profile(
            any_client_port(),
            TlsConfig {
                enabled: true,
                ..TlsConfig::default()
            },
        ),
        &ConnectSecrets::default(),
    )
    .await
    .err()
    .expect("a private CA is not in the system store, so the chain is unverified");
    assert_eq!(untrusted.to_ipc().code, ErrorCode::TlsError, "{untrusted}");
}

#[tokio::test]
#[ignore = "needs the TLS nodes from ./scripts/test-tls.sh"]
async fn an_insecure_profile_meets_a_chain_it_could_not_verify() {
    let mut session = RedisSession::connect(
        &profile(
            any_client_port(),
            TlsConfig {
                enabled: true,
                insecure: true,
                ..TlsConfig::default()
            },
        ),
        &ConnectSecrets::default(),
    )
    .await
    .expect("`insecure` is the switch that makes an unverified chain usable");
    session.ping().await.expect("the channel still works");
}
