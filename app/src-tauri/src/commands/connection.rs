use std::sync::Arc;

use redis_core::{ConnectSecrets, InfoSnapshot, RedisSession};
use rediscat_sdk::{
    ConnectionMode, ConnectionProfile, ConnectionRuntime, ErrorCode, IpcError, PingResult,
};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, State};
use uuid::Uuid;

use crate::runtime::build_runtime;
use crate::state::AppState;
use crate::storage::secret::{SecretCipher, SecretError};
use crate::storage::sqlite::StorageError;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveConnectionInput {
    pub profile: ConnectionProfile,
    /// New password. `None` keeps the stored secret untouched.
    #[serde(default)]
    pub password: Option<String>,
    /// Explicitly forget the stored password.
    #[serde(default)]
    pub clear_password: bool,
    /// New SSH secret: the login password, or the private key's passphrase.
    /// `None` keeps whatever is stored.
    #[serde(default)]
    pub ssh_secret: Option<String>,
    /// Explicitly forget the stored SSH secret.
    #[serde(default)]
    pub clear_ssh_secret: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestInput {
    pub profile: ConnectionProfile,
    /// Password entered in the dialog. When absent the stored secret is used.
    #[serde(default)]
    pub password: Option<String>,
    /// SSH secret entered in the dialog. When absent the stored one is used.
    #[serde(default)]
    pub ssh_secret: Option<String>,
}

/// One connection's secrets as an export file carries them. Both values are
/// sealed for the file, never the plain ones: an exported document leaves this
/// machine's key behind, so it holds a cipher a second install can open.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretBundle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_secret: Option<String>,
}

/// A file's sealed secrets opened for writing, with the count this build could
/// not read — a value sealed by a later version, or not sealed at all.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsealedSecretBundle {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_secret: Option<String>,
    pub unreadable: u32,
}

/// What to do with a stored secret.
enum SecretAction {
    Keep,
    Set(String),
    Clear,
}

impl SecretAction {
    fn resolve(secret: Option<String>, clear: bool) -> Self {
        if clear {
            return Self::Clear;
        }
        match secret {
            Some(secret) if secret.is_empty() => Self::Clear,
            Some(secret) => Self::Set(secret),
            None => Self::Keep,
        }
    }

    /// The blob to write: `None` means "leave the stored one alone",
    /// `Some(None)` wipes it, `Some(Some(_))` replaces it.
    fn seal(
        self,
        secrets: &crate::storage::secret::SecretCipher,
    ) -> Result<Option<Option<String>>, IpcError> {
        match self {
            Self::Keep => Ok(None),
            Self::Clear => Ok(Some(None)),
            Self::Set(secret) => Ok(Some(Some(secrets.seal(&secret).map_err(secret_error)?))),
        }
    }
}

#[tauri::command]
pub async fn connection_list(
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionProfile>, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    run_blocking(move || profiles.list().map_err(storage_error)).await
}

#[tauri::command]
pub async fn connection_save(
    state: State<'_, AppState>,
    input: SaveConnectionInput,
) -> Result<ConnectionProfile, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    let secrets = state.secrets.clone();

    run_blocking(move || {
        let mut profile = input.profile;
        if profile.id.is_nil() {
            profile.id = Uuid::new_v4();
        }
        let profile_id = profile.id;

        // `None` means the stored blob stays as it is; `Some(..)` rewrites it.
        // Not remembering is authoritative here in Rust: it always drops every
        // stored secret, so a leftover blob can never be used behind the UI's
        // back. Only when remembering do we honour the typed/clear action.
        let (next_blob, next_ssh) = if profile.remember_password {
            (
                SecretAction::resolve(input.password, input.clear_password).seal(&secrets)?,
                SecretAction::resolve(input.ssh_secret, input.clear_ssh_secret).seal(&secrets)?,
            )
        } else {
            (Some(None), Some(None))
        };

        if next_blob.is_none() {
            profile.has_password = profiles
                .password_blob(profile_id)
                .map_err(storage_error)?
                .is_some();
        } else {
            profile.has_password = next_blob.as_ref().is_some_and(|blob| blob.is_some());
        }
        if next_ssh.is_none() {
            profile.ssh.has_password = profiles
                .ssh_password_blob(profile_id)
                .map_err(storage_error)?
                .is_some();
        } else {
            profile.ssh.has_password = next_ssh.as_ref().is_some_and(|blob| blob.is_some());
        }

        let saved = profiles.upsert(profile).map_err(storage_error)?;
        if let Some(blob) = &next_blob {
            profiles
                .set_password_blob(profile_id, blob.as_deref())
                .map_err(storage_error)?;
        }
        if let Some(blob) = &next_ssh {
            profiles
                .set_ssh_password_blob(profile_id, blob.as_deref())
                .map_err(storage_error)?;
        }
        Ok(saved)
    })
    .await
}

#[tauri::command]
pub async fn connection_delete(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<bool, IpcError> {
    let profiles = Arc::clone(&state.profiles);

    let removed = run_blocking(move || {
        // The encrypted blob lives in the same row, so deleting it is enough.
        let removed = profiles.delete(id).map_err(storage_error)?;
        Ok(removed)
    })
    .await?;

    if removed {
        // Dropping the connection closes every per-database pool, and any
        // index built from them must go as well.
        state.sessions.remove(id);
        state.keyspaces.clear(id);
        state.archive.forget_connection(id);
        state.bulk.forget_connection(id);
        state.migrate.forget_connection(id);
        state.metrics.forget(id);
        crate::commands::pubsub::drop_connection(&app, &state.pubsub, id);
        crate::commands::monitor::drop_connection(&app, &state.monitors, id);
        announce_closed(&app, id);
    }
    Ok(removed)
}

/// The remembered secrets of these connections, sealed for an export file.
/// Answers one bundle per id, in that order. An id that is gone, or a secret
/// this machine cannot open, answers an empty bundle: one unreadable password
/// must not cost the rest of the file.
#[tauri::command]
pub async fn connection_export_secrets(
    state: State<'_, AppState>,
    ids: Vec<Uuid>,
) -> Result<Vec<SecretBundle>, IpcError> {
    let profiles = Arc::clone(&state.profiles);
    let local = state.secrets.clone();

    run_blocking(move || {
        let portable = SecretCipher::portable();
        let mut bundles = Vec::with_capacity(ids.len());
        for id in ids {
            let mut bundle = SecretBundle::default();
            if let Some(profile) = profiles.get(id).map_err(storage_error)? {
                // Not remembering is authoritative: a blob left behind by an
                // earlier save is not a secret the user asked to keep.
                if profile.remember_password {
                    let password = profiles.password_blob(id).map_err(storage_error)?;
                    bundle.password = seal_for_file(password, &local, &portable)?;
                    let ssh = profiles.ssh_password_blob(id).map_err(storage_error)?;
                    bundle.ssh_secret = seal_for_file(ssh, &local, &portable)?;
                }
            }
            bundles.push(bundle);
        }
        Ok(bundles)
    })
    .await
}

/// Opens the sealed secrets an imported file carries. Nothing here touches a
/// stored profile: a value that will not open is counted and dropped, so the
/// caller decides whether to keep the connection without its password.
#[tauri::command]
pub fn connection_unseal_secrets(inputs: Vec<SecretBundle>) -> Vec<UnsealedSecretBundle> {
    let portable = SecretCipher::portable();
    inputs
        .into_iter()
        .map(|bundle| open_for_write(&portable, bundle))
        .collect()
}

/// Re-seals one stored blob for a file. `None` means there is nothing this
/// machine can open; it is not an error, because the profile may have been
/// saved on another copy of this app.
fn seal_for_file(
    blob: Option<String>,
    local: &SecretCipher,
    portable: &SecretCipher,
) -> Result<Option<String>, IpcError> {
    let Some(blob) = blob else {
        return Ok(None);
    };
    match local.open(&blob) {
        Ok(plain) => Ok(Some(portable.seal_portable(&plain).map_err(secret_error)?)),
        Err(_) => Ok(None),
    }
}

fn open_for_write(portable: &SecretCipher, bundle: SecretBundle) -> UnsealedSecretBundle {
    let mut out = UnsealedSecretBundle::default();
    if let Some(blob) = bundle.password {
        match portable.open_portable(&blob) {
            Ok(plain) => out.password = Some(plain),
            Err(_) => out.unreadable += 1,
        }
    }
    if let Some(blob) = bundle.ssh_secret {
        match portable.open_portable(&blob) {
            Ok(plain) => out.ssh_secret = Some(plain),
            Err(_) => out.unreadable += 1,
        }
    }
    out
}

/// Resolve a stored profile together with every secret it needs: the Redis
/// password and, for a tunnelled profile, the SSH login secret. Both come from
/// the encrypted blobs in the local database, or from the password typed at
/// connect time for profiles that refuse to store one.
pub(crate) async fn resolve_credentials(
    state: &AppState,
    id: Uuid,
) -> Result<(ConnectionProfile, ConnectSecrets), IpcError> {
    let profiles = Arc::clone(&state.profiles);
    let secrets = state.secrets.clone();
    let sessions = Arc::clone(&state.sessions);
    run_blocking(move || {
        let profile = profiles
            .get(id)
            .map_err(storage_error)?
            .ok_or_else(|| not_found_error(id))?;
        let password = match sessions.transient_password(id) {
            Some(typed) => Some(typed),
            None => match profiles.password_blob(id).map_err(storage_error)? {
                Some(blob) => Some(secrets.open(&blob).map_err(secret_error)?),
                None => None,
            },
        };
        let ssh = match sessions.transient_ssh_secret(id) {
            Some(typed) => Some(typed),
            None => match profiles.ssh_password_blob(id).map_err(storage_error)? {
                Some(blob) => Some(secrets.open(&blob).map_err(secret_error)?),
                None => None,
            },
        };
        Ok::<_, IpcError>((profile, ConnectSecrets { password, ssh }))
    })
    .await
}

/// Whatever was built on a connection's sockets goes with it: the keyspace
/// index, a running migration, the metric feed and the two streaming sockets.
fn forget_derived(app: &tauri::AppHandle, state: &AppState, id: Uuid) {
    state.archive.forget_connection(id);
    state.bulk.forget_connection(id);
    state.migrate.forget_connection(id);
    state.metrics.forget(id);
    crate::commands::pubsub::drop_connection(app, &state.pubsub, id);
    crate::commands::monitor::drop_connection(app, &state.monitors, id);
}

/// Connect (or re-handshake an existing session) and register it for later use.
#[tauri::command]
pub async fn connection_connect(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    password: Option<String>,
    ssh_secret: Option<String>,
) -> Result<ConnectionRuntime, IpcError> {
    let (profile, mut secrets) = resolve_credentials(&state, id).await?;
    // A cluster holds one keyspace; SELECT of any other database is refused by
    // the server, so the profile's stored db is meaningless there.
    let default_db = if profile.mode == ConnectionMode::Cluster {
        0
    } else {
        profile.db
    };
    // A password typed now is only kept for this session, never written to disk.
    if let Some(typed) = password.filter(|value| !value.is_empty()) {
        state
            .sessions
            .set_transient_password(id, Some(typed.clone()));
        secrets.password = Some(typed);
    }
    if let Some(typed) = ssh_secret.filter(|value| !value.is_empty()) {
        state
            .sessions
            .set_transient_ssh_secret(id, Some(typed.clone()));
        secrets.ssh = Some(typed);
    }

    // A pooled session can outlive its socket: the server closes an idle
    // client, or the network goes away while a page sits open. So a handshake
    // that fails on the session already in the registry is worth one clean
    // reconnection — otherwise a reconnect after an idle timeout could never
    // succeed, and the user would have to remove the connection and add it
    // again by hand.
    let mut reused = true;
    let mut session = match state.sessions.get_session(id, default_db) {
        // A session already exists: reuse the pool but re-handshake so the
        // UI sees fresh facts.
        Some(session) => session,
        None => {
            reused = false;
            RedisSession::connect(&profile, &secrets)
                .await
                .map_err(|error| {
                    state.sessions.remove(id);
                    forget_derived(&app, &state, id);
                    error.to_ipc()
                })?
        }
    };

    let mut description = session.describe().await;
    if description.is_err() && reused {
        state.sessions.remove(id);
        forget_derived(&app, &state, id);
        session = RedisSession::connect(&profile, &secrets)
            .await
            .map_err(|error| error.to_ipc())?;
        description = session.describe().await;
    }

    match description {
        Ok(description) => {
            let runtime = build_runtime(id, &profile, &description);
            state.sessions.insert_session(id, default_db, session);
            state.sessions.insert_runtime(id, runtime.clone());
            tracing::info!(
                %id,
                server = runtime.server_version.as_deref().unwrap_or("?"),
                "session established"
            );
            Ok(runtime)
        }
        Err(error) => {
            // Drop the stale or failed session so the next attempt is clean.
            state.sessions.remove(id);
            forget_derived(&app, &state, id);
            Err(error.to_ipc())
        }
    }
}

/// Posted to every window when a session ends. The window that holds the tab
/// has already let it go; a window that was detached for it has nothing left to
/// show, so it closes and leaves the connection to the tabbed window.
const SESSION_CLOSED_EVENT: &str = "session://closed";

fn announce_closed(app: &tauri::AppHandle, id: Uuid) {
    if let Err(error) = app.emit(SESSION_CLOSED_EVENT, id.to_string()) {
        tracing::warn!(%error, %id, "session closure could not be announced");
    }
}

/// Close the live session for a connection. Returns whether one existed.
#[tauri::command]
pub async fn connection_disconnect(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<bool, IpcError> {
    let removed = state.sessions.remove(id);
    state.keyspaces.clear(id);
    state.archive.forget_connection(id);
    state.bulk.forget_connection(id);
    state.migrate.forget_connection(id);
    state.metrics.forget(id);
    crate::commands::pubsub::drop_connection(&app, &state.pubsub, id);
    crate::commands::monitor::drop_connection(&app, &state.monitors, id);
    if removed {
        tracing::info!(%id, "session closed");
        announce_closed(&app, id);
    }
    Ok(removed)
}

/// Current live state of a connection, if any. Lets the UI rehydrate tabs.
#[tauri::command]
pub async fn connection_status(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Option<ConnectionRuntime>, IpcError> {
    Ok(state.sessions.runtime(id))
}

/// All live sessions, used when the frontend restores its tab strip.
#[tauri::command]
pub async fn connection_active(
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionRuntime>, IpcError> {
    Ok(state.sessions.runtimes())
}

/// Rolled-up server facts for the per-connection status page. One full
/// `INFO` round trip covers every field (some managed servers reject
/// multi-section `INFO a b` forms, so no section argument is passed).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    pub redis_version: Option<String>,
    pub mode: Option<String>,
    pub role: Option<String>,
    pub uptime_seconds: u64,
    pub connected_clients: u64,
    pub keys: u64,
    pub used_memory_bytes: u64,
}

#[tauri::command]
pub async fn connection_server_info(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<ServerStatus, IpcError> {
    let mut session = state.sessions.any_session(id).ok_or_else(|| {
        IpcError::new(
            ErrorCode::NotFound,
            format!("no live session for connection {id}; connect first"),
        )
    })?;
    let info = session.info(None).await.map_err(|error| error.to_ipc())?;
    let number = |section: &str, key: &str| -> u64 {
        info.get(section, key)
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0)
    };
    Ok(ServerStatus {
        redis_version: info.server_version().map(str::to_string),
        mode: info.redis_mode().map(str::to_string),
        role: info.role().map(str::to_string),
        uptime_seconds: number("Server", "uptime_in_seconds"),
        connected_clients: number("Clients", "connected_clients"),
        keys: count_all_keys(&info),
        used_memory_bytes: number("Memory", "used_memory"),
    })
}

/// Sum of every database's keyspace, straight from the `# Keyspace` section.
fn count_all_keys(info: &InfoSnapshot) -> u64 {
    let Some(entries) = info
        .sections
        .get("Keyspace")
        .or_else(|| info.sections.get("keyspace"))
    else {
        return 0;
    };
    entries
        .values()
        .map(|value| {
            value
                .split(',')
                .find_map(|part| part.trim().strip_prefix("keys="))
                .and_then(|raw| raw.parse::<u64>().ok())
                .unwrap_or(0)
        })
        .sum()
}

#[cfg(test)]
mod status_tests {
    use super::*;

    #[test]
    fn server_info_counts_keys_across_databases() {
        let info = InfoSnapshot::parse(
            "# Server\r\nredis_version:7.2.4\r\nredis_mode:standalone\r\nuptime_in_seconds:86400\r\n\n# Clients\r\nconnected_clients:3\r\n\n# Memory\r\nused_memory:236871680\r\n\n# Replication\r\nrole:master\r\n\n# Keyspace\r\ndb0:keys=140000,expires=0,avg_ttl=0\r\ndb3:keys=1196,expires=2\r\n",
        );
        assert_eq!(info.server_version(), Some("7.2.4"));
        assert_eq!(count_all_keys(&info), 141196);
    }

    #[test]
    fn server_info_tolerates_missing_keyspace() {
        let info = InfoSnapshot::parse("# Server\r\nredis_version:7.0.0\r\n");
        assert_eq!(count_all_keys(&info), 0);
    }
}

#[tauri::command]
pub async fn connection_test(
    state: State<'_, AppState>,
    input: ConnectionTestInput,
) -> Result<PingResult, IpcError> {
    let profile = input.profile;
    // Saving a profile stores its secrets, so a test of an existing profile can
    // start from what is on disk and let the dialog's fields override it.
    let mut secrets = if profile.id.is_nil() {
        ConnectSecrets::default()
    } else {
        resolve_credentials(&state, profile.id).await?.1
    };
    if let Some(password) = input.password.filter(|value| !value.is_empty()) {
        secrets.password = Some(password);
    }
    if let Some(ssh) = input.ssh_secret.filter(|value| !value.is_empty()) {
        secrets.ssh = Some(ssh);
    }

    redis_core::test_connection(&profile, &secrets)
        .await
        .map_err(|error| error.to_ipc())
}

pub(crate) async fn run_blocking<T, F>(operation: F) -> Result<T, IpcError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, IpcError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| IpcError::internal(format!("background task failed: {error}")))?
}

pub(crate) fn storage_error(error: StorageError) -> IpcError {
    match error {
        StorageError::NotFound(id) => not_found_error(id),
        other => IpcError::internal(other.to_string()),
    }
}

pub(crate) fn not_found_error(id: impl std::fmt::Display) -> IpcError {
    IpcError::new(
        ErrorCode::NotFound,
        format!("connection profile {id} was not found"),
    )
}

pub(crate) fn secret_error(error: SecretError) -> IpcError {
    IpcError::internal(format!("stored secret unavailable: {error}"))
}
