mod commands;
mod license;
mod runtime;
mod state;
mod storage;

use anyhow::{Result, anyhow};
use state::AppState;
use storage::secret::SecretCipher;
use storage::sqlite::ProfileStore;
use tauri::{Emitter, Manager};
use tracing_subscriber::EnvFilter;

pub fn run() -> Result<()> {
    init_tracing();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let db_path = data_dir.join("rediscat.db");
            let profiles = ProfileStore::open(&db_path)?;
            // A run left walking when the window closed has no task to settle
            // it any more, so its row is closed out now rather than reading as
            // still in progress forever.
            match profiles.settle_orphan_runs() {
                Ok(0) => {}
                Ok(closed) => tracing::info!(closed, "stale migration runs closed"),
                Err(error) => tracing::warn!(%error, "stale migration runs could not be closed"),
            }
            // The same for the task centre: a job the last session left working
            // is named as the interruption it was, not as still going.
            match profiles.settle_orphan_jobs() {
                Ok(0) => {}
                Ok(closed) => tracing::info!(closed, "stale jobs closed"),
                Err(error) => tracing::warn!(%error, "stale jobs could not be closed"),
            }
            // A damaged key file must not look like a mysterious Redis failure.
            let secrets = SecretCipher::open_or_create(&data_dir)
                .map_err(|error| anyhow!("could not prepare the local encryption key: {error}"))?;
            let app_state = AppState::new(profiles, secrets);
            if let Err(error) = app_state.license.open(&data_dir) {
                tracing::warn!(%error, "local license files could not be read");
            }
            app.manage(app_state);
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let runtime = handle.state::<AppState>().license.clone();
                match runtime.check().await {
                    crate::license::CheckOutcome::Invalid => {
                        tracing::info!("license was explicitly invalidated by the server");
                        let _ = handle.emit("license-changed", runtime.info());
                    }
                    crate::license::CheckOutcome::Valid => {
                        let _ = handle.emit("license-changed", runtime.info());
                    }
                    crate::license::CheckOutcome::Unreachable => {}
                }
            });
            tracing::info!(
                path = %db_path.display(),
                key = %SecretCipher::key_path(&data_dir).display(),
                "profile and secret stores ready"
            );
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::acl::acl_users,
            commands::acl::acl_save_user,
            commands::acl::acl_delete_user,
            commands::acl::acl_whoami,
            commands::acl::acl_categories,
            commands::acl::acl_genpass,
            commands::app::app_info,
            commands::license::license_status,
            commands::license::license_device,
            commands::license::license_activate,
            commands::license::license_deactivate,
            commands::license::license_check,
            commands::codec::codec_decode_many,
            commands::codec::codec_encode,
            commands::decoder::decoder_list,
            commands::decoder::decoder_upsert,
            commands::decoder::decoder_delete,
            commands::decoder::file_pick_path,
            commands::cluster::cluster_topology,
            commands::cluster::cluster_key_slot,
            commands::cluster::cluster_reshard_plan,
            commands::cluster::cluster_reshard_step,
            commands::cluster::cluster_failover,
            commands::sentinel::sentinel_groups,
            commands::sentinel::sentinel_topology,
            commands::sentinel::sentinel_failover,
            commands::sentinel::sentinel_reset,
            commands::rdb::rdb_open,
            commands::rdb::rdb_keys,
            commands::rdb::rdb_tree,
            commands::rdb::rdb_value,
            commands::rdb::rdb_export,
            commands::rdb::rdb_close,
            commands::rdb_restore::rdb_restore_plan,
            commands::rdb_restore::rdb_restore_run,
            commands::ssh::ssh_host_key,
            commands::ssh::ssh_trust_host_key,
            commands::connection::connection_save,
            commands::connection::connection_list,
            commands::connection::connection_delete,
            commands::connection::connection_test,
            commands::connection::connection_export_secrets,
            commands::connection::connection_unseal_secrets,
            commands::connection::connection_connect,
            commands::connection::connection_disconnect,
            commands::connection::connection_status,
            commands::connection::connection_server_info,
            commands::connection::connection_active,
            commands::group::group_list,
            commands::group::group_create,
            commands::group::group_rename,
            commands::group::group_move,
            commands::group::group_delete,
            commands::group::connection_set_group,
            commands::keyspace::keyspace_scan,
            commands::keyspace::keyspace_scan_more,
            commands::keyspace::keyspace_scan_all,
            commands::keyspace::keyspace_db_sizes,
            commands::keyspace::keyspace_cancel,
            commands::keyspace::keyspace_status,
            commands::keyspace::keyspace_list,
            commands::keyspace::keyspace_tree,
            commands::keyspace::keyspace_keys_under,
            commands::keyspace::keyspace_search,
            commands::keyspace::keyspace_flush,
            commands::metrics::metrics_sample,
            commands::analysis::analysis_scan,
            commands::monitor::monitor_start,
            commands::monitor::monitor_pause,
            commands::monitor::monitor_resume,
            commands::monitor::monitor_stop,
            commands::monitor::monitor_running,
            commands::pubsub::pubsub_subscribe,
            commands::pubsub::pubsub_unsubscribe,
            commands::pubsub::pubsub_subscriptions,
            commands::pubsub::pubsub_publish,
            commands::pubsub::pubsub_overview,
            commands::value::keyspace_value,
            commands::value::value_geo_list,
            commands::value::value_write,
            commands::value::key_delete,
            commands::value::key_rename,
            commands::value::key_copy,
            commands::value::key_set_ttl,
            commands::value::file_pick_text,
            commands::batch::key_delete_many,
            commands::batch::key_set_ttl_many,
            commands::batch::key_rename_many,
            commands::batch::keys_type_counts,
            commands::bulk::bulk_start,
            commands::bulk::bulk_cancel,
            commands::bulk::keys_copy_across,
            commands::bulk::keys_move_to_db,
            commands::console::console_exec,
            commands::favorites::favorite_list,
            commands::favorites::favorite_trash_list,
            commands::favorites::shared_favorite_list,
            commands::favorites::shared_favorite_trash_list,
            commands::favorites::shared_favorite_add,
            commands::favorites::shared_favorite_update,
            commands::favorites::shared_favorite_trash,
            commands::favorites::shared_favorite_restore,
            commands::favorites::shared_favorite_purge,
            commands::favorites::shared_favorite_trash_clear,
            commands::favorites::favorite_add,
            commands::favorites::favorite_update,
            commands::favorites::favorite_trash,
            commands::favorites::favorite_restore,
            commands::favorites::favorite_purge,
            commands::favorites::favorite_trash_clear,
            commands::saved_keys::key_favorite_list,
            commands::saved_keys::key_favorite_add,
            commands::saved_keys::key_favorite_remove,
            commands::saved_keys::key_history_list,
            commands::saved_keys::key_history_record,
            commands::saved_keys::key_history_remove,
            commands::saved_keys::key_favorite_clear,
            commands::saved_keys::key_history_clear,
            commands::server::server_slowlog_list,
            commands::server::server_slowlog_reset,
            commands::server::server_clients_list,
            commands::server::server_client_kill,
            commands::server::server_ping,
            commands::server::server_info_text,
            commands::server::server_save,
            commands::server::server_bgsave,
            commands::server::server_bgrewriteaof,
            commands::server::server_snapshot_path,
            commands::stream::stream_groups,
            commands::stream::stream_consumers,
            commands::stream::stream_pending,
            commands::stream::stream_group_create,
            commands::stream::stream_group_destroy,
            commands::stream::stream_create_consumer,
            commands::stream::stream_delete_consumer,
            commands::stream::stream_group_set_id,
            commands::stream::stream_ack,
            commands::stream::stream_autoclaim,
            commands::history::history_query,
            commands::history::history_delete,
            commands::history::history_clear,
            commands::key_versions::key_version_settings_get,
            commands::key_versions::key_version_settings_set,
            commands::key_versions::key_version_list,
            commands::key_versions::key_version_detail,
            commands::key_versions::key_version_set_note,
            commands::key_versions::key_version_clear,
            commands::key_versions::key_version_restore,
            commands::jobs::job_list,
            commands::jobs::job_get,
            commands::jobs::job_counts,
            commands::jobs::job_cancel,
            commands::jobs::job_dismiss,
            commands::jobs::job_note,
            commands::jobs::job_open,
            commands::jobs::job_progress,
            commands::export::export_xlsx,
            commands::export::export_json,
            commands::export::export_markdown,
            commands::export::export_suggested_path,
            commands::export::pick_export_folder,
            commands::export::reveal_export,
            commands::archive::key_export_start,
            commands::archive::key_import_plan,
            commands::archive::key_import_run,
            commands::archive::archive_cancel,
            commands::migrate::migrate_estimate,
            commands::migrate::migrate_start,
            commands::migrate::migrate_resume,
            commands::migrate::migrate_stopped,
            commands::migrate::migrate_cancel,
            commands::migrate::migrate_discard,
            commands::migrate::migrate_tasks,
            commands::migrate::migrate_task_save,
            commands::migrate::migrate_task_delete,
            commands::migrate::migrate_runs,
            commands::window::window_open_connection,
            commands::window::window_open_view,
            commands::window::window_open_key,
            commands::window::window_open_row,
        ])
        .build(tauri::generate_context!())?;

    app.run(on_run_event);

    Ok(())
}

/// The label of the window the app opens; it is the one `tauri.conf.json`
/// declares. Detached connection windows hang off it, and hand their
/// connection back to it.
pub(crate) const MAIN_WINDOW: &str = "main";

/// macOS: the red button puts the window away instead of ending the process. The
/// sessions, the runs still walking and the Dock entry all stay, and the icon
/// brings the same window back. Quitting is the menu's Quit (⌘Q), which never
/// passes through here.
///
/// Elsewhere a put-away window has no Dock to come back from, so closing keeps
/// its native meaning and the app leaves with its last window.
#[cfg(target_os = "macos")]
fn on_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    match event {
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if label == MAIN_WINDOW => {
            api.prevent_close();
            if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                let _ = window.hide();
            }
        }
        // Clicking the Dock icon while the window is put away asks the app to
        // make itself usable again, which is the same window, restored.
        tauri::RunEvent::Reopen { .. } => {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        _ => {}
    }
}

#[cfg(not(target_os = "macos"))]
fn on_run_event(_app: &tauri::AppHandle, _event: tauri::RunEvent) {}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init();
}
