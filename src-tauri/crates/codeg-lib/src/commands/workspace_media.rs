//! Desktop side of the video preview.
//!
//! * `workspace_media_capability` / `workspace_media_revoke` — the mint and
//!   revoke commands a LOCAL desktop window calls (a remote-workspace window
//!   calls the same-named HTTP endpoints on its server through
//!   `remote_http_call`, like every other command).
//! * the `codeg-media://` URI scheme — what the webview's `<video src>`
//!   actually loads, in both kinds of window:
//!     - `local/<token>/<name>` reads a bounded slice of the file from disk;
//!     - `remote/<connection id>/<token>/<name>` forwards the Range request to
//!       the remote server's `/api/workspace_media/<token>` byte endpoint with
//!       the connection's custom headers and returns the slice it answers
//!       with. The webview never talks to the remote origin itself, so an
//!       `http://` remote (mixed content) or one behind header-based access
//!       control works exactly like a local file. With the file's path, size
//!       and time in its query, what arrives is also kept on this machine
//!       (`crate::kept_media`), and what is kept is not asked for again;
//!     - `kept/<connection id>/<name>`, with the same query, reads that copy
//!       alone, so it plays with the remote away.
//!
//! The Tauri responder takes a whole body, so every answer is one capped
//! slice (see `crate::workspace_media`); players simply ask again from the
//! next offset, which is also exactly what a seek is.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use futures::StreamExt;
use http::{header, HeaderValue, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime, State, UriSchemeContext, UriSchemeResponder};

use crate::app_error::AppCommandError;
use crate::commands::kept_media::{blocking, kept_file};
use crate::commands::remote_proxy::{request_error_detail, RemoteProxyState};
use crate::db::service::remote_workspace_connection_service;
use crate::db::AppDatabase;
use crate::kept_media::{KeptFile, KEPT_FILE_MAX_BYTES};
use crate::models::{RemoteWorkspaceConnectionInfo, ToHeaderMap};
use crate::web::handlers::workspace_files::{
    buffered_error_response, buffered_media_response, issue_media_capability_core,
    media_response_headers, MediaCapabilityIssued, MediaCapabilityRequest,
};
use crate::workspace_media::{
    cap_plan, content_range, parse_kept_query, parse_media_scheme_path, plan_range, read_span,
    remote_rate, remote_slice_bytes, unsatisfied_content_range, upstream_range_header, KeptQuery,
    MediaSchemeRoute, RangePlan, LOCAL_SCHEME_CHUNK_BYTES, MEDIA_ROUTE_PREFIX,
    REMOTE_SCHEME_CHUNK_BYTES,
};
use crate::workspace_transfer::WorkspaceTransferManager;

/// Bound on one forwarded range request (connect + a few MiB of body).
const REMOTE_MEDIA_TIMEOUT: Duration = Duration::from_secs(60);

/// How fast each saved connection answered last, in bytes a second: what the
/// next slice's size goes by.
static REMOTE_RATES: Mutex<BTreeMap<i32, f64>> = Mutex::new(BTreeMap::new());

fn next_slice_bytes(connection_id: i32) -> u64 {
    let rates = REMOTE_RATES.lock().unwrap_or_else(|e| e.into_inner());
    remote_slice_bytes(rates.get(&connection_id).copied())
}

fn note_rate(connection_id: i32, bytes: u64, took: Duration) {
    if let Some(rate) = remote_rate(bytes, took) {
        REMOTE_RATES
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(connection_id, rate);
    }
}

#[tauri::command]
pub async fn workspace_media_capability(
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    root_path: String,
    path: String,
) -> Result<MediaCapabilityIssued, AppCommandError> {
    issue_media_capability_core(&transfers, MediaCapabilityRequest { root_path, path }).await
}

#[tauri::command]
pub async fn workspace_media_revoke(
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    token: String,
) -> Result<bool, AppCommandError> {
    Ok(transfers.revoke_media_capability(&token).await)
}

/// The most pictures measured in one call: a batch of `stat_paths`.
const PICTURE_SIZES_MAX: usize = 200;

/// Width and height of pictures on this machine, read from their headers, so a
/// chat can lay them out before it loads them. One answer per path, in order;
/// `null` for anything that is not a picture this can read.
#[tauri::command]
pub async fn picture_sizes(paths: Vec<String>) -> Result<Vec<Option<(u32, u32)>>, AppCommandError> {
    if paths.len() > PICTURE_SIZES_MAX {
        return Err(AppCommandError::invalid_input(format!(
            "At most {PICTURE_SIZES_MAX} paths per request"
        )));
    }
    blocking(move || Ok(paths.iter().map(|path| picture_size(path)).collect())).await
}

fn picture_size(path: &str) -> Option<(u32, u32)> {
    let path = std::path::Path::new(path);
    if !path.is_absolute() || !path.is_file() {
        return None;
    }
    image::ImageReader::open(path)
        .ok()?
        .with_guessed_format()
        .ok()?
        .into_dimensions()
        .ok()
}

/// Entry point registered with `register_asynchronous_uri_scheme_protocol`.
pub fn handle_media_request<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        responder.respond(media_response(&app, &request).await);
    });
}

async fn media_response<R: Runtime>(
    app: &AppHandle<R>,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());
    match parse_media_scheme_path(request.uri().path()) {
        Some(MediaSchemeRoute::Local { token }) => {
            let Some(transfers) = app.try_state::<Arc<WorkspaceTransferManager>>() else {
                return buffered_error_response(AppCommandError::not_found(
                    "Media streaming is unavailable",
                ));
            };
            buffered_media_response(&transfers, &token, range, LOCAL_SCHEME_CHUNK_BYTES).await
        }
        Some(MediaSchemeRoute::Remote {
            connection_id,
            token,
        }) => {
            let query = parse_kept_query(request.uri().query());
            remote_media_response(app, connection_id, Some(&token), query, range)
                .await
                .unwrap_or_else(buffered_error_response)
        }
        Some(MediaSchemeRoute::Kept { connection_id }) => {
            let query = parse_kept_query(request.uri().query());
            remote_media_response(app, connection_id, None, query, range)
                .await
                .unwrap_or_else(buffered_error_response)
        }
        None => buffered_error_response(AppCommandError::not_found("Unknown media link")),
    }
}

/// Answer the player for a remote file: from its copy on this machine as far
/// as that goes, from the remote (into the copy) past it. `token` is `None`
/// where there is no remote to ask.
async fn remote_media_response<R: Runtime>(
    app: &AppHandle<R>,
    connection_id: i32,
    token: Option<&str>,
    query: Option<KeptQuery>,
    range: Option<&str>,
) -> Result<Response<Vec<u8>>, AppCommandError> {
    let db = app
        .try_state::<AppDatabase>()
        .ok_or_else(|| AppCommandError::database_error("Database is not ready"))?;
    let proxy = app
        .try_state::<Arc<RemoteProxyState>>()
        .ok_or_else(|| AppCommandError::network("Remote proxy is not ready"))?;
    let conn = remote_workspace_connection_service::get(&db.conn, connection_id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;
    let kept = match query {
        Some(query) if (1..=KEPT_FILE_MAX_BYTES).contains(&query.size) => Some((
            kept_file(app, &conn, &query.path, query.size, query.modified_ms)?,
            query.path,
        )),
        _ => None,
    };

    if let Some((file, path)) = &kept {
        if let Some(response) = kept_slice(file, path, range).await {
            return Ok(response);
        }
    }
    let Some(token) = token else {
        return Err(AppCommandError::not_found(
            "The file is not kept on this computer",
        ));
    };
    if let Some((file, path)) = &kept {
        let plan = plan_range(range, file.size());
        let (start, end) = match plan {
            RangePlan::Partial { start, end } => (start, end),
            _ => (0, file.size() - 1),
        };
        let body = fetch_missing_span(&proxy, &conn, token, file, start).await?;
        if let Some(response) = kept_slice(file, path, range).await {
            return Ok(response);
        }
        // It could not be written down (a full disk): the player still gets
        // the bytes it asked for.
        let wanted = (end - start + 1).min(body.len() as u64) as usize;
        return Ok(slice_response(
            path,
            start,
            body[..wanted].to_vec(),
            file.size(),
        ));
    }

    // Close every range off at the slice size: the answer is buffered here.
    // An unparseable client range goes through untouched for the server to
    // answer with its own 416.
    let bounded = upstream_range_header(range, next_slice_bytes(connection_id))
        .or_else(|| range.map(str::to_string));
    let fetched = fetch_remote_range(&proxy, &conn, token, bounded).await?;
    let mut headers = fetched.headers;
    if let Ok(len) = HeaderValue::from_str(&fetched.body.len().to_string()) {
        headers.insert(header::CONTENT_LENGTH, len);
    }
    let mut out = Response::new(fetched.body);
    *out.status_mut() = fetched.status;
    *out.headers_mut() = headers;
    Ok(out)
}

/// One slice of `path`'s bytes, as a `206`.
fn slice_response(path: &str, start: u64, body: Vec<u8>, size: u64) -> Response<Vec<u8>> {
    let mut headers = media_response_headers(path.rsplit('/').next().unwrap_or(path));
    let end = start + (body.len() as u64).saturating_sub(1);
    for (name, value) in [
        (header::CONTENT_RANGE, content_range(start, end, size)),
        (header::CONTENT_LENGTH, body.len().to_string()),
    ] {
        if let Ok(value) = HeaderValue::from_str(&value) {
            headers.insert(name, value);
        }
    }
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::PARTIAL_CONTENT;
    *response.headers_mut() = headers;
    response
}

/// What a kept copy can answer a range with: the bytes from its start on, as
/// far as they are here. `None` when the first of them is not.
async fn kept_slice(file: &KeptFile, path: &str, range: Option<&str>) -> Option<Response<Vec<u8>>> {
    let size = file.size();
    let plan = cap_plan(plan_range(range, size), size, LOCAL_SCHEME_CHUNK_BYTES);
    let (start, end) = match plan {
        RangePlan::Unsatisfiable => {
            let mut response = Response::new(Vec::new());
            *response.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
            if let Ok(value) = HeaderValue::from_str(&unsatisfied_content_range(size)) {
                response.headers_mut().insert(header::CONTENT_RANGE, value);
            }
            return Some(response);
        }
        RangePlan::Full => (0, size.saturating_sub(1)),
        RangePlan::Partial { start, end } => (start, end),
    };
    let held = file.clone();
    let (source, end) = blocking(move || {
        let span = held.held(start, end);
        if span.is_some() {
            held.touch(SystemTime::now());
        }
        Ok(span)
    })
    .await
    .ok()??;
    let body = read_span(&source, start, end).await.ok()?;
    // Cut short: the copy was cleared or finished in between.
    (body.len() as u64 == end - start + 1).then(|| slice_response(path, start, body, size))
}

/// Fetch the bytes from `start` on that the copy is missing, one slice of
/// them, and add them to it. A player opens a file with a few small ranges, so
/// a slice's worth is read ahead whatever was asked for.
pub(crate) async fn fetch_missing_span(
    proxy: &RemoteProxyState,
    conn: &RemoteWorkspaceConnectionInfo,
    token: &str,
    file: &KeptFile,
    start: u64,
) -> Result<Vec<u8>, AppCommandError> {
    let gap = file.clone();
    let last = blocking(move || Ok(gap.gap_from(start)))
        .await?
        .filter(|(from, _)| *from == start)
        .map_or(file.size() - 1, |(_, last)| last);
    let end = last.min(start.saturating_add(next_slice_bytes(conn.id) - 1));
    let fetched =
        fetch_remote_range(proxy, conn, token, Some(format!("bytes={start}-{end}"))).await?;
    if fetched.status == StatusCode::PARTIAL_CONTENT {
        let expected = content_range(start, end, file.size());
        let sent = fetched
            .headers
            .get(header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok());
        if sent != Some(expected.as_str()) || fetched.body.len() as u64 != end - start + 1 {
            return Err(AppCommandError::io_error(
                "The file changed while it was playing",
            ));
        }
        let (copy, bytes) = (file.clone(), fetched.body.clone());
        // Not being able to keep it is no reason not to play it.
        let _ = blocking(move || copy.write(start, &bytes).map_err(AppCommandError::io)).await;
        return Ok(fetched.body);
    }
    if let Ok(error) = serde_json::from_slice::<AppCommandError>(&fetched.body) {
        return Err(error);
    }
    Err(AppCommandError::network(format!(
        "Remote returned HTTP {}",
        fetched.status
    )))
}

/// What the remote answered one range request with, held in memory.
struct FetchedRange {
    status: StatusCode,
    headers: http::HeaderMap,
    body: Vec<u8>,
}

async fn fetch_remote_range(
    proxy: &RemoteProxyState,
    conn: &RemoteWorkspaceConnectionInfo,
    token: &str,
    range: Option<String>,
) -> Result<FetchedRange, AppCommandError> {
    let url = format!(
        "{}{MEDIA_ROUTE_PREFIX}/{token}",
        conn.base_url.trim_end_matches('/')
    );
    let mut upstream = proxy
        .workspace_http()
        .get(url)
        .headers(conn.headers.to_header_map())
        .timeout(REMOTE_MEDIA_TIMEOUT);
    if let Some(range) = range {
        upstream = upstream.header(header::RANGE, range);
    }
    let asked = Instant::now();
    let response = upstream.send().await.map_err(|e| {
        AppCommandError::network("Remote media request failed")
            .with_detail(request_error_detail(&e))
    })?;

    let status =
        StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    // Upstream response headers worth passing through to the player.
    let mut headers = http::HeaderMap::new();
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::CACHE_CONTROL,
        header::CONTENT_DISPOSITION,
        header::X_CONTENT_TYPE_OPTIONS,
    ] {
        if let Some(value) = response.headers().get(&name) {
            headers.insert(name, value.clone());
        }
    }

    // A compliant server never sends more than the bounded range asked for;
    // the limit only guards against one that ignores Range and starts
    // streaming a whole multi-GB file into memory.
    let limit = (REMOTE_SCHEME_CHUNK_BYTES + 64 * 1024) as usize;
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| {
            AppCommandError::network("Remote media stream failed").with_detail(e.to_string())
        })?;
        if body.len() + chunk.len() > limit {
            return Err(AppCommandError::network(
                "Remote server ignored the requested byte range",
            ));
        }
        body.extend_from_slice(&chunk);
    }
    if status.is_success() {
        note_rate(conn.id, body.len() as u64, asked.elapsed());
    }
    Ok(FetchedRange {
        status,
        headers,
        body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLIP: &str = "/w/out/clip.mp4";

    fn header_of(response: &Response<Vec<u8>>, name: header::HeaderName) -> &str {
        response.headers()[name].to_str().unwrap()
    }

    #[tokio::test]
    async fn a_kept_copy_answers_as_far_as_its_bytes_go() {
        let root = tempfile::tempdir().unwrap();
        let file = KeptFile::new(root.path(), "1", CLIP, 10, 5);
        assert!(kept_slice(&file, CLIP, Some("bytes=0-1")).await.is_none());

        file.write(0, b"0123").unwrap();
        let answer = kept_slice(&file, CLIP, Some("bytes=0-1")).await.unwrap();
        assert_eq!(answer.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(answer.body(), b"01");
        assert_eq!(header_of(&answer, header::CONTENT_RANGE), "bytes 0-1/10");
        assert_eq!(header_of(&answer, header::CONTENT_TYPE), "video/mp4");
        assert_eq!(header_of(&answer, header::CONTENT_LENGTH), "2");

        // An open range stops where the copy does; the player asks on.
        let answer = kept_slice(&file, CLIP, Some("bytes=2-")).await.unwrap();
        assert_eq!(answer.body(), b"23");
        assert_eq!(header_of(&answer, header::CONTENT_RANGE), "bytes 2-3/10");
        assert!(kept_slice(&file, CLIP, Some("bytes=4-")).await.is_none());

        file.write(4, b"456789").unwrap();
        let answer = kept_slice(&file, CLIP, None).await.unwrap();
        assert_eq!(answer.body(), b"0123456789");
        let answer = kept_slice(&file, CLIP, Some("bytes=-3")).await.unwrap();
        assert_eq!(answer.body(), b"789");
        let answer = kept_slice(&file, CLIP, Some("bytes=10-")).await.unwrap();
        assert_eq!(answer.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(header_of(&answer, header::CONTENT_RANGE), "bytes */10");
    }

    #[test]
    fn a_picture_is_measured_by_its_header() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shot.png");
        image::RgbaImage::new(40, 25).save(&path).unwrap();
        assert_eq!(picture_size(path.to_str().unwrap()), Some((40, 25)));
        let other = dir.path().join("notes.png");
        std::fs::write(&other, b"not a picture").unwrap();
        assert_eq!(picture_size(other.to_str().unwrap()), None);
        assert_eq!(picture_size("shot.png"), None);
        assert_eq!(picture_size(dir.path().to_str().unwrap()), None);
    }

    #[test]
    fn slices_grow_and_shrink_with_the_line() {
        // An id no saved connection has.
        let id = -7;
        let first = next_slice_bytes(id);
        note_rate(id, 2, Duration::from_millis(100));
        assert_eq!(next_slice_bytes(id), first, "two bytes say nothing");
        note_rate(id, 1 << 20, Duration::from_millis(100));
        assert_eq!(next_slice_bytes(id), REMOTE_SCHEME_CHUNK_BYTES);
        note_rate(id, 200_000, Duration::from_secs(2));
        assert_eq!(next_slice_bytes(id), 150_000);
    }
}
