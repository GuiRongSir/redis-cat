use redis::{ErrorKind, ServerErrorKind};
use redis_ssh::SshError;
use rediscat_sdk::{ErrorCode, IpcError};

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("invalid configuration: {0}")]
    InvalidConfig(String),
    #[error("connection failed: {0}")]
    Connection(String),
    #[error("authentication failed: {0}")]
    Auth(String),
    #[error("timeout: {0}")]
    Timeout(String),
    #[error("unsupported: {0}")]
    Unsupported(String),
    #[error(transparent)]
    Redis(#[from] redis::RedisError),
    // Boxed because the error is carried through every async frame of a
    // connection attempt, and SSH failures dwarf the others in size.
    #[error(transparent)]
    Ssh(Box<SshError>),
}

impl From<SshError> for CoreError {
    fn from(error: SshError) -> Self {
        Self::Ssh(Box::new(error))
    }
}

impl CoreError {
    /// Whether the server turned the credentials away, as opposed to not having
    /// answered at all. Callers that hold more than one set of credentials use
    /// this to decide whether trying the other set is worth a round trip.
    pub fn is_auth(&self) -> bool {
        matches!(self.to_ipc().code, ErrorCode::AuthFailed)
    }

    pub fn to_ipc(&self) -> IpcError {
        match self {
            Self::InvalidConfig(message) => IpcError::new(ErrorCode::InvalidConfig, message),
            Self::Connection(message) => IpcError::new(ErrorCode::ConnectionRefused, message),
            Self::Auth(message) => IpcError::new(ErrorCode::AuthFailed, message),
            Self::Timeout(message) => IpcError::new(ErrorCode::Timeout, message),
            Self::Unsupported(message) => IpcError::new(ErrorCode::Unsupported, message),
            // A host key that is unknown or changed is not a broken tunnel: the
            // user has to look at the fingerprint before anything is trusted,
            // so it gets a code of its own instead of a generic SSH failure.
            // A refused login is the same fact as a refused password — the
            // secret is missing or stale — so it reads as one to the UI, which
            // then offers to collect it again.
            Self::Ssh(error) => {
                let code = if error.is_host_key() {
                    ErrorCode::SshHostKey
                } else if error.is_login() {
                    ErrorCode::AuthFailed
                } else {
                    ErrorCode::SshError
                };
                IpcError::new(code, error.to_string())
            }
            Self::Redis(error) => {
                let code = classify_redis_error(error);
                // A redis error's own description is `<kind>: <detail>`, and that
                // kind is this crate's label — nobody can act on `ResponseError`,
                // while the server's sentence after it is the whole of the news.
                // An error with no reply behind it (an IO failure) has no detail
                // to show, so the full description stays.
                let message = error
                    .detail()
                    .map(str::to_string)
                    .unwrap_or_else(|| error.to_string());
                IpcError::new(code, message).with_detail(error.to_string())
            }
        }
    }
}

fn classify_redis_error(error: &redis::RedisError) -> ErrorCode {
    // `NOAUTH` (no password sent) and `WRONGPASS` arrive as extension replies
    // whose kind is not `AuthenticationFailed`, so the code is what tells them
    // apart from an ordinary server refusal.
    if matches!(error.code(), Some("NOAUTH" | "WRONGPASS")) {
        return ErrorCode::AuthFailed;
    }
    match error.kind() {
        ErrorKind::AuthenticationFailed => ErrorCode::AuthFailed,
        ErrorKind::InvalidClientConfig => ErrorCode::InvalidConfig,
        ErrorKind::UnexpectedReturnType => ErrorCode::WrongType,
        ErrorKind::Io => classify_io_error(error),
        ErrorKind::Server(ServerErrorKind::ReadOnly) => ErrorCode::ReadOnly,
        ErrorKind::Server(ServerErrorKind::NoPerm) => ErrorCode::NoPermission,
        ErrorKind::Server(ServerErrorKind::CrossSlot) => ErrorCode::InvalidConfig,
        ErrorKind::MasterNameNotFoundBySentinel
        | ErrorKind::NoValidReplicasFoundBySentinel
        | ErrorKind::EmptySentinelList => ErrorCode::InvalidConfig,
        _ => ErrorCode::ServerError,
    }
}

fn classify_io_error(error: &redis::RedisError) -> ErrorCode {
    let message = error.to_string().to_ascii_lowercase();
    if message.contains("timed out") || message.contains("timeout") {
        ErrorCode::Timeout
    } else if is_tls_failure(&message) {
        ErrorCode::TlsError
    } else if message.contains("failed to lookup")
        || message.contains("name or service not known")
        || message.contains("nodename nor servname")
        || message.contains("dns")
    {
        ErrorCode::DnsFailed
    } else {
        ErrorCode::ConnectionRefused
    }
}

/// A handshake the chain or the server refused is not a refused socket: the
/// address answered, and "connection refused" would send the user looking at
/// the wrong thing. rustls words these as a certificate complaint or as the
/// alert the peer sent before closing.
fn is_tls_failure(message: &str) -> bool {
    ["certificate", "handshake", "fatal alert", "tls"]
        .iter()
        .any(|marker| message.contains(marker))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsupported_maps_to_stable_code() {
        let error = CoreError::Unsupported("cluster".into());
        assert_eq!(error.to_ipc().code, ErrorCode::Unsupported);
    }

    #[test]
    fn an_auth_rejection_reads_as_one_whichever_way_it_arrives() {
        assert!(CoreError::Auth("invalid password".into()).is_auth());
        let rejected = redis::RedisError::from((ErrorKind::AuthenticationFailed, "WRONGPASS"));
        assert!(CoreError::Redis(rejected).is_auth());
        assert!(!CoreError::Timeout("no answer".into()).is_auth());
    }

    #[test]
    fn a_missing_password_or_bad_login_is_an_auth_failure() {
        // No password was sent: the server answers a command with `NOAUTH`,
        // which arrives as an extension reply rather than a handshake refusal.
        let value = redis::parse_redis_value(b"-NOAUTH Authentication required.\r\n")
            .expect("a NOAUTH reply parses");
        let server_error = match value {
            redis::Value::ServerError(error) => error,
            other => panic!("expected an error reply, got {other:?}"),
        };
        let error = CoreError::Redis(server_error.into());
        assert_eq!(error.to_ipc().code, ErrorCode::AuthFailed);
        assert!(error.is_auth());

        let value = redis::parse_redis_value(
            b"-WRONGPASS invalid username-password pair or user is disabled.\r\n",
        )
        .expect("a WRONGPASS reply parses");
        let server_error = match value {
            redis::Value::ServerError(error) => error,
            other => panic!("expected an error reply, got {other:?}"),
        };
        let error = CoreError::Redis(server_error.into());
        assert_eq!(error.to_ipc().code, ErrorCode::AuthFailed);
        assert!(error.is_auth());
    }

    #[test]
    fn a_refused_command_is_not_a_refused_login() {
        // Redis answers `NOPERM` when the account authenticated but its ACL
        // rules do not cover the command or the key.
        let denied = redis::RedisError::from((
            ErrorKind::Server(ServerErrorKind::NoPerm),
            "NOPERM this user has no permissions to run the 'set' command",
        ));
        let error = CoreError::Redis(denied);
        assert_eq!(error.to_ipc().code, ErrorCode::NoPermission);
        assert!(!error.is_auth());
    }

    #[test]
    fn a_server_reply_shows_the_reply_and_not_the_drivers_own_label() {
        // What the user was being handed for every refused command: the crate's
        // error kind in front of the reply that actually explains anything. Built
        // from the bytes a server really sends, since the shape of the description
        // differs between the driver's own errors and its parsing of a reply.
        let value = redis::parse_redis_value(b"-ERR Unsupported CONFIG parameter: rdbchecksum\r\n")
            .expect("a plain error reply parses");
        let server_error = match value {
            redis::Value::ServerError(error) => error,
            other => panic!("expected an error reply, got {other:?}"),
        };
        let ipc = CoreError::Redis(server_error.into()).to_ipc();
        assert_eq!(ipc.message, "Unsupported CONFIG parameter: rdbchecksum");
        // The kind is not lost, it just moved to the field nobody reads aloud.
        assert!(
            ipc.detail
                .as_ref()
                .is_some_and(|detail| detail.starts_with("ResponseError:")),
            "{:?}",
            ipc.detail
        );
    }

    #[test]
    fn an_error_with_no_reply_behind_it_keeps_its_full_description() {
        // An IO failure carries no server sentence, so the detail is empty and the
        // only words left are the whole description — dropping it would leave the
        // user staring at a bare category name.
        let error = redis::RedisError::from(std::io::Error::other("no route to host"));
        let ipc = CoreError::Redis(error).to_ipc();
        assert!(ipc.message.contains("no route to host"), "{ipc:?}");
    }

    #[test]
    fn io_errors_are_classified_from_message() {
        let error = redis::RedisError::from((ErrorKind::Io, "timed out"));
        assert_eq!(classify_redis_error(&error), ErrorCode::Timeout);

        let error = redis::RedisError::from((ErrorKind::Io, "connection refused"));
        assert_eq!(classify_redis_error(&error), ErrorCode::ConnectionRefused);
    }

    #[test]
    fn a_handshake_refusal_reads_as_a_tls_failure() {
        // Wording taken from rustls: an unverified chain, and the alert a server
        // sends when it wanted a client certificate and got none.
        for message in [
            "invalid peer certificate: UnknownIssuer",
            "received fatal alert: CertificateRequired",
        ] {
            let error = redis::RedisError::from((ErrorKind::Io, message));
            assert_eq!(
                classify_redis_error(&error),
                ErrorCode::TlsError,
                "{message}"
            );
        }
    }
}
