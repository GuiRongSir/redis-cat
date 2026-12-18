use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: &'static str,
    pub version: &'static str,
    pub identifier: &'static str,
    pub platform: &'static str,
    pub arch: &'static str,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        name: "Redis Cat",
        version: env!("CARGO_PKG_VERSION"),
        identifier: "app.rediscat.desktop",
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
    }
}
