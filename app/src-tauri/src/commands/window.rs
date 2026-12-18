use std::hash::{DefaultHasher, Hash, Hasher};

use rediscat_sdk::{ErrorCode, IpcError};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use uuid::Uuid;

use crate::state::AppState;

/// Every detached connection window is labelled after its connection, so one
/// connection can only ever be open in one window.
pub(crate) const DETACHED_PREFIX: &str = "conn-";

/// Key windows keep a label space of their own; one key of one database in one
/// connection, and never a second copy.
const KEY_PREFIX: &str = "key-";

/// A row's window is a third label space: one row of one key, never twice.
const ROW_PREFIX: &str = "row-";

/// A page's window is a fourth label space: one sub-page of one connection,
/// never twice. The page name is part of the label because it is already a
/// plain word — no key or member crosses this boundary.
const VIEW_PREFIX: &str = "view-";

/// The key types whose rows are edited one at a time. Kept in step with the
/// `EditableRowKind` union in `src/lib/rowDraft.ts`: a kind this build does not
/// know has no row address to put in the URL.
const ROW_KINDS: [&str; 5] = ["list", "set", "zset", "hash", "stream"];

/// The pages a window may be asked to open on. Kept in step with the `TabView`
/// union in `src/store/workspace.ts`: the window URL is the one place a page
/// name crosses the boundary, and a page this build does not know must not land
/// the window on nothing.
const VIEWS: [&str; 11] = [
    "info", "status", "keys", "console", "pubsub", "notify", "monitor", "slowlog", "acl",
    "cluster", "sentinel",
];

/// How much of the asking window's own size a detached window takes, and the
/// floor beneath each figure.
struct Shape {
    width: f64,
    height: f64,
    min_width: f64,
    min_height: f64,
}

/// A connection's window shows a whole workspace, so it stays close to the
/// window it came from.
const CONNECTION_SHAPE: Shape = Shape {
    width: 0.82,
    height: 0.86,
    min_width: 880.0,
    min_height: 600.0,
};

/// A key's window shows one inspector and no strip, so it opens narrower.
const KEY_SHAPE: Shape = Shape {
    width: 0.58,
    height: 0.80,
    min_width: 720.0,
    min_height: 520.0,
};

/// A row's window holds a single editor and nothing else, so it takes the
/// smallest share of the window it was asked from.
const ROW_SHAPE: Shape = Shape {
    width: 0.46,
    height: 0.66,
    min_width: 560.0,
    min_height: 420.0,
};

/// A page's window holds one panel under a name bar, so it opens at the size of
/// a panel rather than of the whole workspace.
const VIEW_SHAPE: Shape = Shape {
    width: 0.72,
    height: 0.82,
    min_width: 760.0,
    min_height: 540.0,
};

fn label_for(id: Uuid) -> String {
    format!("{DETACHED_PREFIX}{id}")
}

/// The label a key window keeps for its whole life. The key name is hashed
/// rather than carried, because a window label may only hold a narrow set of
/// characters while a Redis key may hold any.
fn key_label(id: Uuid, db: u32, key: &str) -> String {
    let mut hasher = DefaultHasher::new();
    db.hash(&mut hasher);
    key.hash(&mut hasher);
    format!("{KEY_PREFIX}{id}-{db}-{:016x}", hasher.finish())
}

/// The label a row window keeps for its whole life. The row's address travels
/// as a hash for the same reason its key does: a member or a field may hold
/// characters a window label may not.
fn row_label(id: Uuid, db: u32, key: &str, address: &str) -> String {
    let mut hasher = DefaultHasher::new();
    db.hash(&mut hasher);
    key.hash(&mut hasher);
    address.hash(&mut hasher);
    format!("{ROW_PREFIX}{id}-{db}-{:016x}", hasher.finish())
}

/// The label a page window keeps for its whole life. The page name is drawn
/// from a fixed list, so it is safe to carry beside the connection id.
fn view_label(id: Uuid, view: &str) -> String {
    format!("{VIEW_PREFIX}{id}-{view}")
}

/// Percent-encodes one value for the window URL, so a key name carrying `&`,
/// `#` or a space arrives whole instead of splitting the query.
fn encoded(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn profile_name(state: &AppState, id: Uuid) -> String {
    state
        .profiles
        .get(id)
        .ok()
        .flatten()
        .map(|profile| profile.name)
        .unwrap_or_else(|| "Redis Cat".to_string())
}

/// Opens a window that stands beside the tabbed one: a step down and to the
/// right of it, and a little smaller, so both stay reachable. A window already
/// carrying this label is brought forward instead of opened twice.
fn open_detached(
    app: &tauri::AppHandle,
    label: &str,
    url: String,
    title: String,
    shape: Shape,
) -> Result<(), IpcError> {
    if let Some(open) = app.get_webview_window(label) {
        let _ = open.unminimize();
        let _ = open.show();
        let _ = open.set_focus();
        return Ok(());
    }

    let parent = app.get_webview_window(crate::MAIN_WINDOW);
    // Positions and sizes travel in physical pixels and the builder takes
    // logical ones, so the display's scale is what brings the two together:
    // without it a window on a Retina screen comes out twice as large.
    let scale = parent
        .as_ref()
        .and_then(|window| window.scale_factor().ok())
        .unwrap_or(1.0);
    let inner = parent
        .as_ref()
        .and_then(|window| window.inner_size().ok())
        .map(|size| size.to_logical::<f64>(scale));
    let width = inner.map(|size| size.width).unwrap_or(1320.0);
    let height = inner.map(|size| size.height).unwrap_or(840.0);

    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into()))
        .title(title)
        .inner_size(
            (width * shape.width).max(shape.min_width),
            (height * shape.height).max(shape.min_height),
        )
        .min_inner_size(shape.min_width, shape.min_height)
        .background_color(tauri::window::Color(0x0D, 0x11, 0x17, 0xFF));

    if let Some(parent) = parent
        && let Ok(at) = parent.outer_position()
    {
        let at = at.to_logical::<f64>(scale);
        builder = builder.position(at.x + 32.0, at.y + 32.0);
    }

    // The window paints its own strip, so the native title bar steps out of the
    // way exactly as it does on the main window.
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }

    builder
        .build()
        .map_err(|error| IpcError::internal(format!("the window could not be opened: {error}")))?;
    Ok(())
}

/// Opens one connection in a window of its own, landing on the page that was in
/// front. Asking for a connection that already has a window brings that one
/// forward instead.
#[tauri::command]
pub async fn window_open_connection(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    id: Uuid,
    view: String,
) -> Result<(), IpcError> {
    crate::license::ensure_capability(&state.license, rediscat_sdk::EditionCapability::MultiTab)?;
    let page = if VIEWS.contains(&view.as_str()) {
        view
    } else {
        "status".to_string()
    };
    open_detached(
        &app,
        &label_for(id),
        format!("index.html?conn={id}&view={page}"),
        profile_name(&state, id),
        CONNECTION_SHAPE,
    )
}

/// Opens one sub-page of a connection in a window of its own. The page travels
/// in the URL the way a connection's does; the database rides along so the keys
/// page opens on the one the reader was browsing instead of the default.
#[tauri::command]
pub async fn window_open_view(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    id: Uuid,
    view: String,
    db: u32,
) -> Result<(), IpcError> {
    crate::license::ensure_capability(&state.license, rediscat_sdk::EditionCapability::MultiTab)?;
    if !VIEWS.contains(&view.as_str()) {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            format!("{view} is not a page a connection has"),
        ));
    }
    open_detached(
        &app,
        &view_label(id, &view),
        // `alone` is what tells this query apart from a connection's window:
        // both name a connection and a page.
        format!("index.html?conn={id}&view={view}&alone=1&db={db}"),
        profile_name(&state, id),
        VIEW_SHAPE,
    )
}

/// The row a window is asked for: the kind of collection it belongs to, the
/// address that kind uses and the page the row sits on.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowTarget {
    kind: String,
    address: String,
    offset: u64,
}

/// Opens one row of one key in a window of its own. The row travels as the
/// address the grid that owns it uses — a list position, a member's bytes, a
/// hash field — together with the page it sits on, so the window can fetch that
/// same window of the collection instead of the first one.
#[tauri::command]
pub async fn window_open_row(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    id: Uuid,
    db: u32,
    key: String,
    row: RowTarget,
) -> Result<(), IpcError> {
    crate::license::ensure_capability(&state.license, rediscat_sdk::EditionCapability::MultiTab)?;
    if !ROW_KINDS.contains(&row.kind.as_str()) {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            format!("a {} key has no rows to edit", row.kind),
        ));
    }
    let title = format!("{key} · {}", profile_name(&state, id));
    open_detached(
        &app,
        &row_label(id, db, &key, &row.address),
        format!(
            "index.html?conn={id}&db={db}&key={}&row={}&rowKind={}&offset={}",
            encoded(&key),
            encoded(&row.address),
            row.kind,
            row.offset,
        ),
        title,
        ROW_SHAPE,
    )
}

/// Opens one key in a window of its own, carrying the connection, the database
/// and the key name in the URL. The window reads the session back from the
/// backend registry and shows that one key: no tree, no strip.
#[tauri::command]
pub async fn window_open_key(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    id: Uuid,
    db: u32,
    key: String,
) -> Result<(), IpcError> {
    crate::license::ensure_capability(&state.license, rediscat_sdk::EditionCapability::MultiTab)?;
    let title = format!("{key} · {}", profile_name(&state, id));
    open_detached(
        &app,
        &key_label(id, db, &key),
        format!("index.html?conn={id}&db={db}&key={}", encoded(&key)),
        title,
        KEY_SHAPE,
    )
}
