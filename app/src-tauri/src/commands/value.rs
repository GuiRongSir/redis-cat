//! Value inspection, typed edits and key lifecycle operations.
//!
//! Every write goes through the same guard: a live session plus a stored
//! profile, and the profile's read-only flag is enforced here in Rust —
//! the UI can be tricked, this layer cannot.

use redis_core::{CommandArg, RedisSession};
use rediscat_sdk::{
    ConnectionMode, ConnectionProfile, ErrorCode, GeoRow, IpcError, ValueEnvelope, ValueFilter,
    ValueWriteOp,
};
use serde::Serialize;
use tauri::{AppHandle, State, WebviewWindow};
use uuid::Uuid;

use super::connection::{resolve_credentials, run_blocking, storage_error};
use super::export::choose_existing;
use super::keyspace::{ChangeKind, emit_changed};
use crate::state::AppState;

/// Marker used by the two-step LSET+LREM single-element deletion.
const DELETE_MARKER: &str = "__rediscat_delete__";

/// Largest file the "import data" button will hand to the editor.
const MAX_IMPORT_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyRenameResult {
    pub from: String,
    pub to: String,
}

/// Marker returned when a key is copied inside the same database.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyCopyResult {
    pub from: String,
    pub to: String,
}

fn no_session_error(id: Uuid) -> IpcError {
    IpcError::new(
        ErrorCode::NotFound,
        format!("no live session for connection {id}; connect first"),
    )
}

fn read_only_error() -> IpcError {
    IpcError::new(
        ErrorCode::ReadOnly,
        "connection is in read-only mode; disable it to write",
    )
}

/// A cluster serves exactly one keyspace, so every database number the caller
/// might carry — a profile saved before the mode changed, a browser still on
/// db 3 — addresses that one database and must not open another socket.
pub(crate) fn fold_db(state: &AppState, id: Uuid, db: u8) -> u8 {
    if db == 0 {
        return 0;
    }
    match state.sessions.runtime(id) {
        Some(runtime) if runtime.mode == ConnectionMode::Cluster => 0,
        _ => db,
    }
}

/// Reuse the cached session for `(id, db)`, or open a dedicated connection
/// pinned to that database and cache it. Requires a live connection so a
/// per-database socket is never opened before the app has handshaked.
pub(crate) async fn ensure_db_session(
    state: &AppState,
    id: Uuid,
    db: u8,
) -> Result<RedisSession, IpcError> {
    let db = fold_db(state, id, db);
    if let Some(session) = state.sessions.get_session(id, db) {
        return Ok(session);
    }
    if !state.sessions.contains(id) {
        return Err(no_session_error(id));
    }
    let (profile, secrets) = resolve_credentials(state, id).await?;
    let db_profile = ConnectionProfile { db, ..profile };
    let session = RedisSession::connect(&db_profile, &secrets)
        .await
        .map_err(|error| error.to_ipc())?;
    state.sessions.insert_session(id, db, session.clone());
    Ok(session)
}

/// Live session for one database plus its stored profile, with the read-only
/// flag enforced here in Rust for write callers.
pub(crate) async fn guard_session(
    state: &AppState,
    id: Uuid,
    db: u8,
    allow_write: bool,
) -> Result<(ConnectionProfile, RedisSession), IpcError> {
    let (profile, _) = resolve_credentials(state, id).await?;
    if profile.read_only && allow_write {
        return Err(read_only_error());
    }
    let session = ensure_db_session(state, id, db).await?;
    Ok((profile, session))
}

/// One typed window of a key's value plus metadata.
#[tauri::command]
pub async fn keyspace_value(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    cursor: Option<u64>,
    offset: Option<i64>,
    filter: Option<ValueFilter>,
) -> Result<ValueEnvelope, IpcError> {
    let (_profile, mut session) = guard_session(&state, id, db, false).await?;
    session
        .read_value(
            &key,
            cursor.unwrap_or_default(),
            offset.unwrap_or(0),
            filter.as_ref(),
        )
        .await
        .map_err(|error| error.to_ipc())
}

/// Keep the value as the server serializes it before a typed edit goes through.
/// A snapshot is best-effort: a failed local write must never block Redis, and
/// a key that does not exist yet has nothing worth restoring.
pub(crate) async fn snapshot_before_write(
    state: &AppState,
    session: &mut RedisSession,
    id: Uuid,
    db: u8,
    key: &str,
    kind: &str,
    detail: Option<&str>,
) {
    // Version snapshots are a premium feature: do not spend a DUMP round trip
    // or database rows on installs that cannot open the history surface.
    if !state
        .license
        .allows(rediscat_sdk::EditionCapability::VersionHistory)
    {
        return;
    }
    // Skip the DUMP round trip entirely when the user has switched history off;
    // the store repeats the check as a final guard for every write path.
    let settings = {
        let profiles = state.profiles.clone();
        run_blocking(move || profiles.key_version_settings().map_err(storage_error)).await
    };
    if !matches!(settings, Ok(ref value) if value.enabled) {
        return;
    }
    let dumps = match session.dump_keys(&[key.to_string()]).await {
        Ok(dumps) => dumps,
        Err(_) => return,
    };
    let Some(dump) = dumps.first() else {
        return;
    };
    let profiles = state.profiles.clone();
    let payload = dump.payload.clone();
    let key_type = dump.key_type;
    let ttl_ms = dump.ttl_ms;
    let key = key.to_string();
    let kind = kind.to_string();
    let detail = detail.map(str::to_string);
    let _ = run_blocking(move || {
        profiles
            .record_key_version(
                id,
                db,
                &key,
                key_type,
                ttl_ms,
                &payload,
                &kind,
                detail.as_deref(),
            )
            .map_err(storage_error)
    })
    .await;
}

/// Apply one typed edit. Returns the freshly read envelope so the UI can
/// refresh without a second round trip.
#[tauri::command]
pub async fn value_write(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    op: ValueWriteOp,
) -> Result<ValueEnvelope, IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;

    let created = matches!(
        &op,
        ValueWriteOp::SetString { .. }
            | ValueWriteOp::SetBinary { .. }
            | ValueWriteOp::JsonSet { .. }
            | ValueWriteOp::HashSet { .. }
            | ValueWriteOp::ListPush { .. }
            | ValueWriteOp::SetAdd { .. }
            | ValueWriteOp::ZSetAdd { .. }
            | ValueWriteOp::GeoAdd { .. }
            | ValueWriteOp::StreamAdd { .. }
            | ValueWriteOp::SetBit { .. }
    );

    let key = op_key(&op).to_string();
    let (kind, detail) = op_summary(&op);
    snapshot_before_write(&state, &mut session, id, db, &key, &kind, detail.as_deref()).await;
    run_op(&mut session, op).await?;
    record_op(&state, &profile, db, &kind, Some(&key), detail.as_deref());

    if created && state.keyspaces.add_key(id, db, &key) {
        // The index is shared, but every window caches the pages it fetched:
        // a name only this write introduced has to be announced, or the other
        // windows keep listing the keyspace without it. A save over a key the
        // index already lists changes no list, so it stays silent.
        emit_changed(&app, window.label(), id, db, &key, ChangeKind::Added, None);
    }
    session
        .read_value(&key, 0, 0, None)
        .await
        .map_err(|error| error.to_ipc())
}

/// Positions for the members of a sorted set, asked for by the geo view when an
/// operator switches a zset over to coordinates. `reference` adds a `GEODIST`
/// reading from that member to each of the others.
#[tauri::command]
pub async fn value_geo_list(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    members: Vec<String>,
    reference: Option<String>,
) -> Result<Vec<GeoRow>, IpcError> {
    let (_profile, mut session) = guard_session(&state, id, db, false).await?;
    session
        .geo_rows(&key, &members, reference.as_deref())
        .await
        .map_err(|error| error.to_ipc())
}

/// Delete a key and drop it from the live index. Returns whether it existed.
#[tauri::command]
pub async fn key_delete(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
) -> Result<bool, IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    let deleted: i64 = redis_cmd(&mut session, "DEL", &[&key]).await?;
    state.keyspaces.remove_key(id, db, &key);
    record_op(&state, &profile, db, "keyDelete", Some(&key), None);
    if deleted > 0 {
        emit_changed(
            &app,
            window.label(),
            id,
            db,
            &key,
            ChangeKind::Removed,
            None,
        );
    }
    Ok(deleted > 0)
}

/// RENAME that refuses to clobber an existing target.
#[tauri::command]
pub async fn key_rename(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    from: String,
    to: String,
) -> Result<KeyRenameResult, IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    if from == to {
        return Ok(KeyRenameResult { from, to });
    }
    let renamed: i64 = redis_cmd(&mut session, "RENAMENX", &[&from, &to]).await?;
    if renamed == 0 {
        return Err(IpcError::new(
            ErrorCode::ServerError,
            "target key already exists",
        ));
    }
    state.keyspaces.remove_key(id, db, &from);
    state.keyspaces.add_key(id, db, &to);
    let detail = format!("-> {to}");
    record_op(
        &state,
        &profile,
        db,
        "keyRename",
        Some(&from),
        Some(&detail),
    );
    // One event for both names: a window that had the old one drops it, and
    // the refresh that follows lists the new one.
    emit_changed(
        &app,
        window.label(),
        id,
        db,
        &to,
        ChangeKind::Renamed,
        Some(&from),
    );
    Ok(KeyRenameResult { from, to })
}

/// Copy one key to a new name in the same database, keeping value and expiry.
///
/// The payload is taken with `DUMP` and rebuilt with `RESTORE` rather than the
/// newer `COPY` verb, so the gesture also works on older servers. A target that
/// already exists is refused: a copy must never overwrite a different key.
#[tauri::command]
pub async fn key_copy(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    from: String,
    to: String,
) -> Result<KeyCopyResult, IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    if from == to {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "a copy needs a different key name",
        ));
    }
    let dumps = session
        .dump_keys(std::slice::from_ref(&from))
        .await
        .map_err(|error| error.to_ipc())?;
    let Some(dump) = dumps.first() else {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            "source key does not exist",
        ));
    };
    session
        .restore(&to, dump.ttl_ms, &dump.payload, false)
        .await
        .map_err(|error| error.to_ipc())?;
    state.keyspaces.add_key(id, db, &to);
    let detail = format!("-> {to}");
    record_op(&state, &profile, db, "keyCopy", Some(&from), Some(&detail));
    emit_changed(&app, window.label(), id, db, &to, ChangeKind::Added, None);
    Ok(KeyCopyResult { from, to })
}

/// Set (Some ms) or clear (None) a TTL. Errors when the key is gone.
#[tauri::command]
pub async fn key_set_ttl(
    state: State<'_, AppState>,
    id: Uuid,
    db: u8,
    key: String,
    ttl_ms: Option<i64>,
) -> Result<i64, IpcError> {
    let (profile, mut session) = guard_session(&state, id, db, true).await?;
    let exists: i64 = redis_cmd(&mut session, "EXISTS", &[&key]).await?;
    if exists == 0 {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            format!("key {key} no longer exists"),
        ));
    }
    let detail = match ttl_ms {
        Some(ms) if ms > 0 => {
            let _: i64 = redis_cmd(&mut session, "PEXPIRE", &[&key, &ms.to_string()]).await?;
            format!("{ms}ms")
        }
        _ => {
            let _: i64 = redis_cmd(&mut session, "PERSIST", &[&key]).await?;
            "persist".to_string()
        }
    };
    record_op(&state, &profile, db, "keySetTtl", Some(&key), Some(&detail));
    let ttl: i64 = redis_cmd(&mut session, "PTTL", &[&key]).await?;
    Ok(ttl)
}

/// A file the "import data" button pointed at, read as text.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedTextFile {
    /// Shown under the button so the draft says where its rows came from.
    pub path: String,
    pub text: String,
}

/// Raise the native open panel and read what it pointed at.
///
/// No session is touched: picking a file drafts content in the dialog and
/// writes nothing until the person confirms.
#[tauri::command]
pub async fn file_pick_text(
    app: AppHandle,
    filter_label: String,
    extensions: Vec<String>,
) -> Result<Option<PickedTextFile>, IpcError> {
    let panel = run_blocking(move || {
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        choose_existing(&app, &filter_label, &refs)
    })
    .await?;
    let Some(path) = panel else {
        return Ok(None);
    };
    let read = run_blocking(move || {
        use std::io::Read;
        let mut file = std::fs::File::open(&path).map_err(|error| {
            IpcError::internal(format!("could not open {}: {error}", path.display()))
        })?;
        if file.metadata().map(|meta| meta.len()).unwrap_or_default() > MAX_IMPORT_BYTES {
            return Err(IpcError::internal(
                "that file is larger than 8 MB; export a smaller selection",
            ));
        }
        let mut text = String::new();
        file.read_to_string(&mut text).map_err(|error| {
            IpcError::internal(format!("could not read {}: {error}", path.display()))
        })?;
        Ok::<_, IpcError>((path, text))
    })
    .await?;
    let (path, text) = read;
    Ok(Some(PickedTextFile {
        path: super::export::displayed(&path),
        text,
    }))
}

fn op_key(op: &ValueWriteOp) -> &str {
    match op {
        ValueWriteOp::SetString { key, .. }
        | ValueWriteOp::SetBinary { key, .. }
        | ValueWriteOp::JsonSet { key, .. }
        | ValueWriteOp::HashSet { key, .. }
        | ValueWriteOp::HashDelete { key, .. }
        | ValueWriteOp::ListPush { key, .. }
        | ValueWriteOp::ListSet { key, .. }
        | ValueWriteOp::ListDelete { key, .. }
        | ValueWriteOp::ListTrim { key, .. }
        | ValueWriteOp::SetAdd { key, .. }
        | ValueWriteOp::SetRemove { key, .. }
        | ValueWriteOp::ZSetAdd { key, .. }
        | ValueWriteOp::GeoAdd { key, .. }
        | ValueWriteOp::ZSetRemove { key, .. }
        | ValueWriteOp::StreamAdd { key, .. }
        | ValueWriteOp::StreamDelete { key, .. }
        | ValueWriteOp::StreamTrim { key, .. }
        | ValueWriteOp::SetBit { key, .. } => key,
    }
}

/// Map a write op to a stable history `kind` plus a short operand `detail`.
fn op_summary(op: &ValueWriteOp) -> (String, Option<String>) {
    let (kind, detail): (&str, Option<String>) = match op {
        ValueWriteOp::SetString { .. } => ("setString", None),
        ValueWriteOp::SetBinary { .. } => ("setString", None),
        ValueWriteOp::JsonSet { .. } => ("jsonSet", None),
        ValueWriteOp::HashSet { field, .. } => ("hashSet", Some(clip(field))),
        ValueWriteOp::HashDelete { field, .. } => ("hashDelete", Some(clip(field))),
        ValueWriteOp::ListPush { value, front, .. } => (
            "listPush",
            Some(format!(
                "{}{}",
                if *front { "L " } else { "R " },
                clip(value)
            )),
        ),
        ValueWriteOp::ListSet { index, value, .. } => {
            ("listSet", Some(format!("{index}: {}", clip(value))))
        }
        ValueWriteOp::ListDelete { index, .. } => ("listDelete", Some(index.to_string())),
        ValueWriteOp::ListTrim { start, end, .. } => {
            ("listDelete", Some(format!("{start}..{end}")))
        }
        ValueWriteOp::SetAdd { member, .. } => ("setAdd", Some(clip(member))),
        ValueWriteOp::SetRemove { member, .. } => ("setRemove", Some(clip(member))),
        ValueWriteOp::ZSetAdd { member, .. } => ("zsetAdd", Some(clip(member))),
        ValueWriteOp::GeoAdd {
            member,
            longitude,
            latitude,
            ..
        } => (
            "geoAdd",
            Some(format!(
                "{} @ {:.6},{:.6}",
                clip(member),
                longitude,
                latitude
            )),
        ),
        ValueWriteOp::ZSetRemove { member, .. } => ("zsetRemove", Some(clip(member))),
        ValueWriteOp::StreamAdd { id, .. } => ("streamAdd", Some(clip(id))),
        ValueWriteOp::StreamDelete { ids, .. } => ("streamDelete", Some(ids.len().to_string())),
        ValueWriteOp::StreamTrim { max_len, .. } => ("streamTrim", Some(max_len.to_string())),
        ValueWriteOp::SetBit { offset, bit, .. } => {
            ("setBit", Some(format!("{offset}={}", u8::from(*bit))))
        }
    };
    (kind.to_string(), detail)
}

/// Truncate long operands so history rows stay small.
fn clip(value: &str) -> String {
    value.chars().take(160).collect()
}

/// Best-effort history write: a logging failure must never fail the operation.
pub(crate) fn record_op(
    state: &AppState,
    profile: &ConnectionProfile,
    db: u8,
    kind: &str,
    key: Option<&str>,
    detail: Option<&str>,
) {
    let _ = state
        .profiles
        .record_operation(profile.id, &profile.name, db, kind, key, detail, "ok");
}

async fn run_op(session: &mut RedisSession, op: ValueWriteOp) -> Result<(), IpcError> {
    match op {
        ValueWriteOp::SetString { key, data, ttl_ms } => {
            // SET always clears TTLs, so re-apply when the caller provided one.
            match ttl_ms.filter(|ttl| *ttl > 0) {
                Some(ms) => {
                    let args: [String; 5] = ["SET".into(), key, data, "PX".into(), ms.to_string()];
                    status(session, &args).await?;
                }
                None => {
                    let args: [String; 3] = ["SET".into(), key, data];
                    status(session, &args).await?;
                }
            }
            Ok(())
        }
        ValueWriteOp::SetBinary {
            key,
            data_b64,
            ttl_ms,
        } => {
            // The payload is a decoded value packed back by its encoder, so it
            // goes to the server as bytes rather than as a UTF-8 string.
            let bytes = redis_codec::from_base64(&data_b64).map_err(|error| {
                IpcError::new(
                    ErrorCode::InvalidConfig,
                    format!("invalid payload: {error}"),
                )
            })?;
            session
                .set_binary(&key, &bytes, ttl_ms)
                .await
                .map_err(|error| error.to_ipc())
        }
        ValueWriteOp::JsonSet { key, data, ttl_ms } => {
            // JSON.SET leaves any TTL in place, so one is applied only when the
            // caller asked for it.
            let root = key.clone();
            module_status(session, &["JSON.SET".into(), key, "$".into(), data]).await?;
            if let Some(ms) = ttl_ms.filter(|ttl| *ttl > 0) {
                status(session, &["PEXPIRE".into(), root, ms.to_string()]).await?;
            }
            Ok(())
        }
        ValueWriteOp::HashSet {
            key,
            field,
            value,
            value_b64,
            nx,
        } => {
            // "Ignore existing" inserts: HSETNX leaves the stored value alone.
            let name = if nx { "HSETNX" } else { "HSET" };
            let raw = raw_payload(value_b64)?;
            args_status(
                session,
                name,
                &[
                    CommandArg::Text(&key),
                    CommandArg::Text(&field),
                    payload_arg(&value, raw.as_deref()),
                ],
            )
            .await?;
            Ok(())
        }
        ValueWriteOp::HashDelete { key, field } => {
            status(session, &["HDEL".into(), key, field]).await?;
            Ok(())
        }
        ValueWriteOp::ListPush { key, value, front } => {
            let name = if front { "LPUSH" } else { "RPUSH" };
            status(session, &[name.into(), key, value]).await?;
            Ok(())
        }
        ValueWriteOp::ListSet {
            key,
            index,
            value,
            value_b64,
        } => {
            let raw = raw_payload(value_b64)?;
            let position = index.to_string();
            args_status(
                session,
                "LSET",
                &[
                    CommandArg::Text(&key),
                    CommandArg::Text(&position),
                    payload_arg(&value, raw.as_deref()),
                ],
            )
            .await?;
            Ok(())
        }
        ValueWriteOp::ListDelete { key, index } => {
            // LSET a marker then LREM it: the only way to drop one position.
            status(
                session,
                &[
                    "LSET".into(),
                    key.clone(),
                    index.to_string(),
                    DELETE_MARKER.into(),
                ],
            )
            .await?;
            status(
                session,
                &["LREM".into(), key, "1".into(), DELETE_MARKER.into()],
            )
            .await?;
            Ok(())
        }
        ValueWriteOp::ListTrim { key, start, end } => {
            let from = start.to_string();
            let to = end.to_string();
            status(session, &["LTRIM".into(), key, from, to]).await?;
            Ok(())
        }
        ValueWriteOp::SetAdd {
            key,
            member,
            member_b64,
            ..
        } => {
            // SADD never replaces an existing member, so both handling modes
            // run the same command.
            let raw = raw_payload(member_b64)?;
            args_status(
                session,
                "SADD",
                &[CommandArg::Text(&key), payload_arg(&member, raw.as_deref())],
            )
            .await?;
            Ok(())
        }
        ValueWriteOp::SetRemove {
            key,
            member,
            member_b64,
        } => {
            // The bytes are also how a member is addressed for removal: a member
            // stored as bytes has no text form the server holds a copy of.
            let raw = raw_payload(member_b64)?;
            args_status(
                session,
                "SREM",
                &[CommandArg::Text(&key), payload_arg(&member, raw.as_deref())],
            )
            .await?;
            Ok(())
        }
        ValueWriteOp::ZSetAdd {
            key,
            member,
            score,
            member_b64,
            nx,
        } => {
            // NX keeps an existing member's score; without it ZADD updates.
            let raw = raw_payload(member_b64)?;
            let weight = format!("{score}");
            let mut args: Vec<CommandArg<'_>> = vec![CommandArg::Text(&key)];
            if nx {
                args.push(CommandArg::Text("NX"));
            }
            args.push(CommandArg::Text(&weight));
            args.push(payload_arg(&member, raw.as_deref()));
            args_status(session, "ZADD", &args).await?;
            Ok(())
        }
        ValueWriteOp::ZSetRemove {
            key,
            member,
            member_b64,
        } => {
            let raw = raw_payload(member_b64)?;
            args_status(
                session,
                "ZREM",
                &[CommandArg::Text(&key), payload_arg(&member, raw.as_deref())],
            )
            .await?;
            Ok(())
        }
        ValueWriteOp::GeoAdd {
            key,
            member,
            longitude,
            latitude,
            nx,
        } => {
            // `GEOADD` takes the pair as longitude then latitude, and NX keeps an
            // established position from moving under a stale edit.
            let mut args: Vec<String> = vec!["GEOADD".into(), key];
            if nx {
                args.push("NX".into());
            }
            args.extend([longitude.to_string(), latitude.to_string(), member]);
            status(session, &args).await?;
            Ok(())
        }
        ValueWriteOp::StreamAdd {
            key,
            id,
            fields,
            max_len,
        } => {
            let mut args: Vec<String> = vec!["XADD".into(), key];
            if let Some(len) = max_len {
                args.extend(["MAXLEN".into(), len.to_string()]);
            }
            args.push(id);
            for entry in fields {
                args.push(entry.field);
                args.push(entry.value);
            }
            status(session, &args).await?;
            Ok(())
        }
        ValueWriteOp::StreamDelete { key, ids } => {
            let mut args: Vec<String> = vec!["XDEL".into(), key];
            args.extend(ids);
            status(session, &args).await?;
            Ok(())
        }
        ValueWriteOp::StreamTrim { key, max_len } => {
            status(
                session,
                &["XTRIM".into(), key, "MAXLEN".into(), max_len.to_string()],
            )
            .await?;
            Ok(())
        }
        ValueWriteOp::SetBit { key, offset, bit } => {
            let value = if bit { "1" } else { "0" };
            status(
                session,
                &["SETBIT".into(), key, offset.to_string(), value.into()],
            )
            .await?;
            Ok(())
        }
    }
}

async fn status(session: &mut RedisSession, args: &[String]) -> Result<(), IpcError> {
    session
        .execute(args)
        .await
        .map_err(|error| error.to_ipc())?;
    Ok(())
}

/// `status` for a command whose arguments can be raw bytes. Typed writes only
/// need to know whether the server took the command, so the reply is dropped
/// here as it is above.
async fn args_status(
    session: &mut RedisSession,
    name: &str,
    args: &[CommandArg<'_>],
) -> Result<(), IpcError> {
    session
        .execute_args(name, args)
        .await
        .map_err(|error| error.to_ipc())?;
    Ok(())
}

/// The bytes behind a payload that is not text, as the editor packed them.
fn raw_payload(b64: Option<String>) -> Result<Option<Vec<u8>>, IpcError> {
    b64.as_deref()
        .map(|value| {
            redis_codec::from_base64(value).map_err(|error| {
                IpcError::new(
                    ErrorCode::InvalidConfig,
                    format!("invalid payload: {error}"),
                )
            })
        })
        .transpose()
}

/// Which form of a member or value reaches the server: the bytes the pane
/// re-packed through the row's decoder when it has them, the text otherwise.
fn payload_arg<'a>(text: &'a str, raw: Option<&'a [u8]>) -> CommandArg<'a> {
    match raw {
        Some(bytes) => CommandArg::Bytes(bytes),
        None => CommandArg::Text(text),
    }
}

/// `status` for a module command, where the raw "unknown command" reply tells
/// the person nothing about the module their server is missing.
async fn module_status(session: &mut RedisSession, args: &[String]) -> Result<(), IpcError> {
    match status(session, args).await {
        Ok(()) => Ok(()),
        Err(error) if error.message.to_lowercase().contains("unknown command") => {
            Err(IpcError::new(
                error.code,
                format!(
                    "{} is not available on this server; it needs the RedisJSON module",
                    args.first().map(String::as_str).unwrap_or("")
                ),
            ))
        }
        Err(error) => Err(error),
    }
}

/// Small helper for single reply integer commands.
async fn redis_cmd(session: &mut RedisSession, name: &str, args: &[&str]) -> Result<i64, IpcError> {
    let owned: Vec<String> = std::iter::once(name.to_string())
        .chain(args.iter().map(|arg| arg.to_string()))
        .collect();
    let result = session
        .execute(&owned)
        .await
        .map_err(|error| error.to_ipc())?;
    match result.value {
        rediscat_sdk::CommandValue::Integer { value } => Ok(value),
        other => Err(IpcError::new(
            ErrorCode::ServerError,
            format!("unexpected reply from {name}: {}", other.preview()),
        )),
    }
}
