use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use redis::aio::{ConnectionLike, ConnectionManager, ConnectionManagerConfig};
use redis::cluster::ClusterClientBuilder;
use redis::sentinel::{SentinelClientBuilder, SentinelServerType};
use redis::{
    ClientTlsConfig, Cmd, ErrorKind, IntoConnectionInfo, Pipeline, RedisError, RedisFuture,
    TlsCertificates, TlsMode, Value,
};
use redis_ssh::{SshEndpoint, SshTunnel};
use rediscat_sdk::{
    ClusterTopology, CommandResult, CommandValue, ConnectionMode, ConnectionProfile, EndpointKind,
    KeyType, KeyValue, PingResult, SentinelMaster, SentinelTopology, TlsConfig,
};
use url::Url;

use crate::sentinel::{SentinelRecord, build_sentinel_topology, is_unknown_master, master_of};
use crate::{CoreError, InfoSnapshot, build_cluster_topology};

/// A multiplexed Redis session. Cloning is cheap and shares the underlying pool.
#[derive(Clone)]
pub struct RedisSession {
    pub(crate) connection: SessionConnection,
    /// Present only for sessions that reach their server through an SSH tunnel.
    /// The forward lives exactly as long as the last clone of the session, so a
    /// pooled connection never finds its local port gone.
    tunnel: Option<Arc<SshTunnel>>,
}

/// The secrets one connection can need: the Redis password, and the SSH login
/// password (or private key passphrase) that only a tunnelled profile uses.
#[derive(Debug, Clone, Default)]
pub struct ConnectSecrets {
    pub password: Option<String>,
    pub ssh: Option<String>,
}

impl ConnectSecrets {
    /// The common case: a direct connection, which has nothing but a Redis password.
    pub fn with_password(password: Option<&str>) -> Self {
        Self {
            password: password.map(str::to_owned),
            ssh: None,
        }
    }

    pub fn password(&self) -> Option<&str> {
        self.password.as_deref().filter(|value| !value.is_empty())
    }

    pub fn ssh(&self) -> Option<&str> {
        self.ssh.as_deref().filter(|value| !value.is_empty())
    }
}

/// A profile that names a socket this machine can actually open, and the tunnel
/// that makes the address true when the profile goes through a bastion.
pub(crate) struct Reached {
    pub profile: ConnectionProfile,
    pub tunnel: Option<Arc<SshTunnel>>,
}

/// One argument of a command the app assembles rather than one the user typed:
/// text, or the raw bytes a decoded payload was packed back into.
///
/// `execute` takes `&[String]`, which caps every argument at valid UTF-8 — right
/// for a console line, wrong for a collection member that holds compressed
/// bytes. Those writes need an argument that reaches `redis-rs` as bytes.
#[derive(Clone, Copy)]
pub enum CommandArg<'a> {
    Text(&'a str),
    Bytes(&'a [u8]),
}

/// The socket itself: a pooled link to one server, or a cluster router that
/// keeps its own link to every master.
///
/// Both speak `ConnectionLike`, so every command in this crate is written once
/// and lands on whichever the user connected with.
#[derive(Clone)]
enum SessionLink {
    Standalone(ConnectionManager),
    Cluster(redis::cluster_async::ClusterConnection),
}

impl ConnectionLike for SessionLink {
    fn req_packed_command<'a>(&'a mut self, cmd: &'a Cmd) -> RedisFuture<'a, Value> {
        match self {
            Self::Standalone(connection) => connection.req_packed_command(cmd),
            Self::Cluster(connection) => connection.req_packed_command(cmd),
        }
    }

    fn req_packed_commands<'a>(
        &'a mut self,
        pipeline: &'a Pipeline,
        offset: usize,
        count: usize,
    ) -> RedisFuture<'a, Vec<Value>> {
        match self {
            Self::Standalone(connection) => connection.req_packed_commands(pipeline, offset, count),
            Self::Cluster(connection) => connection.req_packed_commands(pipeline, offset, count),
        }
    }

    fn get_db(&self) -> i64 {
        match self {
            Self::Standalone(connection) => connection.get_db(),
            Self::Cluster(connection) => connection.get_db(),
        }
    }
}

/// A session's link, plus the deadline every command on that profile runs under.
///
/// The profile's execution timeout is enforced here rather than at the many call
/// sites that issue commands: each of them reaches the server through this
/// `ConnectionLike`, so one wrapper covers all of them — a pipeline step in a
/// rebuild, a `SCAN` batch, a one-off read alike.
#[derive(Clone)]
pub struct SessionConnection {
    link: SessionLink,
    /// `None` when the profile sets no execution timeout (`exec_timeout_ms == 0`).
    exec_timeout: Option<Duration>,
}

impl SessionConnection {
    fn new(link: SessionLink, exec_timeout_ms: u64) -> Self {
        Self {
            link,
            exec_timeout: (exec_timeout_ms > 0).then(|| Duration::from_millis(exec_timeout_ms)),
        }
    }
}

impl ConnectionLike for SessionConnection {
    fn req_packed_command<'a>(&'a mut self, cmd: &'a Cmd) -> RedisFuture<'a, Value> {
        Box::pin(async move {
            let limit = self.exec_timeout;
            within(limit, self.link.req_packed_command(cmd)).await
        })
    }

    fn req_packed_commands<'a>(
        &'a mut self,
        pipeline: &'a Pipeline,
        offset: usize,
        count: usize,
    ) -> RedisFuture<'a, Vec<Value>> {
        Box::pin(async move {
            let limit = self.exec_timeout;
            let work = self.link.req_packed_commands(pipeline, offset, count);
            within(limit, work).await
        })
    }

    fn get_db(&self) -> i64 {
        self.link.get_db()
    }
}

/// Awaits one round trip, giving up once the profile's deadline passes.
///
/// The error keeps the wording `classify_io_error` looks for, so a run that ran
/// out of time reports as a timeout rather than as a refused socket.
async fn within<T>(
    limit: Option<Duration>,
    work: impl Future<Output = redis::RedisResult<T>>,
) -> redis::RedisResult<T> {
    let Some(limit) = limit else {
        return work.await;
    };
    match tokio::time::timeout(limit, work).await {
        Ok(result) => result,
        Err(_) => Err(RedisError::from((
            ErrorKind::Io,
            "execution timed out",
            format!("the server did not answer within {limit:?}"),
        ))),
    }
}

/// The pool's own timeouts, spelled out rather than inherited.
///
/// A manager opened without a configuration carries redis-rs' defaults: one
/// second to connect, and — the one that bites — half a second to answer every
/// command. Half a second is no server's budget: a `SCAN`, a `DUMP` or a
/// `DBSIZE` against a host across a public network outlasts it now and then, and
/// the bare `timed out` that comes back reads as if the connection were gone.
/// How long one command may wait is the profile's own decision, and it is
/// enforced by `SessionConnection`; the pool only needs to know how long a
/// connection attempt may take.
fn pool_config(connect: Duration) -> ConnectionManagerConfig {
    ConnectionManagerConfig::new()
        .set_connection_timeout(Some(connect))
        .set_response_timeout(None)
}

/// Result of one cursor step: `cursor == 0` means the iteration is complete.
pub struct ScanBatch {
    pub cursor: u64,
    pub keys: Vec<String>,
}

impl RedisSession {
    pub async fn connect(
        profile: &ConnectionProfile,
        secrets: &ConnectSecrets,
    ) -> Result<Self, CoreError> {
        let reached = Self::reach(profile, secrets).await?;
        let mut session = Self::connect_reached(&reached.profile, secrets.password()).await?;
        session.tunnel = reached.tunnel;
        Ok(session)
    }

    /// Where this profile's server actually listens from this machine: the
    /// profile's own address, or the loopback port of a forward through
    /// `ssh.host`.
    ///
    /// The sockets a session cannot share — pub/sub and `MONITOR` — resolve
    /// their endpoint the same way, and keep the returned tunnel alive, so a
    /// tunnelled connection is tunneled everywhere.
    pub(crate) async fn reach(
        profile: &ConnectionProfile,
        secrets: &ConnectSecrets,
    ) -> Result<Reached, CoreError> {
        if !profile.ssh.enabled {
            return Ok(Reached {
                profile: profile.clone(),
                tunnel: None,
            });
        }
        // A socket is opened on this machine; there is no TCP host at the far
        // end for a forward to point at.
        if profile.endpoint == EndpointKind::Unix {
            return Err(CoreError::Unsupported(
                "a unix socket is opened directly on this machine, so there is nothing for an SSH tunnel to forward; switch the connection to TCP to tunnel it".into(),
            ));
        }
        if profile.mode != ConnectionMode::Standalone {
            return Err(refuse_tunnelled_mode(profile.mode));
        }
        // A certificate names the server, and behind a tunnel the only name on
        // the wire is 127.0.0.1 — which no server certificate was issued for.
        // Refusing here beats a verification failure the user cannot read.
        if profile.tls.enabled && !profile.tls.insecure {
            return Err(CoreError::Unsupported(format!(
                "a TLS certificate for {} cannot be checked through an SSH tunnel, which presents the server as 127.0.0.1; allow invalid certificates on this connection to tunnel it",
                profile.host.trim()
            )));
        }

        let endpoint = SshEndpoint::new(&profile.ssh, secrets.ssh()).with_timeout(
            Duration::from_millis(profile.connect_timeout_ms.clamp(500, 60_000)),
        );
        let tunnel = SshTunnel::open(&endpoint, profile.host.trim(), profile.port).await?;
        let mut forwarded = profile.clone();
        forwarded.host = "127.0.0.1".to_string();
        forwarded.port = tunnel.local_port();
        Ok(Reached {
            profile: forwarded,
            tunnel: Some(Arc::new(tunnel)),
        })
    }

    async fn connect_reached(
        profile: &ConnectionProfile,
        password: Option<&str>,
    ) -> Result<Self, CoreError> {
        let certificates = tls_certificates(&profile.tls).await?;
        if profile.mode == ConnectionMode::Sentinel {
            return Self::connect_sentinel(profile, password, certificates).await;
        }

        let url = build_redis_url(profile, password)?;
        if profile.mode == ConnectionMode::Cluster {
            return Self::connect_cluster(profile, &url, certificates).await;
        }
        Self::connect_url_with_timeout(
            &url,
            profile.connect_timeout_ms,
            profile.exec_timeout_ms,
            certificates,
        )
        .await
    }

    /// Opens a cluster router from one seed node.
    ///
    /// The seed is only a way in: the router reads the slot table and keeps a
    /// link to each master itself, following `MOVED` as the cluster reslots.
    async fn connect_cluster(
        profile: &ConnectionProfile,
        url: &str,
        certificates: Option<TlsCertificates>,
    ) -> Result<Self, CoreError> {
        let timeout = Duration::from_millis(profile.connect_timeout_ms.clamp(500, 60_000));
        install_tls_backend();
        let mut builder =
            ClusterClientBuilder::new(vec![url.to_string()]).connection_timeout(timeout);
        // The certificates are for every node the router meets, not just the
        // seed it was handed.
        if let Some(certificates) = certificates {
            builder = builder.certs(certificates);
        }
        let client = builder
            .build()
            .map_err(|error| CoreError::InvalidConfig(error.to_string()))?;
        let connection = tokio::time::timeout(timeout, client.get_async_connection())
            .await
            .map_err(|_| CoreError::Timeout(format!("connection timed out after {timeout:?}")))??;
        Ok(Self {
            connection: SessionConnection::new(
                SessionLink::Cluster(connection),
                profile.exec_timeout_ms,
            ),
            tunnel: None,
        })
    }

    /// Resolves the master through the sentinels and opens the same pooled
    /// connection a standalone server gets.
    ///
    /// The address the sentinel hands back is not taken on trust: the resolution
    /// asks the server behind it whether it considers itself master, so a
    /// sentinel mid-failover cannot point this client at a node it has just
    /// demoted. Reconnecting is what picks up a completed failover — the
    /// resolution happens again then, and lands on whoever is master now.
    async fn connect_sentinel(
        profile: &ConnectionProfile,
        password: Option<&str>,
        certificates: Option<TlsCertificates>,
    ) -> Result<Self, CoreError> {
        let master_name = profile
            .sentinel_master
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .ok_or_else(|| {
                CoreError::InvalidConfig(
                    "a sentinel connection needs the master name to watch".into(),
                )
            })?;
        // The profile's host and port are one sentinel's. A sentinel answers no
        // SELECT, so its address carries no database.
        let mut seed = profile.clone();
        seed.db = 0;
        let seed_url = build_redis_url(&seed, password)?;
        let address = seed_url
            .as_str()
            .into_connection_info()
            .map_err(|error| CoreError::InvalidConfig(error.to_string()))?
            .addr()
            .clone();

        // The same credentials go to the sentinels and to the masters they name:
        // a deployment either shares one account or leaves both open.
        let username = profile
            .username
            .as_deref()
            .filter(|username| !username.is_empty());
        let password = password.filter(|password| !password.is_empty());
        let mut builder =
            SentinelClientBuilder::new(vec![address], master_name, SentinelServerType::Master)
                .map_err(|error| CoreError::InvalidConfig(error.to_string()))?
                .set_client_to_redis_db(i64::from(profile.db));
        if let Some(username) = username {
            builder = builder
                .set_client_to_redis_username(username)
                .set_client_to_sentinel_username(username);
        }
        if let Some(password) = password {
            builder = builder
                .set_client_to_redis_password(password)
                .set_client_to_sentinel_password(password);
        }
        if profile.tls.enabled {
            let mode = if profile.tls.insecure {
                TlsMode::Insecure
            } else {
                TlsMode::Secure
            };
            builder = builder.set_client_to_redis_tls_mode(mode);
        }
        if let Some(certificates) = certificates {
            builder = builder
                .set_client_to_redis_certificates(certificates.clone())
                .set_client_to_sentinel_certificates(certificates);
        }

        let timeout = Duration::from_millis(profile.connect_timeout_ms.clamp(500, 60_000));
        let mut sentinel = builder
            .build()
            .map_err(|error| CoreError::InvalidConfig(error.to_string()))?;
        let client = tokio::time::timeout(timeout, sentinel.async_get_client())
            .await
            .map_err(|_| {
                CoreError::Timeout(format!("sentinel lookup timed out after {timeout:?}"))
            })?
            .map_err(CoreError::Redis)?;
        let connection = tokio::time::timeout(
            timeout,
            client.get_connection_manager_with_config(pool_config(timeout)),
        )
        .await
        .map_err(|_| CoreError::Timeout(format!("connection timed out after {timeout:?}")))??;
        Ok(Self {
            connection: SessionConnection::new(
                SessionLink::Standalone(connection),
                profile.exec_timeout_ms,
            ),
            tunnel: None,
        })
    }

    /// A session with the sentinel itself rather than with the master it watches.
    ///
    /// Sentinels are commonly open while the servers they watch are not, and a
    /// sentinel with no password of its own rejects an `AUTH` it was never asked
    /// for — so the unauthenticated attempt goes first and the profile's
    /// password follows only when the sentinel turns it away for wanting one.
    pub async fn connect_sentinel_seed(
        profile: &ConnectionProfile,
        password: Option<&str>,
    ) -> Result<Self, CoreError> {
        // A sentinel is asked for the master's address, but the address it
        // answers with is a different socket from the one a forward would
        // expose, so a tunnel here would quietly be ignored.
        if profile.ssh.enabled {
            return Err(refuse_tunnelled_mode(ConnectionMode::Sentinel));
        }
        let mut seed = profile.clone();
        seed.db = 0;
        match Self::connect_seed_url(&seed, None).await {
            Ok(session) => Ok(session),
            Err(wanted) if wanted.is_auth() => match password {
                Some(password) => Self::connect_seed_url(&seed, Some(password)).await,
                None => Err(wanted),
            },
            Err(wanted) => Err(wanted),
        }
    }

    async fn connect_seed_url(
        profile: &ConnectionProfile,
        password: Option<&str>,
    ) -> Result<Self, CoreError> {
        let url = build_redis_url(profile, password)?;
        let certificates = tls_certificates(&profile.tls).await?;
        Self::connect_url_with_timeout(
            &url,
            profile.connect_timeout_ms,
            profile.exec_timeout_ms,
            certificates,
        )
        .await
    }

    pub async fn connect_url(url: &str) -> Result<Self, CoreError> {
        Self::connect_url_with_timeout(url, 5_000, 0, None).await
    }

    async fn connect_url_with_timeout(
        url: &str,
        timeout_ms: u64,
        exec_timeout_ms: u64,
        certificates: Option<TlsCertificates>,
    ) -> Result<Self, CoreError> {
        install_tls_backend();
        let client = match certificates {
            // A certificate can only be presented after the address has been
            // read out of the URL, which is why the client is rebuilt here
            // rather than opened with `Client::open`.
            Some(certificates) => {
                let opened = redis::Client::open(url)
                    .map_err(|error| CoreError::InvalidConfig(error.to_string()))?;
                redis::Client::build_with_tls(opened.get_connection_info().clone(), certificates)
                    .map_err(|error| CoreError::InvalidConfig(error.to_string()))?
            }
            None => redis::Client::open(url)
                .map_err(|error| CoreError::InvalidConfig(error.to_string()))?,
        };
        let timeout = Duration::from_millis(timeout_ms.clamp(500, 60_000));
        // The manager retries every attempt it makes, a refused password
        // included, so a server that turned the credentials away would read as
        // a timeout by the time the retries ran out. One plain, single-attempt
        // link first turns that refusal into its own error and an unreachable
        // address into the socket's own complaint. The manager then opens the
        // link it keeps, which costs one handshake more on a healthy server.
        //
        // The probe spells its timeouts out: a bare `AsyncConnectionConfig`
        // carries redis-rs' own one-second connection budget, which a TLS
        // handshake may spend before the address has answered.
        let probe_config = redis::AsyncConnectionConfig::new()
            .set_connection_timeout(Some(timeout))
            .set_response_timeout(None);
        let probe = client.get_multiplexed_async_connection_with_config(&probe_config);
        match tokio::time::timeout(timeout, probe).await {
            Ok(Ok(connection)) => drop(connection),
            Ok(Err(error)) => return Err(error.into()),
            Err(_) => {
                return Err(CoreError::Timeout(format!(
                    "the server did not accept a connection within {timeout:?}"
                )));
            }
        }
        let connection = tokio::time::timeout(
            timeout,
            client.get_connection_manager_with_config(pool_config(timeout)),
        )
        .await
        .map_err(|_| CoreError::Timeout(format!("connection timed out after {timeout:?}")))??;
        Ok(Self {
            connection: SessionConnection::new(
                SessionLink::Standalone(connection),
                exec_timeout_ms,
            ),
            tunnel: None,
        })
    }

    pub async fn ping(&mut self) -> Result<u64, CoreError> {
        let started = Instant::now();
        let pong: String = redis::cmd("PING").query_async(&mut self.connection).await?;
        if pong != "PONG" {
            return Err(CoreError::Connection(format!(
                "unexpected PING response: {pong}"
            )));
        }
        Ok(started.elapsed().as_millis() as u64)
    }

    pub async fn info(&mut self, section: Option<&str>) -> Result<InfoSnapshot, CoreError> {
        let mut command = redis::cmd("INFO");
        if let Some(section) = section {
            command.arg(section);
        }
        let raw: String = command.query_async(&mut self.connection).await?;
        Ok(InfoSnapshot::parse(raw))
    }

    pub async fn config_get(&mut self, parameter: &str) -> Result<Vec<String>, CoreError> {
        let values = redis::cmd("CONFIG")
            .arg("GET")
            .arg(parameter)
            .query_async::<Vec<String>>(&mut self.connection)
            .await?;
        Ok(values)
    }

    /// One `SCAN` step against the session's current database. Never use
    /// `KEYS *`: the cursor keeps server-side work bounded per call.
    pub async fn scan(&mut self, cursor: u64, count: u64) -> Result<ScanBatch, CoreError> {
        let (next_cursor, keys) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("COUNT")
            .arg(count)
            .query_async::<(u64, Vec<String>)>(&mut self.connection)
            .await?;
        Ok(ScanBatch {
            cursor: next_cursor,
            keys,
        })
    }

    pub async fn dbsize(&mut self) -> Result<u64, CoreError> {
        Ok(redis::cmd("DBSIZE")
            .query_async(&mut self.connection)
            .await?)
    }

    /// Point this session at another numbered database in place.
    ///
    /// Only a standalone server has more than one; a cluster refuses `SELECT`,
    /// which is why the callers that walk every database never ask a cluster
    /// to. Switching reuses the same socket rather than opening one per number.
    pub async fn select(&mut self, db: u8) -> Result<(), CoreError> {
        let _: redis::Value = redis::cmd("SELECT")
            .arg(db)
            .query_async(&mut self.connection)
            .await?;
        Ok(())
    }

    /// One `SCAN cursor MATCH <pattern> COUNT <count>` step. Server-side glob
    /// filtering keeps huge keyspaces affordable: only matching names cross
    /// the wire, and the cursor bounds each round trip. `cursor == 0` means the
    /// whole keyspace has been walked.
    pub async fn scan_match(
        &mut self,
        cursor: u64,
        pattern: &str,
        count: u64,
    ) -> Result<ScanBatch, CoreError> {
        let (next_cursor, keys) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(pattern)
            .arg("COUNT")
            .arg(count)
            .query_async::<(u64, Vec<String>)>(&mut self.connection)
            .await?;
        Ok(ScanBatch {
            cursor: next_cursor,
            keys,
        })
    }

    /// Batched `TYPE` + `PTTL` for one page of keys, each pipelined in a
    /// single round trip. Keys that vanished mid-flight report `none` / `-2`.
    pub async fn fetch_meta(
        &mut self,
        keys: &[String],
    ) -> Result<HashMap<String, (KeyType, i64)>, CoreError> {
        if keys.is_empty() {
            return Ok(HashMap::new());
        }
        let mut type_pipe = redis::pipe();
        for key in keys {
            type_pipe.cmd("TYPE").arg(key);
        }
        let types: Vec<String> = type_pipe.query_async(&mut self.connection).await?;

        let mut ttl_pipe = redis::pipe();
        for key in keys {
            ttl_pipe.cmd("PTTL").arg(key);
        }
        let ttls: Vec<i64> = ttl_pipe.query_async(&mut self.connection).await?;

        let mut meta = HashMap::with_capacity(keys.len());
        for ((key, raw_type), ttl_ms) in keys.iter().zip(types).zip(ttls) {
            meta.insert(key.clone(), (KeyType::from_redis_type(&raw_type), ttl_ms));
        }
        Ok(meta)
    }

    /// Batched `TYPE` only for one chunk of keys, in a single pipeline round
    /// trip. Returns one entry per key, in order; vanished keys read back as
    /// `none`. Used to build a type histogram over a batch selection.
    pub async fn fetch_types(&mut self, keys: &[String]) -> Result<Vec<KeyType>, CoreError> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let mut type_pipe = redis::pipe();
        for key in keys {
            type_pipe.cmd("TYPE").arg(key);
        }
        let raw: Vec<String> = type_pipe.query_async(&mut self.connection).await?;
        Ok(raw
            .into_iter()
            .map(|t| KeyType::from_redis_type(&t))
            .collect())
    }

    /// Batched `MEMORY USAGE` for one chunk of keys, in a single pipeline round
    /// trip. A key that vanished reads back nil; a server (or proxy) that does
    /// not know the command fails the whole batch, which the caller takes as
    /// "no byte figures" rather than as a failed analysis.
    pub async fn fetch_usage(&mut self, keys: &[String]) -> Result<Vec<Option<u64>>, CoreError> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let mut usage_pipe = redis::pipe();
        for key in keys {
            usage_pipe.cmd("MEMORY").arg("USAGE").arg(key);
        }
        Ok(usage_pipe.query_async(&mut self.connection).await?)
    }

    /// Run one command per entry as a single pipelined round trip, reading each
    /// reply as an integer. `Nil` and non-integer replies read as `0`, which is
    /// what the bulk key actions count from: `DEL`, `UNLINK`, `COPY`, `PEXPIRE`,
    /// `PERSIST` and `RENAMENX` all answer 1 or 0 per key.
    ///
    /// One round trip for the whole chunk is the point: a bulk action over a
    /// large selection otherwise spends its time waiting on the socket, one key
    /// at a time, while the window waits on it.
    ///
    /// A command that errors fails the whole call, so a server that does not
    /// know the command (an old `COPY`) still says so. Use
    /// [`Self::pipeline_ints_lenient`] when an error is an expected answer.
    pub async fn pipeline_ints(&mut self, commands: &[Vec<String>]) -> Result<Vec<i64>, CoreError> {
        self.run_int_pipeline(commands, false).await
    }

    /// The same pipeline, with each command's error counted as `0` instead of
    /// failing the chunk.
    ///
    /// `RENAMENX` answers an error, not a 0, when its source has vanished since
    /// the selection was made. That is one key losing a race, not a broken
    /// batch: the other nine hundred names beside it must still be renamed.
    pub async fn pipeline_ints_lenient(
        &mut self,
        commands: &[Vec<String>],
    ) -> Result<Vec<i64>, CoreError> {
        self.run_int_pipeline(commands, true).await
    }

    async fn run_int_pipeline(
        &mut self,
        commands: &[Vec<String>],
        lenient: bool,
    ) -> Result<Vec<i64>, CoreError> {
        if commands.is_empty() {
            return Ok(Vec::new());
        }
        let mut pipe = redis::pipe();
        if lenient {
            // Per-command errors come back in place, as replies, not as a failed
            // call: the caller counts the ones that answered 1.
            pipe.ignore_errors();
        }
        for args in commands {
            let Some((name, rest)) = args.split_first() else {
                continue;
            };
            let mut command = pipe.cmd(name);
            for argument in rest {
                command = command.arg(argument);
            }
        }
        let replies: Vec<redis::Value> = pipe.query_async(&mut self.connection).await?;
        Ok(replies
            .into_iter()
            .map(|value| match value {
                redis::Value::Int(count) => count,
                redis::Value::Okay => 1,
                _ => 0,
            })
            .collect())
    }

    pub async fn execute(&mut self, args: &[String]) -> Result<CommandResult, CoreError> {
        let Some((name, rest)) = args.split_first() else {
            return Err(CoreError::InvalidConfig("empty command".into()));
        };
        let mut command = redis::cmd(name);
        for argument in rest {
            command.arg(argument);
        }

        let started = Instant::now();
        let value: redis::Value = command.query_async(&mut self.connection).await?;
        Ok(CommandResult {
            elapsed_ms: started.elapsed().as_millis() as u64,
            value: convert_value(value),
        })
    }

    /// Run one command whose arguments may be bytes, and drop the reply.
    ///
    /// A typed write only has to learn whether the server took the command, so
    /// this is `execute` with the argument type widened.
    pub async fn execute_args(
        &mut self,
        name: &str,
        args: &[CommandArg<'_>],
    ) -> Result<(), CoreError> {
        let mut command = redis::cmd(name);
        for argument in args {
            match argument {
                CommandArg::Text(value) => command.arg(value),
                CommandArg::Bytes(value) => command.arg(value),
            };
        }
        let _: Value = command.query_async(&mut self.connection).await?;
        Ok(())
    }

    /// `SET` with a payload that is not text. A decoded value goes back through
    /// the decoder's own encoder, so what lands in the key is the compressed or
    /// base64 form again — bytes the text command path cannot carry.
    pub async fn set_binary(
        &mut self,
        key: &str,
        data: &[u8],
        ttl_ms: Option<i64>,
    ) -> Result<(), CoreError> {
        let mut command = redis::cmd("SET");
        command.arg(key).arg(data);
        // `SET` clears any TTL, so it is re-applied in the same round trip.
        if let Some(ms) = ttl_ms.filter(|ms| *ms > 0) {
            command.arg("PX").arg(ms);
        }
        let _: redis::Value = command.query_async(&mut self.connection).await?;
        Ok(())
    }

    /// Collect the handful of facts the UI needs right after a handshake:
    /// round-trip latency, server version, replication role and database count.
    pub async fn describe(&mut self) -> Result<PingResult, CoreError> {
        let latency_ms = self.ping().await?;
        let info = self.info(None).await?;
        // A cluster reports a database count in its config while `SELECT` of
        // anything but zero is refused, so the count is taken from the mode the
        // server names rather than from `CONFIG GET databases`.
        let databases = if info.redis_mode() == Some("cluster") {
            1
        } else {
            self.config_get("databases")
                .await
                .ok()
                .and_then(|values| values.get(1).and_then(|value| value.parse().ok()))
                .unwrap_or(16)
        };

        Ok(PingResult {
            latency_ms,
            server_version: info.server_version().map(str::to_string),
            role: info.role().map(str::to_string),
            databases,
        })
    }

    pub fn inner(&self) -> SessionConnection {
        self.connection.clone()
    }

    /// The cluster's own view of itself: `CLUSTER INFO` for the slot and node
    /// counts, `CLUSTER NODES` for the members. Both are answered by any node,
    /// since every node holds the same config epoch view.
    pub async fn cluster_topology(&mut self) -> Result<ClusterTopology, CoreError> {
        let info: String = redis::cmd("CLUSTER")
            .arg("INFO")
            .query_async(&mut self.connection)
            .await?;
        let nodes: String = redis::cmd("CLUSTER")
            .arg("NODES")
            .query_async(&mut self.connection)
            .await?;
        Ok(build_cluster_topology(&info, &nodes))
    }

    /// Which hash slot a key maps to, asked of the server — so hash tags, and
    /// any future change to the slot function, are the server's to define.
    pub async fn cluster_keyslot(&mut self, key: &str) -> Result<u16, CoreError> {
        let slot: u32 = redis::cmd("CLUSTER")
            .arg("KEYSLOT")
            .arg(key)
            .query_async(&mut self.connection)
            .await?;
        u16::try_from(slot)
            .map_err(|_| CoreError::Connection(format!("server reported slot {slot}, above 16383")))
    }

    /// The groups this sentinel watches, each with the address it sends clients
    /// to right now.
    ///
    /// `SENTINEL MASTERS` is answered by the sentinel itself, so this is the one
    /// question that can be asked before the name of a group is known — the
    /// state a new profile is in while its master name is still being filled
    /// in. An empty answer is a sentinel watching nothing yet, not a failure:
    /// a sentinel starts before it is told about a group.
    pub async fn sentinel_groups(&mut self) -> Result<Vec<SentinelMaster>, CoreError> {
        let records: Vec<SentinelRecord> = redis::cmd("SENTINEL")
            .arg("MASTERS")
            .query_async(&mut self.connection)
            .await?;
        Ok(records.iter().map(master_of).collect())
    }

    /// What the sentinels believe about one master, read from a sentinel.
    ///
    /// The session has to be one made by [`RedisSession::connect_sentinel_seed`]:
    /// a master answers nothing about who watches it, and `SENTINEL` is a command
    /// only a sentinel running in sentinel mode accepts.
    pub async fn sentinel_topology(
        &mut self,
        master_name: &str,
    ) -> Result<SentinelTopology, CoreError> {
        let master = self.sentinel_master_record(master_name).await?;
        // A sentinel watching no such master has no replicas or peers to name
        // for it either, so the two remaining questions are not worth asking.
        if master.is_none() {
            return Ok(build_sentinel_topology(master_name, None, &[], &[]));
        }
        let replicas = self.sentinel_records("REPLICAS", master_name).await?;
        let peers = self.sentinel_records("SENTINELS", master_name).await?;
        Ok(build_sentinel_topology(
            master_name,
            master.as_ref(),
            &replicas,
            &peers,
        ))
    }

    /// Asks a sentinel to fail over now: it picks the replica with the best
    /// replication offset and promotes it, without waiting for a timeout.
    ///
    /// The acknowledgement only says the request was accepted. The promotion is
    /// agreed between the sentinels afterwards, so a caller that wants to see
    /// the result reads the topology again.
    pub async fn sentinel_failover(&mut self, master_name: &str) -> Result<(), CoreError> {
        let reply: String = redis::cmd("SENTINEL")
            .arg("FAILOVER")
            .arg(master_name)
            .query_async(&mut self.connection)
            .await?;
        if reply != "OK" {
            return Err(CoreError::Connection(format!(
                "SENTINEL FAILOVER answered {reply} instead of OK"
            )));
        }
        Ok(())
    }

    /// Makes a sentinel forget the masters whose names match `pattern` and
    /// rediscover them from the other sentinels and from `INFO`. Answers how
    /// many masters were reset.
    pub async fn sentinel_reset(&mut self, pattern: &str) -> Result<u32, CoreError> {
        let reset: u32 = redis::cmd("SENTINEL")
            .arg("RESET")
            .arg(pattern)
            .query_async(&mut self.connection)
            .await?;
        Ok(reset)
    }

    /// The master's own record, or `None` when this sentinel watches no name of
    /// that kind. Redis answers an unknown name with an error rather than with a
    /// nil, so the absence is read here instead of looking like a broken link.
    async fn sentinel_master_record(
        &mut self,
        master_name: &str,
    ) -> Result<Option<SentinelRecord>, CoreError> {
        let outcome: Result<SentinelRecord, redis::RedisError> = redis::cmd("SENTINEL")
            .arg("MASTER")
            .arg(master_name)
            .query_async(&mut self.connection)
            .await;
        match outcome {
            Ok(record) if record.is_empty() => Ok(None),
            Ok(record) => Ok(Some(record)),
            Err(error) if is_unknown_master(&error) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// The list of servers behind `SENTINEL REPLICAS` or `SENTINEL SENTINELS`,
    /// which is empty rather than missing when the master stands alone.
    async fn sentinel_records(
        &mut self,
        command: &str,
        master_name: &str,
    ) -> Result<Vec<SentinelRecord>, CoreError> {
        let outcome: Result<Vec<SentinelRecord>, redis::RedisError> = redis::cmd("SENTINEL")
            .arg(command)
            .arg(master_name)
            .query_async(&mut self.connection)
            .await;
        match outcome {
            Ok(records) => Ok(records),
            Err(error) if is_unknown_master(&error) => Ok(Vec::new()),
            Err(error) => Err(error.into()),
        }
    }
}

/// Build a Redis URL from a profile. Secrets are percent-encoded by the URL crate.
pub fn build_redis_url(
    profile: &ConnectionProfile,
    password: Option<&str>,
) -> Result<String, CoreError> {
    if profile.endpoint == EndpointKind::Unix {
        return build_unix_url(profile, password);
    }
    let host = profile.host.trim();
    if host.is_empty() {
        return Err(CoreError::InvalidConfig("host must not be empty".into()));
    }
    if profile.port == 0 {
        return Err(CoreError::InvalidConfig("port must not be zero".into()));
    }

    let scheme = if profile.tls.enabled {
        "rediss"
    } else {
        "redis"
    };
    // `Url::set_host` wants IPv6 literals wrapped in brackets.
    let bare_host = host
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host);
    let host_for_url = if bare_host.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("[{bare_host}]")
    } else {
        bare_host.to_string()
    };
    let mut url = Url::parse(&format!("{scheme}://localhost"))
        .map_err(|error| CoreError::InvalidConfig(error.to_string()))?;
    url.set_host(Some(&host_for_url))
        .map_err(|_| CoreError::InvalidConfig(format!("invalid host: {host}")))?;
    url.set_port(Some(profile.port))
        .map_err(|_| CoreError::InvalidConfig(format!("invalid port: {}", profile.port)))?;

    let username = profile
        .username
        .as_deref()
        .filter(|username| !username.is_empty());
    if let Some(username) = username {
        url.set_username(username)
            .map_err(|_| CoreError::InvalidConfig("invalid username".into()))?;
    }
    if let Some(password) = password.filter(|password| !password.is_empty()) {
        if username.is_none() {
            url.set_username("")
                .map_err(|_| CoreError::InvalidConfig("invalid username".into()))?;
        }
        url.set_password(Some(password))
            .map_err(|_| CoreError::InvalidConfig("invalid password".into()))?;
    }

    url.set_path(&format!(
        "/{}",
        // A cluster has one database and refuses `SELECT` of any other, so the
        // saved profile's database is not carried into the URL.
        if profile.mode == ConnectionMode::Cluster {
            0
        } else {
            profile.db
        }
    ));
    // `rediss://…#insecure` is how redis-rs spells "accept the certificate it
    // presents": both the name and the chain stop being checked, which is why
    // the UI warns before this is switched on.
    if profile.tls.enabled && profile.tls.insecure {
        url.set_fragment(Some("insecure"));
    }
    Ok(url.to_string())
}

/// The URL for a profile that reaches its server through a Unix domain socket.
///
/// redis-rs spells one as `redis+unix:///<path>` with the database and the
/// credentials in the query string, because the authority of such a URL is
/// empty. A socket hides one server on this machine: it has no host for a
/// cluster or a sentinel to resolve and no address for a certificate, so those
/// combinations are refused here rather than at the socket.
fn build_unix_url(
    profile: &ConnectionProfile,
    password: Option<&str>,
) -> Result<String, CoreError> {
    if profile.mode != ConnectionMode::Standalone {
        return Err(CoreError::Unsupported(
            "a unix socket reaches one server on this machine, so cluster and sentinel mode need a TCP address".into(),
        ));
    }
    if profile.tls.enabled {
        return Err(CoreError::Unsupported(
            "a unix socket stays on this machine and cannot be wrapped in TLS".into(),
        ));
    }
    if profile.ssh.enabled {
        return Err(CoreError::Unsupported(
            "a unix socket is opened directly on this machine, so there is nothing for an SSH tunnel to forward".into(),
        ));
    }
    let path = profile
        .socket_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| CoreError::InvalidConfig("socket path must not be empty".into()))?;
    if !path.starts_with('/') {
        return Err(CoreError::InvalidConfig(format!(
            "socket path must be absolute: {path}"
        )));
    }
    let mut url = Url::parse("redis+unix:///")
        .map_err(|error| CoreError::InvalidConfig(error.to_string()))?;
    url.set_path(path);
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("db", &profile.db.to_string());
        if let Some(username) = profile.username.as_deref().filter(|name| !name.is_empty()) {
            query.append_pair("user", username);
        }
        if let Some(password) = password.filter(|password| !password.is_empty()) {
            query.append_pair("pass", password);
        }
    }
    Ok(url.to_string())
}

/// The certificates a profile names, if any: a private CA to trust instead of
/// the system store, and a pair to present when the server asks who is calling.
///
/// Paths are read here rather than in the form so that a connection is the thing
/// that fails when a file is missing, named by the path that was expected.
async fn tls_certificates(tls: &TlsConfig) -> Result<Option<TlsCertificates>, CoreError> {
    if !tls.enabled {
        return Ok(None);
    }
    let ca = tls
        .ca_cert_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty());
    let certificate = tls
        .client_cert_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty());
    let key = tls
        .client_key_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty());

    let client_tls = match (certificate, key) {
        (None, None) => None,
        (Some(certificate), Some(key)) => Some(ClientTlsConfig {
            client_cert: read_pem(certificate, "client certificate").await?,
            client_key: read_pem(key, "client private key").await?,
        }),
        (Some(_), None) => {
            return Err(CoreError::InvalidConfig(
                "a client certificate needs the private key that goes with it".into(),
            ));
        }
        (None, Some(_)) => {
            return Err(CoreError::InvalidConfig(
                "a client private key needs the certificate that goes with it".into(),
            ));
        }
    };
    let root_cert = match ca {
        Some(path) => Some(read_pem(path, "CA certificate").await?),
        None => None,
    };

    if client_tls.is_none() && root_cert.is_none() {
        return Ok(None);
    }
    Ok(Some(TlsCertificates {
        client_tls,
        root_cert,
    }))
}

async fn read_pem(path: &str, what: &str) -> Result<Vec<u8>, CoreError> {
    tokio::fs::read(path).await.map_err(|error| {
        CoreError::InvalidConfig(format!("the {what} at {path} could not be read: {error}"))
    })
}

/// rustls refuses to guess which crypto backend to use when the crate was built
/// with more than one, and redis-rs builds it with none at all — unless the
/// application names one, the first TLS handshake panics instead of failing.
/// The workspace turns `ring` on for that reason; installing it here makes the
/// choice independent of which feature the surrounding binary happened to unify.
fn install_tls_backend() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// Connect, ping and collect the few facts the UI needs on the first connection.
pub async fn test_connection(
    profile: &ConnectionProfile,
    secrets: &ConnectSecrets,
) -> Result<PingResult, CoreError> {
    let mut session = RedisSession::connect(profile, secrets).await?;
    session.describe().await
}

/// One forward carries one host and port, so a mode that discovers its servers
/// at connect time has nowhere to put the tunnel. Refusing is the only honest
/// answer: ignoring the switch would silently send traffic around the bastion.
fn refuse_tunnelled_mode(mode: ConnectionMode) -> CoreError {
    let name = match mode {
        ConnectionMode::Cluster => "cluster",
        ConnectionMode::Sentinel => "sentinel",
        ConnectionMode::Standalone => "standalone",
    };
    CoreError::Unsupported(format!(
        "an SSH tunnel reaches a single server, so {name} mode cannot be tunnelled; connect to that server directly"
    ))
}

fn convert_value(value: redis::Value) -> CommandValue {
    match value {
        redis::Value::Nil => CommandValue::Empty,
        redis::Value::Int(value) => CommandValue::Integer { value },
        redis::Value::BulkString(bytes) => CommandValue::String {
            value: String::from_utf8_lossy(&bytes).into_owned(),
        },
        redis::Value::Array(items) => CommandValue::Array {
            value: items.into_iter().map(convert_value).collect(),
        },
        redis::Value::SimpleString(value) => CommandValue::Status { value },
        redis::Value::Okay => CommandValue::Status {
            value: "OK".to_string(),
        },
        redis::Value::Map(items) => CommandValue::Map {
            value: items
                .into_iter()
                .map(|(key, value)| KeyValue {
                    key: value_to_text(&key),
                    value: convert_value(value),
                })
                .collect(),
        },
        redis::Value::Set(items) => CommandValue::Array {
            value: items.into_iter().map(convert_value).collect(),
        },
        redis::Value::Double(value) => CommandValue::String {
            value: value.to_string(),
        },
        redis::Value::Boolean(value) => CommandValue::String {
            value: value.to_string(),
        },
        redis::Value::VerbatimString { text, .. } => CommandValue::String { value: text },
        redis::Value::BigNumber(value) => CommandValue::String {
            value: value.to_string(),
        },
        redis::Value::Attribute { data, .. } => convert_value(*data),
        redis::Value::Push { data, .. } => CommandValue::Array {
            value: data.into_iter().map(convert_value).collect(),
        },
        redis::Value::ServerError(error) => CommandValue::Error {
            message: error.to_string(),
        },
        other => CommandValue::String {
            value: format!("{other:?}"),
        },
    }
}

fn value_to_text(value: &redis::Value) -> String {
    match value {
        redis::Value::BulkString(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        redis::Value::SimpleString(value) => value.clone(),
        redis::Value::Int(value) => value.to_string(),
        redis::Value::Double(value) => value.to_string(),
        redis::Value::Boolean(value) => value.to_string(),
        redis::Value::Nil => "(nil)".to_string(),
        other => format!("{other:?}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> ConnectionProfile {
        ConnectionProfile {
            host: "127.0.0.1".into(),
            port: 6379,
            ..ConnectionProfile::default()
        }
    }

    #[test]
    fn builds_basic_url() {
        let url = build_redis_url(&profile(), None).expect("url");
        assert_eq!(url, "redis://127.0.0.1:6379/0");
    }

    #[test]
    fn encodes_credentials_and_selects_db() {
        let profile = ConnectionProfile {
            username: Some("ada@example.com".into()),
            db: 3,
            ..profile()
        };
        let url = build_redis_url(&profile, Some("p@ss word")).expect("url");
        assert!(url.starts_with("redis://ada%40example.com:p%40ss%20word@127.0.0.1:6379/3"));
    }

    #[test]
    fn tls_uses_rediss_scheme() {
        let mut profile = profile();
        profile.tls.enabled = true;
        let url = build_redis_url(&profile, None).expect("url");
        assert!(url.starts_with("rediss://"));
    }

    #[test]
    fn a_cluster_url_only_ever_asks_for_database_zero() {
        // The saved profile may still carry a database from when the server was
        // reachable standalone; a cluster would refuse the `SELECT`.
        let profile = ConnectionProfile {
            db: 7,
            mode: ConnectionMode::Cluster,
            ..profile()
        };
        assert_eq!(
            build_redis_url(&profile, None).expect("url"),
            "redis://127.0.0.1:6379/0"
        );
    }

    #[test]
    fn ipv6_hosts_are_bracketed() {
        let profile = ConnectionProfile {
            host: "::1".into(),
            ..profile()
        };
        let url = build_redis_url(&profile, None).expect("url");
        assert_eq!(url, "redis://[::1]:6379/0");
    }

    #[test]
    fn the_pool_is_spelled_its_own_timeouts() {
        // Left to itself a manager inherits half a second for every reply, which
        // a remote server outlasts on an ordinary command.
        let config = pool_config(Duration::from_secs(5));
        assert_eq!(config.connection_timeout(), Some(Duration::from_secs(5)));
        assert_eq!(config.response_timeout(), None);
    }

    #[tokio::test]
    async fn a_plain_profile_carries_no_certificates() {
        let certificates = tls_certificates(&TlsConfig::default())
            .await
            .expect("a profile with no paths needs no files");
        assert!(certificates.is_none());
    }

    #[tokio::test]
    async fn a_client_certificate_without_its_key_is_refused() {
        let tls = TlsConfig {
            enabled: true,
            client_cert_path: Some("/nowhere/client.crt".into()),
            ..TlsConfig::default()
        };
        let error = tls_certificates(&tls)
            .await
            .err()
            .expect("half a client identity is not a client identity");
        assert!(matches!(error, CoreError::InvalidConfig(_)), "{error}");
    }

    #[tokio::test]
    async fn a_missing_certificate_file_is_named_in_the_failure() {
        let tls = TlsConfig {
            enabled: true,
            ca_cert_path: Some("/nowhere/ca.crt".into()),
            ..TlsConfig::default()
        };
        let error = tls_certificates(&tls)
            .await
            .err()
            .expect("no file, no chain");
        assert!(error.to_string().contains("/nowhere/ca.crt"), "{error}");
    }

    #[tokio::test]
    async fn a_ca_and_a_client_pair_are_read_from_disk() {
        let root = std::env::temp_dir().join(format!("rediscat-tls-{}", std::process::id()));
        std::fs::create_dir_all(&root).expect("a scratch directory");
        let ca = root.join("ca.pem");
        let certificate = root.join("client.pem");
        let key = root.join("client.key");
        std::fs::write(&ca, b"CA").expect("a CA file");
        std::fs::write(&certificate, b"CERT").expect("a certificate");
        std::fs::write(&key, b"KEY").expect("a key");

        let tls = TlsConfig {
            enabled: true,
            ca_cert_path: Some(ca.display().to_string()),
            client_cert_path: Some(certificate.display().to_string()),
            client_key_path: Some(key.display().to_string()),
            ..TlsConfig::default()
        };
        let certificates = tls_certificates(&tls)
            .await
            .expect("three readable files")
            .expect("certificates to present");
        let _ = std::fs::remove_dir_all(&root);

        assert_eq!(certificates.root_cert.as_deref(), Some(&b"CA"[..]));
        let client = certificates.client_tls.expect("a client identity");
        assert_eq!(client.client_cert, b"CERT");
        assert_eq!(client.client_key, b"KEY");
    }

    #[test]
    fn rejects_empty_host() {
        let profile = ConnectionProfile {
            host: "  ".into(),
            ..profile()
        };
        assert!(matches!(
            build_redis_url(&profile, None),
            Err(CoreError::InvalidConfig(_))
        ));
    }

    fn socket_profile(path: &str) -> ConnectionProfile {
        ConnectionProfile {
            endpoint: EndpointKind::Unix,
            socket_path: Some(path.into()),
            ..profile()
        }
    }

    #[test]
    fn builds_a_socket_url_with_its_database_and_credentials() {
        let profile = ConnectionProfile {
            db: 3,
            username: Some("ada".into()),
            ..socket_profile("/var/run/redis/redis.sock")
        };
        let url = build_redis_url(&profile, Some("p@ss word")).expect("url");
        assert!(
            url.starts_with("redis+unix:///var/run/redis/redis.sock?"),
            "{url}"
        );
        assert!(url.contains("db=3"), "{url}");
        assert!(url.contains("user=ada"), "{url}");
        assert!(url.contains("pass=p%40ss+word"), "{url}");
    }

    #[test]
    fn a_socket_url_carries_no_credentials_it_was_not_given() {
        let url = build_redis_url(&socket_profile("/tmp/redis.sock"), None).expect("url");
        assert_eq!(url, "redis+unix:///tmp/redis.sock?db=0");
    }

    #[test]
    fn a_socket_path_has_to_be_absolute() {
        let error = build_redis_url(&socket_profile("run/redis.sock"), None).unwrap_err();
        assert!(matches!(error, CoreError::InvalidConfig(_)), "{error}");
    }

    #[test]
    fn a_missing_socket_path_is_refused() {
        let profile = ConnectionProfile {
            socket_path: None,
            ..socket_profile("/tmp/redis.sock")
        };
        assert!(matches!(
            build_redis_url(&profile, None),
            Err(CoreError::InvalidConfig(_))
        ));
    }

    #[test]
    fn a_socket_cannot_carry_a_discovered_mode_or_tls() {
        let cluster = ConnectionProfile {
            mode: ConnectionMode::Cluster,
            ..socket_profile("/tmp/redis.sock")
        };
        assert!(matches!(
            build_redis_url(&cluster, None),
            Err(CoreError::Unsupported(_))
        ));

        let tls = ConnectionProfile {
            tls: TlsConfig {
                enabled: true,
                ..TlsConfig::default()
            },
            ..socket_profile("/tmp/redis.sock")
        };
        assert!(matches!(
            build_redis_url(&tls, None),
            Err(CoreError::Unsupported(_))
        ));
    }

    #[tokio::test]
    async fn a_socket_is_not_tunnelled() {
        let profile = ConnectionProfile {
            ssh: rediscat_sdk::SshConfig {
                enabled: true,
                host: "bastion.example.com".into(),
                username: "deploy".into(),
                ..rediscat_sdk::SshConfig::default()
            },
            ..socket_profile("/tmp/redis.sock")
        };
        let error = RedisSession::reach(&profile, &ConnectSecrets::default())
            .await
            .err()
            .expect("a socket has no far end to forward");
        assert!(matches!(error, CoreError::Unsupported(_)), "{error}");
    }

    fn tunnelled(mode: ConnectionMode) -> ConnectionProfile {
        ConnectionProfile {
            mode,
            ssh: rediscat_sdk::SshConfig {
                enabled: true,
                host: "bastion.example.com".into(),
                username: "deploy".into(),
                ..rediscat_sdk::SshConfig::default()
            },
            ..profile()
        }
    }

    #[tokio::test]
    async fn a_mode_that_discovers_its_servers_is_refused_a_tunnel() {
        // One forward lands on one address, so a cluster or a sentinel cannot
        // be reached through it. Refusing beats opening the switch and quietly
        // sending the traffic around the bastion.
        for mode in [ConnectionMode::Cluster, ConnectionMode::Sentinel] {
            let error = RedisSession::reach(&tunnelled(mode), &ConnectSecrets::default())
                .await
                .err()
                .unwrap_or_else(|| panic!("{mode:?} should be refused a tunnel"));
            assert_eq!(error.to_ipc().code, rediscat_sdk::ErrorCode::Unsupported);
        }
    }

    #[tokio::test]
    async fn a_verified_certificate_is_refused_a_tunnel() {
        // Behind a tunnel the server can only be met as 127.0.0.1, a name no
        // certificate was issued for, so the check could not mean anything.
        let mut profile = tunnelled(ConnectionMode::Standalone);
        profile.tls.enabled = true;
        let error = RedisSession::reach(&profile, &ConnectSecrets::default())
            .await
            .err()
            .expect("a certificate cannot be verified through a tunnel");
        assert_eq!(error.to_ipc().code, rediscat_sdk::ErrorCode::Unsupported);
    }

    #[test]
    fn an_insecure_tls_profile_says_so_in_the_url() {
        let mut profile = profile();
        profile.tls.enabled = true;
        assert_eq!(
            build_redis_url(&profile, None).expect("url"),
            "rediss://127.0.0.1:6379/0"
        );
        profile.tls.insecure = true;
        assert_eq!(
            build_redis_url(&profile, None).expect("url"),
            "rediss://127.0.0.1:6379/0#insecure"
        );
    }
}
