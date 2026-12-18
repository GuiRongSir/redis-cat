//! Put a table or a document on the user's own disk.
//!
//! An export is only worth having if it lands where the person asked for it, so
//! every file here goes through the native save panel. That ordering matters for
//! more than ergonomics: the webview hands over content and a suggested name, and
//! never a path — the path comes back from the panel, which is the only party
//! allowed to say where a file is written. A dismissed panel is not a failure
//! either, so it arrives as `None` and the interface stays quiet.

use std::path::{Path, PathBuf};

use rediscat_sdk::{ErrorCode, IpcError};
use rust_xlsxwriter::{Color, Format, Workbook, XlsxError};
use serde::Deserialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use super::connection::run_blocking;
use crate::state::AppState;

/// What one sheet cell may hold. A number arrives as a number so a spreadsheet
/// can add it up or sort it numerically; everything else is text.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Cell {
    Number(f64),
    Text(String),
}

/// A workbook: a header row and the records under it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxRequest {
    /// Name the panel opens with, extension included.
    pub default_name: String,
    /// Label of the file-type filter, in the interface's own language.
    pub filter_label: String,
    pub sheet_name: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
}

/// A text document, already serialized by the caller.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRequest {
    pub default_name: String,
    pub filter_label: String,
    pub text: String,
}

/// Write a workbook where the save panel points.
#[tauri::command]
pub async fn export_xlsx(
    app: AppHandle,
    state: State<'_, AppState>,
    request: XlsxRequest,
) -> Result<Option<String>, IpcError> {
    ensure_result_export(&state)?;
    run_blocking(move || save_xlsx(&app, request)).await
}

/// Write a JSON document where the save panel points.
#[tauri::command]
pub async fn export_json(
    app: AppHandle,
    state: State<'_, AppState>,
    request: TextRequest,
) -> Result<Option<String>, IpcError> {
    ensure_result_export(&state)?;
    run_blocking(move || save_text(&app, &request, "json")).await
}

/// Write a Markdown document where the save panel points.
#[tauri::command]
pub async fn export_markdown(
    app: AppHandle,
    state: State<'_, AppState>,
    request: TextRequest,
) -> Result<Option<String>, IpcError> {
    ensure_result_export(&state)?;
    run_blocking(move || save_text(&app, &request, "md")).await
}

fn ensure_result_export(state: &AppState) -> Result<(), IpcError> {
    crate::license::ensure_capability(
        &state.license,
        rediscat_sdk::EditionCapability::ResultExport,
    )
}

fn save_xlsx(app: &AppHandle, request: XlsxRequest) -> Result<Option<String>, IpcError> {
    let Some(path) = choose(app, &request.default_name, &request.filter_label, "xlsx")? else {
        return Ok(None);
    };
    write_workbook(&path, &request)?;
    Ok(Some(displayed(&path)))
}

fn write_workbook(path: &Path, request: &XlsxRequest) -> Result<(), IpcError> {
    let mut workbook = Workbook::new();
    let worksheet = workbook.add_worksheet();
    // A name Excel would refuse — too long, or carrying one of its reserved
    // glyphs — is not worth losing the file over, so the workbook keeps its own.
    let _ = worksheet.set_name(&request.sheet_name);

    let header_format = Format::new()
        .set_bold()
        .set_font_color(Color::RGB(0x30_30_30))
        .set_background_color(Color::RGB(0xF3_F3_F3));
    for (column, title) in request.headers.iter().enumerate() {
        let column = column as u16;
        worksheet
            .write_with_format(0, column, title.as_str(), &header_format)
            .map_err(ipc_of)?;
    }

    for (row, cells) in request.rows.iter().enumerate() {
        let row = (row + 1) as u32;
        for (column, cell) in cells.iter().enumerate() {
            let column = column as u16;
            match cell {
                Cell::Number(value) => worksheet
                    .write_number(row, column, *value)
                    .map_err(ipc_of)?,
                Cell::Text(text) => worksheet
                    .write_string(row, column, clipped(text))
                    .map_err(ipc_of)?,
            };
        }
    }

    // The three things that make a dump of a log usable once it is open: the
    // headings stay on screen, the columns are as wide as what they hold, and
    // every heading can filter.
    let _ = worksheet.set_freeze_panes(1, 0);
    let widths = column_widths(&request.headers, &request.rows);
    for (column, width) in widths.into_iter().enumerate() {
        worksheet
            .set_column_width(column as u16, width)
            .map_err(ipc_of)?;
    }
    if !request.headers.is_empty() {
        let last_row = request.rows.len() as u32;
        let last_column = (request.headers.len() - 1) as u16;
        let _ = worksheet.autofilter(0, 0, last_row, last_column);
    }

    workbook.save(path).map_err(ipc_of)?;
    Ok(())
}

fn save_text(
    app: &AppHandle,
    request: &TextRequest,
    extension: &str,
) -> Result<Option<String>, IpcError> {
    let Some(path) = choose(app, &request.default_name, &request.filter_label, extension)? else {
        return Ok(None);
    };
    write_document(&path, &request.text)?;
    Ok(Some(displayed(&path)))
}

/// Where a fresh export would land: the Downloads folder, holding a name built
/// from the selection. The dialog shows it so the destination is settled before
/// a single key is read, instead of asking once the reader has committed.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedPathRequest {
    /// Suggested file name, extension included.
    pub default_name: String,
}

/// Answer the path a new export should start from.
#[tauri::command]
pub fn export_suggested_path(
    app: AppHandle,
    request: SuggestedPathRequest,
) -> Result<String, IpcError> {
    let folder = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(|error| IpcError::internal(format!("no folder to save into: {error}")))?;
    Ok(folder
        .join(request.default_name)
        .to_string_lossy()
        .into_owned())
}

/// Ask for the folder an export writes into. The file name belongs to the
/// dialog, so this panel only ever names a directory.
#[tauri::command]
pub async fn pick_export_folder(app: AppHandle, title: String) -> Result<Option<String>, IpcError> {
    run_blocking(move || {
        let Some(chosen) = app.dialog().file().set_title(&title).blocking_pick_folder() else {
            return Ok(None);
        };
        let path = chosen.into_path().map_err(|error| {
            IpcError::internal(format!("the chosen folder is not usable: {error}"))
        })?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

/// Show a finished export where it lies: the task centre keeps the path each run
/// wrote to, and this is the one action that path offers.
///
/// A file that has since been moved or deleted is not a dead end — the folder it
/// was written into is still the place the reader asked to see, so it opens
/// instead of failing at an empty spot.
#[tauri::command]
pub fn reveal_export(app: AppHandle, path: String) -> Result<(), IpcError> {
    let target = exported_file(&path)?;
    if target.is_file() {
        return app
            .opener()
            .reveal_item_in_dir(&target)
            .map_err(|error| IpcError::internal(format!("could not show the export: {error}")));
    }
    let folder = target
        .parent()
        .filter(|folder| folder.is_dir())
        .ok_or_else(|| {
            IpcError::new(ErrorCode::NotFound, "the export is no longer at that path")
        })?;
    app.opener()
        .open_path(folder.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|error| IpcError::internal(format!("could not open the export folder: {error}")))
}

/// The path an export wrote to, as the record kept it. Only an absolute path is
/// a place the system opener can reach, so anything else is refused here rather
/// than handed to a shell.
fn exported_file(raw: &str) -> Result<PathBuf, IpcError> {
    let path = PathBuf::from(raw.trim());
    if raw.trim().is_empty() || !path.is_absolute() {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "the export path must be absolute",
        ));
    }
    Ok(path)
}

/// A path the dialog already settled. The name is the caller's and the folder
/// must be one that exists; a name that left the suffix off gains the format's
/// own, so a typed `backup` still becomes the file the reader asked for.
pub(crate) fn settled_path(raw: &str, extension: &str) -> Result<PathBuf, IpcError> {
    let path = PathBuf::from(raw.trim());
    if raw.trim().is_empty() || !path.is_absolute() || path.file_name().is_none() {
        return Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "the save path must be an absolute file path",
        ));
    }
    match path.parent() {
        Some(folder) if folder.is_dir() => Ok(with_extension(&path, extension)),
        _ => Err(IpcError::new(
            ErrorCode::InvalidConfig,
            "the folder for the save path does not exist",
        )),
    }
}

/// Ask for a file that already exists, and take its path.
///
/// An import reads whatever the person points at, so the panel must be able to
/// reach any folder rather than a save location decided in advance.
pub(crate) fn choose_existing(
    app: &AppHandle,
    filter_label: &str,
    extensions: &[&str],
) -> Result<Option<PathBuf>, IpcError> {
    let Some(chosen) = app
        .dialog()
        .file()
        .set_title(filter_label)
        .add_filter(filter_label, extensions)
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = chosen
        .into_path()
        .map_err(|error| IpcError::internal(format!("the chosen path is not usable: {error}")))?;
    Ok(Some(path))
}

/// What the panel pointed at, written exactly as the caller serialized it.
fn write_document(path: &Path, text: &str) -> Result<(), IpcError> {
    std::fs::write(path, text.as_bytes())
        .map_err(|error| IpcError::internal(format!("could not write {}: {error}", path.display())))
}

/// Open the panel and take the path it points at.
pub(crate) fn choose(
    app: &AppHandle,
    default_name: &str,
    filter_label: &str,
    extension: &str,
) -> Result<Option<PathBuf>, IpcError> {
    // Blocking is the point: this runs on a worker thread, and the panel it
    // raises belongs to the interface's own event loop.
    let Some(chosen) = app
        .dialog()
        .file()
        .add_filter(filter_label, &[extension])
        .set_file_name(default_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = chosen
        .into_path()
        .map_err(|error| IpcError::internal(format!("the chosen path is not usable: {error}")))?;
    Ok(Some(with_extension(&path, extension)))
}

/// A name typed into the panel can leave its suffix off, and then the writer
/// would be asked to produce a workbook Excel has to guess at.
fn with_extension(path: &Path, extension: &str) -> PathBuf {
    if path.extension().is_some() {
        path.to_path_buf()
    } else {
        path.with_extension(extension)
    }
}

/// Excel holds at most this many characters in one cell.
const MAX_CELL_CHARS: usize = 32_767;

/// A detail is a Redis reply, and a reply can be megabytes. Cutting it is the
/// difference between an export and an error message.
fn clipped(text: &str) -> String {
    if text.chars().count() <= MAX_CELL_CHARS {
        return text.to_owned();
    }
    let mut kept: String = text.chars().take(MAX_CELL_CHARS - 1).collect();
    kept.push('…');
    kept
}

/// Wide enough for a key or a timestamp, narrow enough that one enormous detail
/// does not push the rest of the sheet off the screen. In the character units
/// Excel numbers a column width in.
const EXPORTED_COLUMN_MAX_WIDTH: f64 = 80.0;

/// The width each column needs, measured on the widest cell it holds.
///
/// The writer can autofit this itself, but it counts characters where Excel lays
/// out halves of them, so a column of Chinese labels comes out half wide enough
/// and the log reads as 「添加成…». Measuring is three lines and honest.
fn column_widths(headers: &[String], rows: &[Vec<Cell>]) -> Vec<f64> {
    let mut widths: Vec<f64> = headers.iter().map(|title| column_width(title)).collect();
    for row in rows {
        for (column, cell) in row.iter().enumerate() {
            let Some(slot) = widths.get_mut(column) else {
                continue;
            };
            let text = match cell {
                Cell::Text(text) => std::borrow::Cow::Borrowed(text.as_str()),
                Cell::Number(value) => std::borrow::Cow::Owned(value.to_string()),
            };
            *slot = slot.max(column_width(&text));
        }
    }
    widths
}

fn column_width(text: &str) -> f64 {
    let display: u32 = text
        .chars()
        .map(|glyph| if is_wide(glyph) { 2 } else { 1 })
        .sum();
    f64::from(display + 1).min(EXPORTED_COLUMN_MAX_WIDTH)
}

/// The glyphs that take two cells of a monospace grid: CJK and Hangul, the
/// fullwidth forms a Chinese sentence is punctuated with, and emoji.
fn is_wide(glyph: char) -> bool {
    matches!(
        u32::from(glyph),
        0x1100..=0x115F
            | 0x2E80..=0x303E
            | 0x3041..=0x33FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xA000..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F300..=0x1F64F
            | 0x20000..=0x3FFFD
    )
}

pub(crate) fn displayed(path: &Path) -> String {
    path.display().to_string()
}

fn ipc_of(error: XlsxError) -> IpcError {
    IpcError::internal(error.to_string())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use super::{
        Cell, EXPORTED_COLUMN_MAX_WIDTH, MAX_CELL_CHARS, XlsxRequest, clipped, column_width,
        column_widths, exported_file, with_extension, write_document, write_workbook,
    };

    #[test]
    fn supplies_the_suffix_a_typed_name_left_out() {
        let path = with_extension(Path::new("/tmp/log"), "xlsx");
        assert_eq!(path.extension().and_then(|ext| ext.to_str()), Some("xlsx"));
    }

    #[test]
    fn keeps_the_suffix_the_panel_was_given() {
        let path = with_extension(Path::new("/tmp/log.csv"), "xlsx");
        assert_eq!(path.to_str(), Some("/tmp/log.csv"));
    }

    #[test]
    fn refuses_an_export_path_without_a_root() {
        assert!(exported_file("").is_err());
        assert!(exported_file("   ").is_err());
        assert!(exported_file("backup.json").is_err());
        assert_eq!(
            exported_file(" /tmp/backup.json ").ok(),
            Some(PathBuf::from("/tmp/backup.json"))
        );
    }

    #[test]
    fn cuts_a_cell_to_what_excel_can_hold() {
        assert_eq!(clipped("say \"hi\""), "say \"hi\"");

        let long = "字".repeat(MAX_CELL_CHARS + 100);
        let kept = clipped(&long);
        assert_eq!(kept.chars().count(), MAX_CELL_CHARS);
        assert!(kept.ends_with('…'));
    }

    #[test]
    fn measures_a_cjk_label_by_the_space_it_actually_takes() {
        assert_eq!(column_width("abcd"), 5.0);
        // Four glyphs, eight cells of them, and the label still has to breathe.
        assert_eq!(column_width("添加成员"), 9.0);
        // The fullwidth punctuation a Chinese sentence is written with.
        assert_eq!(column_width("：，"), 5.0);
    }

    #[test]
    fn gives_each_column_the_width_of_its_widest_cell() {
        let widths = column_widths(
            &["库".to_owned(), "键名".to_owned()],
            &[
                vec![Cell::Number(7.0), Cell::Text("user:3:5:6".to_owned())],
                vec![Cell::Number(11.0), Cell::Text("yy".to_owned())],
            ],
        );
        assert_eq!(widths, vec![column_width("11"), column_width("user:3:5:6")]);
    }

    #[test]
    fn caps_a_column_so_one_enormous_detail_does_not_widen_the_sheet() {
        let widths = column_widths(&["详情".to_owned()], &[vec![Cell::Text("x".repeat(5_000))]]);
        assert_eq!(widths, vec![EXPORTED_COLUMN_MAX_WIDTH]);
    }

    #[test]
    fn writes_a_workbook_a_spreadsheet_can_open() {
        let path = test_path("history.xlsx");
        write_workbook(
            &path,
            &XlsxRequest {
                default_name: String::new(),
                filter_label: String::new(),
                sheet_name: "操作历史".to_owned(),
                headers: vec!["操作".to_owned(), "库".to_owned()],
                rows: vec![
                    vec![Cell::Text("设置值".to_owned()), Cell::Number(7.0)],
                    vec![
                        Cell::Text("用户:3:5:6".to_owned()),
                        Cell::Text("say \"hi\"".to_owned()),
                    ],
                ],
            },
        )
        .expect("workbook");

        let bytes = fs::read(&path).expect("read");
        // A .xlsx is a zip container under the hood; anything else is a file
        // Excel turns away at the door.
        assert_eq!(&bytes[..4], b"PK\x03\x04");
        // An entry name is stored uncompressed, so the sheet can be looked for
        // without a reader.
        let sheet = b"xl/worksheets/sheet1.xml";
        assert!(
            bytes.windows(sheet.len()).any(|part| part == sheet),
            "the sheet itself should be in the container",
        );
        fs::remove_file(&path).expect("cleanup");
    }

    #[test]
    fn writes_a_document_byte_for_byte() {
        let path = test_path("history.json");
        write_document(&path, "[\n  {}\n]\n").expect("document");
        assert_eq!(fs::read_to_string(&path).expect("read"), "[\n  {}\n]\n");
        fs::remove_file(&path).expect("cleanup");
    }

    fn test_path(name: &str) -> PathBuf {
        let mut path = std::env::temp_dir();
        path.push(format!("rediscat-export-{}-{name}", std::process::id()));
        let _ = fs::remove_file(&path);
        path
    }
}
