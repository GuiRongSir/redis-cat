//! Tauri commands for edition activation. Each command is thin: the runtime
//! owns verification, storage, and the network decision.

use tauri::{AppHandle, Emitter, State};

use crate::license::CheckOutcome;
use crate::state::AppState;
use rediscat_sdk::LicenseInfo;

/// Current edition and capabilities, sent to the UI on startup.
#[tauri::command]
pub fn license_status(state: State<'_, AppState>) -> LicenseInfo {
    state.license.info()
}

/// The device hash to send when buying a licence bound to this installation.
#[tauri::command]
pub fn license_device(state: State<'_, AppState>) -> String {
    state.license.device_hash()
}

/// Activate with a code. The code never enters logs or error messages.
#[tauri::command]
pub async fn license_activate(
    state: State<'_, AppState>,
    app: AppHandle,
    code: String,
) -> Result<LicenseInfo, rediscat_sdk::IpcError> {
    let info = state.license.activate(&code).await?;
    let _ = app.emit("license-changed", &info);
    Ok(info)
}

/// Deactivate and release the code on the server for reuse.
#[tauri::command]
pub async fn license_deactivate(
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<LicenseInfo, rediscat_sdk::IpcError> {
    let info = state.license.deactivate().await?;
    let _ = app.emit("license-changed", &info);
    Ok(info)
}

/// Force a check now, used by the "verify again" button.
#[tauri::command]
pub async fn license_check(
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<CheckOutcome, rediscat_sdk::IpcError> {
    let runtime = state.license.clone();
    let outcome = runtime.check().await;
    if outcome != CheckOutcome::Unreachable {
        let _ = app.emit("license-changed", runtime.info());
    }
    Ok(outcome)
}
