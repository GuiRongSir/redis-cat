//! A tunnel is only proven by traffic: a forward that compiles still has to
//! carry a Redis handshake, and a fingerprint prompt that looks right still has
//! to leave a `known_hosts` line a later connection accepts.
//!
//! The bastion is a russh server started inside this test, so nothing has to be
//! installed or configured on the machine: it accepts one password and forwards
//! every `direct-tcpip` channel to the address the client asks for, which is a
//! real Redis on `REDISCAT_LIVE_URL` (or `redis://127.0.0.1:6399/0`).
//!
//! `HOME` points at a scratch directory for the run. The code under test reads
//! `known_hosts` the way OpenSSH does, and a test that wrote its throwaway host
//! key into the real `~/.ssh/known_hosts` would be a bug, not a test.
//!
//! ```text
//! redis-server --port 6399 --save '' --appendonly no --daemonize yes
//! cargo test -p redis-core --test live_ssh -- --ignored
//! ```

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use redis_core::{ConnectSecrets, RedisSession};
use redis_ssh::{HostKey, SshEndpoint, probe_host_key, trust_host_key};
use rediscat_sdk::{ConnectionProfile, ErrorCode, SshConfig};
use russh::keys::{Algorithm, HashAlg, PrivateKey};
use russh::server::{Auth, ChannelOpenHandle, Msg, Server as _, Session};
use russh::{Channel, ChannelOpenFailure, server};
use tokio::net::{TcpListener, TcpStream};

/// The account the throwaway bastion accepts.
const USER: &str = "rediscat";
const PASSWORD: &str = "tunnel-through";

/// A scratch `$HOME`, so `known_hosts` lands somewhere disposable.
struct Sandbox {
    home: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        let home = std::env::temp_dir().join(format!("rediscat-live-ssh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".ssh")).expect("a scratch home");
        Self { home }
    }

    fn known_hosts(&self) -> PathBuf {
        self.home.join(".ssh").join("known_hosts")
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

/// The Redis the bastion forwards to, taken from the URL the other live tests use.
fn live_redis() -> (String, u16, Option<String>) {
    let raw =
        std::env::var("REDISCAT_LIVE_URL").unwrap_or_else(|_| "redis://127.0.0.1:6399/0".into());
    let url = url::Url::parse(&raw).expect("REDISCAT_LIVE_URL should be a redis:// URL");
    let host = url.host_str().expect("the URL names a host").to_string();
    let port = url.port().unwrap_or(6379);
    (host, port, url.password().map(str::to_owned))
}

/// A bastion that accepts one password and forwards every channel to whatever
/// address the client asks for — the smallest thing `direct-tcpip` needs.
#[derive(Clone)]
struct Bastion {
    opened: Arc<AtomicUsize>,
}

impl server::Server for Bastion {
    type Handler = Self;

    fn new_client(&mut self, _: Option<SocketAddr>) -> Self {
        self.clone()
    }
}

impl server::Handler for Bastion {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        Ok(if user == USER && password == PASSWORD {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        match TcpStream::connect((host_to_connect, port_to_connect as u16)).await {
            Ok(mut target) => {
                self.opened.fetch_add(1, Ordering::SeqCst);
                reply.accept().await;
                let mut forwarded = channel.into_stream();
                tokio::spawn(async move {
                    let _ = tokio::io::copy_bidirectional(&mut forwarded, &mut target).await;
                });
            }
            Err(_) => reply.reject(ChannelOpenFailure::ConnectFailed).await,
        }
        Ok(())
    }
}

/// A bastion listening on a loopback port, and what a client should see.
struct RunningBastion {
    port: u16,
    key: HostKey,
    opened: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for RunningBastion {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn start_bastion() -> RunningBastion {
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).expect("a host key");
    let presented = HostKey {
        algorithm: key.public_key().algorithm().to_string(),
        fingerprint: key.public_key().fingerprint(HashAlg::Sha256).to_string(),
    };
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("a loopback port");
    let port = listener.local_addr().expect("the port it bound").port();
    let opened = Arc::new(AtomicUsize::new(0));
    let config = Arc::new(server::Config {
        keys: vec![key],
        // The delay on a rejection exists to hide which accounts exist; this
        // server has exactly one, so a wrong password can be answered at once.
        auth_rejection_time: Duration::from_millis(1),
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..server::Config::default()
    });
    let mut handler = Bastion {
        opened: Arc::clone(&opened),
    };
    let task = tokio::spawn(async move {
        let serving = handler.run_on_socket(config, &listener);
        if let Err(error) = serving.await {
            eprintln!("the throwaway bastion stopped: {error}");
        }
    });
    RunningBastion {
        port,
        key: presented,
        opened,
        task,
    }
}

#[test]
#[ignore = "needs a flushable Redis on REDISCAT_LIVE_URL"]
fn a_tunnel_carries_redis_traffic_once_its_host_key_is_trusted() {
    let sandbox = Sandbox::new();
    // SAFETY: this file holds a single test, so no other test thread exists;
    // the runtime that spawns worker threads is created after this line, and
    // those threads only ever read the environment the code under test asks for.
    unsafe { std::env::set_var("HOME", &sandbox.home) };

    tokio::runtime::Runtime::new()
        .expect("a tokio runtime")
        .block_on(async {
            let (target_host, target_port, redis_password) = live_redis();
            let bastion = start_bastion().await;

            let ssh = SshConfig {
                enabled: true,
                host: "127.0.0.1".into(),
                port: bastion.port,
                username: USER.into(),
                ..SshConfig::default()
            };
            let profile = ConnectionProfile {
                name: "Live ssh".into(),
                host: target_host,
                port: target_port,
                ssh: ssh.clone(),
                ..ConnectionProfile::default()
            };
            let secrets = ConnectSecrets {
                password: redis_password,
                ssh: Some(PASSWORD.into()),
            };

            // 1. A host that was never learned is refused with its fingerprint
            //    instead of being trusted on sight, and nothing is forwarded.
            let refused = match RedisSession::connect(&profile, &secrets).await {
                Ok(_) => panic!("an unknown host key must stop the tunnel"),
                Err(error) => error,
            };
            assert_eq!(refused.to_ipc().code, ErrorCode::SshHostKey, "{refused}");
            assert_eq!(
                bastion.opened.load(Ordering::SeqCst),
                0,
                "an untrusted host must not carry a single channel",
            );

            // 2. The fingerprint the prompt shows is the key the bastion really
            //    holds, and asking for it needs no login.
            let endpoint = SshEndpoint::new(&ssh, Some(PASSWORD));
            let seen = probe_host_key(&endpoint)
                .await
                .expect("a handshake needs no login");
            assert_eq!(seen, bastion.key, "the probe reports the key on offer");
            assert!(
                seen.fingerprint.starts_with("SHA256:"),
                "{}",
                seen.fingerprint
            );

            // 3. Confirming that key writes the line a later connection reads.
            let recorded = trust_host_key(&endpoint, &seen)
                .await
                .expect("the confirmed key is written down");
            assert_eq!(recorded, seen);
            let known_hosts = std::fs::read_to_string(sandbox.known_hosts())
                .expect("trusting a host creates known_hosts");
            assert!(
                known_hosts.contains(&format!("[127.0.0.1]:{}", bastion.port)),
                "{known_hosts}",
            );

            // 4. With the host trusted, the same profile reaches Redis through
            //    the forward — and the channel is what carried it.
            let mut session = RedisSession::connect(&profile, &secrets)
                .await
                .expect("a trusted host carries the tunnel");
            session.ping().await.expect("PING crosses the forward");
            assert!(
                bastion.opened.load(Ordering::SeqCst) > 0,
                "the traffic went through a direct-tcpip channel",
            );

            let key = format!("rediscat:live-ssh:{}", std::process::id());
            let mut connection = session.inner();
            let stored: String = redis::cmd("SET")
                .arg(&key)
                .arg("through-a-tunnel")
                .query_async(&mut connection)
                .await
                .expect("SET through the tunnel");
            assert_eq!(stored, "OK");
            let echoed: String = redis::cmd("GET")
                .arg(&key)
                .query_async(&mut connection)
                .await
                .expect("GET through the tunnel");
            assert_eq!(echoed, "through-a-tunnel");
            let _: i64 = redis::cmd("DEL")
                .arg(&key)
                .query_async(&mut connection)
                .await
                .expect("the probe key is removed");
            drop(connection);

            // 5. A wrong secret is a refused login — the same fact as a refused
            //    Redis password — rather than a tunnel that looks broken.
            let stale = ConnectSecrets {
                password: secrets.password.clone(),
                ssh: Some("not-the-password".into()),
            };
            let refused = match RedisSession::connect(&profile, &stale).await {
                Ok(_) => panic!("a refused login must not open a session"),
                Err(error) => error,
            };
            assert_eq!(refused.to_ipc().code, ErrorCode::AuthFailed, "{refused}");
        });
}
