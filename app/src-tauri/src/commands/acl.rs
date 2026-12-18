//! ACL accounts: what the server lists, and what an edit writes back.
//!
//! Accounts are a server-wide fact, so these commands borrow any live session
//! rather than a per-database one. Listing is safe; writing is refused on a
//! read-only profile in Rust, the same guard the other mutating commands use.

use rediscat_sdk::{AclUser, AclUserDraft, ErrorCode, IpcError};
use tauri::State;
use uuid::Uuid;

use super::server::admin_session;
use crate::state::AppState;

/// Every account the server knows, with its rules sorted into fields.
#[tauri::command]
pub async fn acl_users(state: State<'_, AppState>, id: Uuid) -> Result<Vec<AclUser>, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    session.acl_list().await.map_err(|error| error.to_ipc())
}

/// Writes one account's whole state: keys, channels and command rules replace
/// what the account had, and a password is only set when one is typed.
#[tauri::command]
pub async fn acl_save_user(
    state: State<'_, AppState>,
    id: Uuid,
    draft: AclUserDraft,
) -> Result<(), IpcError> {
    let mut session = admin_session(&state, id, true).await?;
    session
        .acl_set_user(&draft)
        .await
        .map_err(|error| error.to_ipc())
}

/// Deletes an account. A name the server did not have is a `NotFound` rather
/// than a silent success, so the panel never reports a deletion that never
/// happened.
#[tauri::command]
pub async fn acl_delete_user(
    state: State<'_, AppState>,
    id: Uuid,
    name: String,
) -> Result<(), IpcError> {
    let mut session = admin_session(&state, id, true).await?;
    let deleted = session
        .acl_delete_user(&name)
        .await
        .map_err(|error| error.to_ipc())?;
    if deleted == 0 {
        return Err(IpcError::new(
            ErrorCode::NotFound,
            format!("no account named {name} to delete"),
        ));
    }
    Ok(())
}

/// The account this connection authenticated as, so the panel can mark it.
#[tauri::command]
pub async fn acl_whoami(state: State<'_, AppState>, id: Uuid) -> Result<String, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    session.acl_whoami().await.map_err(|error| error.to_ipc())
}

/// The command categories `ACL CAT` names, offered as suggestions in the
/// editor. A server that predates ACL answers with an error, which is the
/// honest answer.
#[tauri::command]
pub async fn acl_categories(state: State<'_, AppState>, id: Uuid) -> Result<Vec<String>, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    session
        .acl_categories()
        .await
        .map_err(|error| error.to_ipc())
}

/// A password made by the server, so the editor never invents its own.
#[tauri::command]
pub async fn acl_genpass(state: State<'_, AppState>, id: Uuid) -> Result<String, IpcError> {
    let mut session = admin_session(&state, id, false).await?;
    session.acl_genpass().await.map_err(|error| error.to_ipc())
}
