use crate::model::*;
use crate::request_log::{self, BodyPreview, RequestDetail};
pub use crate::request_log::Record;
use axum::{
    body::{to_bytes, Body, Bytes, HttpBody},
    extract::{connect_info::Connected, ConnectInfo, State},
    http::{Request, Response},
    serve::IncomingStream,
    Router,
};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    net::SocketAddr,
    path::{Component, Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
};
use tokio::{
    net::{TcpListener, UdpSocket},
    sync::{watch, Semaphore},
    task::JoinHandle,
};

const MAX_FILE: u64 = 32 * 1024 * 1024;
const MAX_SYNC: usize = 16 * 1024 * 1024;
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub time: u64,
    pub upload: u64,
    pub download: u64,
    pub requests: u64,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Metrics {
    pub upload: u64,
    pub download: u64,
    pub requests: u64,
    pub minutes: Vec<Bucket>,
    pub days: Vec<Bucket>,
    pub records: Vec<Record>,
}
impl Metrics {
    fn record(&mut self, mut r: Record) {
        if r.id.is_empty() { r.id = uuid::Uuid::new_v4().to_string(); }
        if let Some(detail) = &r.detail {
            r.summary = detail.resource.clone();
            r.direction = detail.direction.clone();
            r.has_detail = true;
        }
        self.upload += r.upload;
        self.download += r.download;
        self.requests += 1;
        for (bins, interval) in [(&mut self.minutes, 60), (&mut self.days, 86400)] {
            let time = r.time / interval * interval;
            if bins.last().map(|b| b.time) != Some(time) {
                bins.push(Bucket {
                    time,
                    ..Bucket::default()
                });
            }
            if let Some(b) = bins.last_mut() {
                b.upload += r.upload;
                b.download += r.download;
                b.requests += 1;
            }
        }
        self.minutes.retain(|b| b.time + 7 * 86400 > now());
        self.records.push(r);
        if self.records.len() > 500 {
            self.records.drain(..self.records.len() - 500);
        }
    }
}
pub struct Shared {
    pub config: Config,
    pub data_dir: PathBuf,
    pub metrics: Mutex<Metrics>,
    active_fetches: Mutex<BTreeMap<uuid::Uuid, ActiveFetch>>,
    pub(crate) sync_lock: tokio::sync::Mutex<()>,
    slots: Semaphore,
    duty_watch_slots: Semaphore,
    duty_lock: tokio::sync::Mutex<()>,
    duty_changes: tokio::sync::watch::Sender<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveFetch {
    ip: std::net::IpAddr,
    resource: String,
    started_at: u64,
}

struct FetchGuard {
    state: Arc<Shared>,
    id: uuid::Uuid,
}

impl FetchGuard {
    fn new(state: &Arc<Shared>, peer: SocketAddr, resource: String) -> Self {
        let id = uuid::Uuid::new_v4();
        state.active_fetches.lock().unwrap().insert(id, ActiveFetch {
            ip: peer.ip().to_canonical(),
            resource,
            started_at: now(),
        });
        Self { state: state.clone(), id }
    }
}

impl Drop for FetchGuard {
    fn drop(&mut self) {
        self.state.active_fetches.lock().unwrap().remove(&self.id);
    }
}

struct LoggedBody {
    body: Body,
    state: Arc<Shared>,
    record: Option<Record>,
    active: Option<FetchGuard>,
}

impl LoggedBody {
    fn finish(&mut self) {
        self.active.take();
        if let Some(mut record) = self.record.take() {
            if record.upload > 0 || record.download > 0 {
                record.time = now();
                self.state.metrics.lock().unwrap().record(record);
            }
        }
    }
}

impl HttpBody for LoggedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<http_body::Frame<Bytes>, Self::Error>>> {
        match Pin::new(&mut self.body).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                if let (Some(record), Some(bytes)) = (&mut self.record, frame.data_ref()) {
                    record.upload += bytes.len() as u64;
                }
                if self.body.is_end_stream() { self.finish(); }
                Poll::Ready(Some(Ok(frame)))
            }
            terminal @ (Poll::Ready(None) | Poll::Ready(Some(Err(_)))) => {
                self.finish();
                terminal
            }
            Poll::Pending => Poll::Pending,
        }
    }

    fn is_end_stream(&self) -> bool { self.body.is_end_stream() }

    fn size_hint(&self) -> http_body::SizeHint { self.body.size_hint() }
}

impl Drop for LoggedBody {
    fn drop(&mut self) { self.finish(); }
}
pub struct Running {
    pub shared: Arc<Shared>,
    stop: Option<watch::Sender<()>>,
    http: JoinHandle<()>,
    udp: JoinHandle<()>,
    flush: JoinHandle<()>,
}
impl Running {
    pub async fn stop(mut self) -> Result<(), String> {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        self.udp.abort();
        self.flush.abort();
        if tokio::time::timeout(std::time::Duration::from_secs(3), &mut self.http)
            .await
            .is_err()
        {
            self.http.abort();
            let _ = self.http.await;
        }
        let _ = self.udp.await;
        let _ = self.flush.await;
        self.shared.flush()
    }
}
impl Shared {
    pub fn active_fetches(&self) -> Vec<ActiveFetch> {
        let mut fetches: Vec<_> = self.active_fetches.lock().unwrap().values().cloned().collect();
        fetches.sort_by_key(|item| (item.ip, item.started_at));
        fetches
    }

    pub fn flush(&self) -> Result<(), String> {
        write_json(
            &self.data_dir.join("traffic.json"),
            &*self.metrics.lock().map_err(|e| e.to_string())?,
        )
    }
}
pub async fn start(config: Config, dir: PathBuf) -> Result<Running, String> {
    config.validate()?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let addr = format!(
        "{}:{}",
        if config.host.contains(':') {
            format!("[{}]", config.host)
        } else {
            config.host.clone()
        },
        config.port
    );
    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("HTTP 端口无法监听：{e}"))?;
    let socket = UdpSocket::bind(&addr)
        .await
        .map_err(|e| format!("UDP 端口无法监听：{e}"))?;
    let frp_listener = if let Some(port) = config.frp_proxy_port {
        Some(crate::frp_proxy::FrpListener::bind(port).await
            .map_err(|e| format!("FRP 真实 IP 端口无法监听：{e}"))?)
    } else {
        None
    };
    // A corrupt history must be reported, not silently overwritten.
    let history_path = dir.join("traffic.json");
    let mut metrics: Metrics = if history_path.exists() {
        read_json(&history_path)?
    } else {
        Metrics::default()
    };
    for record in &mut metrics.records {
        if record.id.is_empty() { record.id = uuid::Uuid::new_v4().to_string(); }
    }
    let shared = Arc::new(Shared {
        config,
        data_dir: dir,
        metrics: Mutex::new(metrics),
        active_fetches: Mutex::default(),
        sync_lock: tokio::sync::Mutex::new(()),
        slots: Semaphore::new(32),
        duty_watch_slots: Semaphore::new(128),
        duty_lock: tokio::sync::Mutex::new(()),
        duty_changes: tokio::sync::watch::channel(0).0,
    });
    let router = Router::new().fallback(handle).with_state(shared.clone());
    let (stop, mut direct_shutdown) = watch::channel(());
    let mut frp_shutdown = stop.subscribe();
    let http = tokio::spawn(async move {
        let direct = axum::serve(
            listener,
            router.clone().into_make_service_with_connect_info::<ClientPeer>(),
        )
        .with_graceful_shutdown(async move {
            let _ = direct_shutdown.changed().await;
        });
        if let Some(frp_listener) = frp_listener {
            let tunnel = axum::serve(frp_listener, router.into_make_service_with_connect_info::<ClientPeer>())
                .with_graceful_shutdown(async move { let _ = frp_shutdown.changed().await; });
            let _ = tokio::join!(direct, tunnel);
        } else {
            let _ = direct.await;
        }
    });
    let udp_state = shared.clone();
    let udp = tokio::spawn(async move {
        let mut buffer = [0u8; 2048];
        while let Ok((len, peer)) = socket.recv_from(&mut buffer).await {
            // Each reply stays below a typical network MTU. Custom UDP clients can retry chunks.
            let request: Value = serde_json::from_slice(&buffer[..len]).unwrap_or(Value::Null);
            if request["token"].as_str() != Some(udp_state.config.access_token.as_str()) {
                continue;
            }
            let path = request["path"].as_str().unwrap_or("/api/v1/health");
            let (resource, _) = request_log::resource(&udp_state.config, path);
            let _active = (path != "/api/v1/health").then(|| FetchGuard::new(&udp_state, peer,
                request_log::redact_text(&resource, &udp_state.config.access_token)));
            let started = std::time::Instant::now();
            let (status, value) = if path == "/api/v1/health" {
                (200, json!({"service":"question-bank-service","version":1}))
            } else {
                udp_read(&udp_state, path, request["offset"].as_u64().unwrap_or(0)).await
            };
            let bytes = serde_json::to_vec(&value).unwrap_or_default();
            let sent = socket.send_to(&bytes, peer).await.unwrap_or(0);
            udp_state.metrics.lock().unwrap().record(Record {
                time: now(),
                method: "UDP".into(),
                path: request_log::redact_text(path, &udp_state.config.access_token),
                status,
                upload: sent as u64,
                download: len as u64,
                peer: peer.to_string(),
                detail: Some(RequestDetail {
                    protocol: "UDP".into(), direction: "upload".into(),
                    duration_ms: started.elapsed().as_millis() as u64,
                    resource,
                    request_body: request_log::preview(&buffer[..len], "application/json", &udp_state.config.access_token),
                    response_body: request_log::preview(&bytes[..sent], "application/json", &udp_state.config.access_token),
                    ..RequestDetail::default()
                }),
                ..Record::default()
            });
        }
    });
    let flush_state = shared.clone();
    let flush = tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            if let Err(e) = flush_state.flush() {
                eprintln!("流量记录保存失败：{e}");
            }
        }
    });
    Ok(Running {
        shared,
        stop: Some(stop),
        http,
        udp,
        flush,
    })
}
async fn udp_read(state: &Arc<Shared>, path: &str, offset: u64) -> (u16, Value) {
    use base64::Engine;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let read = async {
        if let Some(rest) = path.strip_prefix("/files/") {
            let (id, relative) = rest.split_once('/').ok_or((404, "文件不存在".into()))?;
            let mount = state
                .config
                .mounts
                .iter()
                .find(|m| m.enabled && m.id == id)
                .ok_or((404, "目录不存在".into()))?;
            let file = safe_file(&mount.path, relative).map_err(|e| (403, e))?;
            if !mount_file_allowed(mount, &file) || !file.is_file() {
                return Err((404, "文件不存在".into()));
            }
            let total = fs::metadata(&file).map_err(|e| (500, e.to_string()))?.len();
            if total > file_limit(mount) || offset > total {
                return Err((413, "文件过大或偏移超出范围".into()));
            }
            let mut file = tokio::fs::File::open(file)
                .await
                .map_err(|e| (500, e.to_string()))?;
            file.seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|e| (500, e.to_string()))?;
            let mut bytes = vec![0u8; 768];
            let n = file
                .read(&mut bytes)
                .await
                .map_err(|e| (500, e.to_string()))?;
            bytes.truncate(n);
            return Ok((200, total, bytes));
        }
        let response = route(state, "GET", path, &[], None).await?;
        let status = response.status().as_u16();
        let bytes = to_bytes(response.into_body(), MAX_FILE as usize)
            .await
            .map_err(|e| (500, e.to_string()))?;
        let total = bytes.len() as u64;
        if offset > total {
            return Err((400, "偏移超出范围".into()));
        }
        Ok::<_, (u16, String)>((
            status,
            total,
            bytes[offset as usize..std::cmp::min(bytes.len(), offset as usize + 768)].to_vec(),
        ))
    }
    .await;
    match read {
        Ok((status, total, bytes)) => (
            status,
            json!({"status":status,"offset":offset,"total":total,"encoding":"base64","data":base64::engine::general_purpose::STANDARD.encode(bytes)}),
        ),
        Err((status, error)) => (status, json!({"status":status,"error":error})),
    }
}
fn response(status: u16, value: Value) -> Response<Body> {
    bytes_response(
        status,
        "application/json; charset=utf-8",
        if status == 204 { vec![] } else { serde_json::to_vec(&value).unwrap_or_default() },
    )
}
fn bytes_response(status: u16, mime: &str, bytes: Vec<u8>) -> Response<Body> {
    let preview = request_log::preview(&bytes, mime, "");
    let mut response = Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
        .header(
            "Access-Control-Allow-Headers",
            "Authorization, Content-Type, X-Account-Token",
        )
        .body(Body::from(bytes))
        .unwrap();
    response.extensions_mut().insert(preview);
    response
}

#[derive(Clone)]
struct CompressDutyFile;

fn accepts_gzip(headers: &axum::http::HeaderMap) -> bool {
    headers.get_all("accept-encoding").iter().filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(',')).any(|encoding| {
            let (name, parameters) = encoding.split_once(';').unwrap_or((encoding, ""));
            name.trim().eq_ignore_ascii_case("gzip") &&
                (!parameters.trim().starts_with("q=") ||
                    parameters.trim()[2..].parse::<f32>().is_ok_and(|q| q > 0.0 && q <= 1.0))
        })
}

async fn gzip_duty_file(response: Response<Body>) -> Response<Body> {
    let (mut head, body) = response.into_parts();
    let data = match to_bytes(body, MAX_FILE as usize).await {
        Ok(data) => data,
        Err(error) => return self::response(500, json!({"error":error.to_string()})),
    };
    let raw = data.clone();
    let compressed = tokio::task::spawn_blocking(move || {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&raw)?;
        encoder.finish()
    }).await;
    let body = match compressed {
        Ok(Ok(bytes)) if bytes.len() < data.len() => {
            head.headers.insert("content-encoding", axum::http::HeaderValue::from_static("gzip"));
            head.headers.remove("content-length");
            Body::from(bytes)
        }
        _ => Body::from(data),
    };
    Response::from_parts(head, body)
}
#[derive(Clone, Copy)]
struct ClientPeer(SocketAddr);

impl Connected<IncomingStream<'_, TcpListener>> for ClientPeer {
    fn connect_info(stream: IncomingStream<'_, TcpListener>) -> Self { Self(*stream.remote_addr()) }
}

impl Connected<IncomingStream<'_, crate::frp_proxy::FrpListener>> for ClientPeer {
    fn connect_info(stream: IncomingStream<'_, crate::frp_proxy::FrpListener>) -> Self { Self(*stream.remote_addr()) }
}

async fn handle(
    State(state): State<Arc<Shared>>,
    ConnectInfo(ClientPeer(peer)): ConnectInfo<ClientPeer>,
    req: Request<Body>,
) -> Response<Body> {
    let started = std::time::Instant::now();
    let method = req.method().to_string();
    let path = req.uri().path().to_owned();
    let secret = &state.config.access_token;
    let (resource, local_path) = request_log::resource(&state.config, &path);
    let mut detail = RequestDetail {
        protocol: format!("{:?}", req.version()),
        direction: if ["PUT", "POST", "PATCH"].contains(&method.as_str()) {"download"} else {"upload"}.into(),
        resource, local_path,
        query: request_log::query(req.uri().query().unwrap_or(""), secret),
        request_headers: request_log::headers(req.headers(), secret),
        request_body: BodyPreview { kind: "unread".into(), text: "请求体未读取".into(), truncated: false },
        ..RequestDetail::default()
    };
    let content_type = req.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
    let account_token = req.headers().get("x-account-token").and_then(|v| v.to_str().ok()).map(|v| v.to_owned());
    let authorized = req
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.strip_prefix("Bearer ") == Some(state.config.access_token.as_str()))
        .unwrap_or(false);
    let gzip = accepts_gzip(req.headers());
    let watch = method == "GET" && path.starts_with("/api/v1/duty-shared/watch/");
    let permit = if watch { state.duty_watch_slots.try_acquire() } else { state.slots.try_acquire() };
    detail.resource = request_log::redact_text(&detail.resource, secret);
    let mut active = (authorized && permit.is_ok() && method == "GET" && !watch && path != "/api/v1/health")
        .then(|| FetchGuard::new(&state, peer, detail.resource.clone()));
    let mut download = 0;
    let res = if method == "OPTIONS" {
        response(204, Value::Null)
    } else if permit.is_err() {
        response(429, json!({"error":"服务繁忙，请稍后重试"}))
    } else if !authorized {
        response(401, json!({"error":"访问密钥无效"}))
    } else {
        match tokio::time::timeout(
            std::time::Duration::from_secs(30),
            to_bytes(req.into_body(), MAX_SYNC),
        )
        .await
        {
            Ok(Ok(body)) => {
                download = body.len() as u64;
                if !private_api(&path) {
                    detail.request_body = request_log::preview(&body, &content_type, secret);
                }
                match route(&state, &method, &path, &body, account_token.as_deref()).await {
                    Ok(r) => r,
                    Err((code, e)) => response(code, json!({"error":e})),
                }
            }
            Ok(Err(_)) => response(413, json!({"error":"请求体超过 16 MiB"})),
            Err(_) => response(408, json!({"error":"读取请求超时"})),
        }
    };
    let res = if gzip && res.extensions().get::<CompressDutyFile>().is_some() {
        gzip_duty_file(res).await
    } else {
        res
    };
    drop(permit);
    if download == 0 && res.body().is_end_stream() {
        return res;
    }
    if watch && authorized && res.status().is_success() {
        active = Some(FetchGuard::new(&state, peer, detail.resource.clone()));
    }
    detail.duration_ms = started.elapsed().as_millis() as u64;
    detail.response_headers = request_log::headers(res.headers(), secret);
    detail.response_body = (!private_api(&path)).then(|| res.extensions().get::<BodyPreview>())
        .flatten().cloned().unwrap_or(BodyPreview {
        kind: "binary".into(), text: "流式文件，内容不展开".into(), truncated: false,
    });
    detail.response_body.text = request_log::redact_text(&detail.response_body.text, secret);
    let record = Record {
        method,
        path: request_log::redact_text(&path, secret),
        status: res.status().as_u16(),
        download,
        peer: peer.to_string(),
        detail: Some(detail),
        ..Record::default()
    };
    res.map(|body| Body::new(LoggedBody { body, state, record: Some(record), active }))
}
type ApiResult = Result<Response<Body>, (u16, String)>;

pub async fn desk_request(
    state: &Arc<Shared>, method: &str, path: &str, body: &[u8], account_token: Option<&str>,
) -> Result<(u16, String), String> {
    // 只在本机服务台读取已发布的底表，不向 HTTP 路由开放。
    if let Some(resource) = path.strip_prefix("/api/v1/desk-duty-source/") {
        use base64::Engine;
        if method != "GET" { return Err("仅支持读取排班表".into()); }
        let (id, relative) = resource.split_once('/').ok_or("排班表路径无效")?;
        let (file, _) = published_duty(state, id, relative).map_err(|(_, e)| e)?;
        return tokio::task::spawn_blocking(move || {
            if fs::metadata(&file).map_err(|e| e.to_string())?.len() > MAX_FILE {
                return Err("排班表超过发布大小限制".into());
            }
            let bytes = fs::read(file).map_err(|e| e.to_string())?;
            Ok((200, json!({"data":base64::engine::general_purpose::STANDARD.encode(bytes)}).to_string()))
        }).await.map_err(|e| e.to_string())?;
    }
    let reply = if body.len() > MAX_SYNC {
        response(413, json!({"error":"请求体超过 16 MiB"}))
    } else {
        route(state, method, path, body, account_token).await
            .unwrap_or_else(|(status, error)| response(status, json!({"error":error})))
    };
    let status = reply.status().as_u16();
    let bytes = to_bytes(reply.into_body(), MAX_SYNC).await.map_err(|e| e.to_string())?;
    Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
}
/// 这些接口的请求/响应体含账号、标注和规则内容，不写入流量日志明细。
fn private_api(path: &str) -> bool {
    ["/api/v1/accounts", "/api/v1/duty-shared/", "/api/v1/duty-rules/", "/api/v1/duty-rule-drafts/", "/api/v1/duty-rule-versions/"]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}
fn published_duty(state: &Shared, id: &str, relative: &str) -> Result<(PathBuf, String), (u16, String)> {
    let missing = || (404, "找不到发布排班表".into());
    let mount = state.config.mounts.iter().find(|m| m.enabled && m.kind == "duty" && m.id == id)
        .ok_or_else(missing)?;
    let root = fs::canonicalize(&mount.path).map_err(|_| missing())?;
    let file = safe_file(&mount.path, relative).map_err(|_| missing())?;
    if !file.is_file() || !(is_duty_excel(&file) || ext(&file) == "json") {
        return Err(missing());
    }
    let relative = file.strip_prefix(root).map_err(|_| missing())?.to_string_lossy().replace('\\', "/");
    Ok((file, relative))
}

fn shared_duty_document(state: &Shared, id: &str, file: &Path, relative: &str) -> Result<PathBuf, (u16, String)> {
    let key = format!("{:x}", Sha256::digest(format!("{id}/{relative}").as_bytes()));
    let legacy = state.data_dir.join("duty-shared").join(format!("{key}.json"));
    crate::duty_shared::beside_workbook(file, &legacy)
}

async fn duty_rules_route(
    state: &Arc<Shared>,
    method: &str,
    rest: &str,
    body: &[u8],
    account: Option<&crate::accounts::PublicUser>,
    editing: bool,
) -> ApiResult {
    if editing { require_admin(account)?; }
    if method != "GET" && !(editing && matches!(method, "PUT" | "POST")) {
        return Err((405, "请使用新版规则管理页保存草稿或发布".into()));
    }
    let (id, relative) = rest.split_once('/').ok_or((404, "找不到发布排班表".into()))?;
    let (file, _) = published_duty(state, id, relative)?;
    // 与共享标注共用同一把锁：规则写入和标注写入不会互相覆盖侧车文件。
    let _guard = state.duty_lock.lock().await;
    let document = crate::duty_rules::document(&file)?;
    if method == "PUT" {
        let body = body.to_vec();
        let saved = tokio::task::spawn_blocking(move || crate::duty_rules::save(&document, &body))
            .await.map_err(|error| (500, error.to_string()))?;
        let (status, value) = saved?;
        return Ok(response(status, value));
    }
    let publish = method == "POST";
    let body = body.to_vec();
    let value = tokio::task::spawn_blocking(move || {
        if publish { crate::duty_rules::publish(&document, &body) }
        else if editing { crate::duty_rules::draft(&document) }
        else { crate::duty_rules::read(&document) }
    })
        .await.map_err(|error| (500, error.to_string()))??;
    Ok(response(200, value))
}

async fn duty_rule_versions_route(
    state: &Arc<Shared>,
    method: &str,
    rest: &str,
    body: &[u8],
    account: Option<&crate::accounts::PublicUser>,
) -> ApiResult {
    require_admin(account)?;
    if !matches!(method, "GET" | "POST") {
        return Err((405, "版本管理仅支持 GET / POST".into()));
    }
    let (id, relative) = rest.split_once('/').ok_or((404, "找不到发布排班表".into()))?;
    let (file, _) = published_duty(state, id, relative)?;
    let _guard = state.duty_lock.lock().await;
    let document = crate::duty_rules::document(&file)?;
    let body = body.to_vec();
    let rollback = method == "POST";
    let value = tokio::task::spawn_blocking(move || {
        if rollback { crate::duty_rules::rollback(&document, &body) }
        else { crate::duty_rules::versions(&document) }
    }).await.map_err(|error| (500, error.to_string()))??;
    Ok(response(200, value))
}

async fn shared_duty(
    state: &Arc<Shared>,
    method: &str,
    rest: &str,
    body: &[u8],
    account: Option<crate::accounts::PublicUser>,
) -> ApiResult {
    let (since, resource) = if let Some(watch) = rest.strip_prefix("watch/") {
        let (version, resource) = watch.split_once('/').ok_or((400, "订阅路径无效".into()))?;
        let version = version.parse::<u64>().map_err(|_| (400, "共享版本无效".into()))?;
        (Some(version), resource)
    } else {
        (None, rest.strip_prefix("sheet/").ok_or((404, "找不到共享排班接口".into()))?)
    };
    if method != "GET" && (method != "PUT" || since.is_some()) {
        return Err((405, "共享标注仅支持 GET / PUT".into()));
    }
    let (id, relative) = resource.split_once('/').ok_or((404, "找不到发布排班表".into()))?;
    let (file, relative) = published_duty(state, id, relative)?;
    let document = {
        let _guard = state.duty_lock.lock().await;
        shared_duty_document(state, id, &file, &relative)?
    };
    if method == "PUT" {
        // 只有管理员直接写入；普通成员和未登录用户都进入待审队列，由管理员逐条批复。
        if !account.as_ref().is_some_and(|user| user.role == "admin") {
            let submission = crate::duty_shared::parse(body)?;
            let (account_id, account_name) = account
                .as_ref()
                .map(|user| (user.id.clone(), user.username.clone()))
                .unwrap_or_default();
            let dir = state.data_dir.clone();
            let _guard = state.duty_lock.lock().await;
            let snapshot = crate::duty_shared::read(&document)?;
            let approval = crate::duty_approvals::Approval {
                id: uuid::Uuid::new_v4().to_string(),
                batch_id: submission.id,
                account: account_id,
                account_name,
                anonymous_submitter: if account.is_none() { submission.anonymous_submitter } else { None },
                resource_id: id.to_owned(),
                relative,
                changes: submission.changes,
                before: submission.before,
                reference: submission.reference,
                adjusted: false,
                target_revision: snapshot.revision,
                created_at: now(),
            };
            let (queued, snapshot) = tokio::task::spawn_blocking(move || {
                let queued = crate::duty_approvals::add(&dir, approval, &snapshot)?;
                Ok::<_, (u16, String)>((queued, snapshot))
            }).await.map_err(|error| (500, error.to_string()))??;
            let Some(queued) = queued else {
                return Ok(response(200, json!(snapshot)));
            };
            return Ok(response(202, json!({
                "pending": true,
                "approvalId": queued.id,
                "message": "已提交管理员审核"
            })));
        }
        let _guard = state.duty_lock.lock().await;
        let body = body.to_vec();
        let (status, snapshot, changed) = tokio::task::spawn_blocking(move || crate::duty_shared::save(&document, &body))
            .await.map_err(|error| (500, error.to_string()))??;
        if changed {
            state.duty_changes.send_modify(|change| *change = change.wrapping_add(1));
        }
        return Ok(response(status, json!(snapshot)));
    }
    // Subscribe before reading so a write between read and wait cannot be missed.
    let mut changes = state.duty_changes.subscribe();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(18);
    loop {
        let path = document.clone();
        let snapshot = tokio::task::spawn_blocking(move || crate::duty_shared::read(&path))
            .await.map_err(|error| (500, error.to_string()))??;
        if since != Some(snapshot.revision) {
            return Ok(response(200, json!(snapshot)));
        }
        if tokio::time::timeout_at(deadline, changes.changed()).await.is_err() {
            return Ok(response(204, Value::Null));
        }
    }
}

async fn accounts_route(
    state: &Arc<Shared>,
    method: &str,
    rest: &str,
    body: &[u8],
    account: Option<&crate::accounts::PublicUser>,
    token: Option<&str>,
) -> ApiResult {
    let dir = state.data_dir.clone();
    let input = || -> Result<Value, (u16, String)> {
        serde_json::from_slice(body).map_err(|_| (400, "JSON 格式无效".into()))
    };
    match (method, rest) {
        ("POST", "/register") => {
            let value = input()?;
            let user = crate::accounts::register(
                &dir,
                value["username"].as_str().unwrap_or_default(),
                value["password"].as_str().unwrap_or_default(),
            )?;
            Ok(response(201, json!({"user":user,"message":"注册成功，等待管理员开通"})))
        }
        ("POST", "/login") => {
            let value = input()?;
            let (token, user) = crate::accounts::login(
                &dir,
                value["username"].as_str().unwrap_or_default(),
                value["password"].as_str().unwrap_or_default(),
            )?;
            Ok(response(200, json!({"token":token,"user":user})))
        }
        ("POST", "/logout") => {
            let token = token.ok_or((401, "请先登录".into()))?;
            let _lock = state.sync_lock.lock().await;
            crate::accounts::logout(&dir, token)?;
            Ok(response(204, Value::Null))
        }
        ("GET", "/me") => {
            let user = account.ok_or((401, "请先登录".into()))?;
            Ok(response(200, json!({"user":user})))
        }
        ("GET", "") => {
            require_admin(account)?;
            let _lock = state.sync_lock.lock().await;
            let users = crate::accounts::list(&dir)?;
            Ok(response(200, json!({"users":users})))
        }
        ("POST", "/create") => {
            require_admin(account)?;
            let value = input()?;
            let _lock = state.sync_lock.lock().await;
            let user = crate::accounts::create(
                &dir,
                value["username"].as_str().unwrap_or_default(),
                value["password"].as_str().unwrap_or_default(),
                value["role"].as_str().unwrap_or("member"),
                value["enabled"].as_bool().unwrap_or(true),
            )?;
            Ok(response(201, json!({"user":user})))
        }
        ("POST", rest) if rest.ends_with("/enabled") => {
            require_admin(account)?;
            let id = rest.trim_end_matches("/enabled").trim_start_matches('/');
            if !valid_id(id) {
                return Err((400, "账号标识无效".into()));
            }
            let value = input()?;
            let _lock = state.sync_lock.lock().await;
            let user = crate::accounts::set_enabled(&dir, id, value["enabled"].as_bool().unwrap_or(false))?;
            Ok(response(200, json!({"user":user})))
        }
        _ => Err((404, "账户接口不存在".into())),
    }
}

fn require_admin(account: Option<&crate::accounts::PublicUser>) -> Result<(), (u16, String)> {
    match account {
        Some(user) if user.role == "admin" => Ok(()),
        Some(_) => Err((403, "需要管理员权限".into())),
        None => Err((401, "请先登录".into())),
    }
}

struct ApprovalContext {
    file: Option<PathBuf>,
    snapshot: crate::duty_shared::Snapshot,
    published: std::cell::OnceCell<Option<Value>>,
}

impl ApprovalContext {
    fn load(state: &Shared, item: &crate::duty_approvals::Approval) -> Result<Self, (u16, String)> {
        let (file, snapshot) = match published_duty(state, &item.resource_id, &encoded(Path::new(&item.relative))) {
            Ok((file, relative)) => {
                let document = shared_duty_document(state, &item.resource_id, &file, &relative)?;
                (Some(file), crate::duty_shared::read(&document)?)
            }
            Err((404, _)) => (None, crate::duty_shared::Snapshot::default()),
            Err(error) => return Err(error),
        };
        Ok(Self { file, snapshot, published: Default::default() })
    }

    fn current_value(&self, item: &crate::duty_approvals::Approval, key: &str) -> Option<Value> {
        if let Some(entry) = self.snapshot.entries.get(key) { return Some(entry.value.clone()); }
        let published = self.published.get_or_init(|| {
            let file = self.file.as_ref().filter(|file| ext(file) == "json")?;
            read_json::<Value>(file).ok().filter(|value| value["shifts"].is_array())
        });
        if let Some(published) = published.as_ref() {
            let parts = key.split('/').collect::<Vec<_>>();
            match parts.as_slice() {
                ["role", date, group, shift] => {
                    let row = published["roles"].as_array().into_iter().flatten().find(|row| {
                        let kind = if row["shiftType"] == "night" { "night" } else { "white" };
                        row["date"] == *date && row["group"].as_str().unwrap_or_default() == *group && kind == *shift
                    });
                    return Some(row.cloned().unwrap_or(Value::Null));
                }
                ["drill", date, group] => {
                    let rows = published["drills"].as_array().into_iter().flatten()
                        .filter(|row| row["date"] == *date && row["group"].as_str().unwrap_or_default() == *group)
                        .cloned().collect();
                    return Some(Value::Array(rows));
                }
                ["shift", date] => {
                    let rows = published["shifts"].as_array().into_iter().flatten()
                        .filter(|row| row["date"] == *date).cloned().collect();
                    return Some(Value::Array(rows));
                }
                _ => {}
            }
        }
        item.reference.get(key).cloned()
    }

    fn effective(&self, item: &crate::duty_approvals::Approval, key: &str, after: &Value) -> bool {
        use crate::duty_shared::{apply_operation, same_annotation};
        let before = item.before.get(key);
        if before.is_some_and(|before| same_annotation(key, before, after)) { return false; }
        let Some(current) = self.current_value(item, key) else { return true; };
        match apply_operation(key, &current, before, after) {
            Ok(result) => !same_annotation(key, &current, &result),
            Err(_) => true,
        }
    }
}

fn effective_approvals(
    state: &Shared,
    items: Vec<crate::duty_approvals::Approval>,
) -> Result<Vec<(crate::duty_approvals::Approval, u64, serde_json::Map<String, Value>)>, (u16, String)> {
    let mut contexts = std::collections::BTreeMap::new();
    let mut results = vec![];
    for item in items {
        let id = (item.resource_id.clone(), item.relative.clone());
        let (context, queue) = match contexts.entry(id) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                let context = ApprovalContext::load(state, &item)?;
                let queue = crate::duty_approvals::reconcile_reverts(&state.data_dir, &item, &context.snapshot)?;
                entry.insert((context, queue))
            }
        };
        let Some(mut item) = queue.remove(&item.id) else { continue; };
        let changes: std::collections::BTreeMap<_, _> = item.changes.iter()
            .filter(|(key, value)| context.effective(&item, key, value))
            .map(|(key, value)| (key.clone(), value.clone())).collect();
        if changes.is_empty() {
            crate::duty_approvals::retire_unchanged(&state.data_dir, &item)?;
            continue;
        }
        if changes.len() != item.changes.len() {
            crate::duty_approvals::keep_remaining(&state.data_dir, &item, changes.clone())?;
            item.adjusted = true;
        }
        item.changes = changes;
        let current = item.changes.keys()
            .filter_map(|key| context.current_value(&item, key).map(|value| (key.clone(), value)))
            .collect();
        results.push((item, context.snapshot.revision, current));
    }
    Ok(results)
}

fn with_current(state: &Shared, items: Vec<crate::duty_approvals::Approval>) -> Result<Value, (u16, String)> {
    let value = effective_approvals(state, items)?.into_iter().map(|(item, revision, current)| {
        json!({
            "id": item.id,
            "batchId": item.batch_id,
            "account": item.account,
            "accountName": item.account_name,
            "anonymousSubmitter": item.anonymous_submitter,
            "resourceId": item.resource_id,
            "relative": item.relative,
            "revision": revision,
            "targetRevision": item.target_revision,
            "createdAt": item.created_at,
            "changes": item.changes,
            "before": item.before,
            "current": current,
        })
    }).collect::<Vec<_>>();
    Ok(json!({"items": value, "effectiveOnly": true}))
}

async fn approvals_route(
    state: &Arc<Shared>,
    method: &str,
    rest: &str,
    body: &[u8],
    account: Option<&crate::accounts::PublicUser>,
) -> ApiResult {
    let dir = state.data_dir.clone();
    match (method, rest) {
        ("POST", "/status") => {
            let _guard = state.duty_lock.lock().await;
            let status = crate::duty_approvals::pending_status(&dir, body, |items| {
                Ok(effective_approvals(state, items)?.into_iter().map(|(item, _, _)| item).collect())
            })?;
            Ok(response(200, status))
        }
        ("GET", "/mine") => {
            let user = account.ok_or((401, "请先登录".into()))?;
            let _guard = state.duty_lock.lock().await;
            let items = crate::duty_approvals::mine(&dir, &user.id)?;
            Ok(response(200, with_current(state, items)?))
        }
        ("GET", "") => {
            require_admin(account)?;
            let _guard = state.duty_lock.lock().await;
            let items = crate::duty_approvals::list_all(&dir)?;
            Ok(response(200, with_current(state, items)?))
        }
        ("POST", rest) if rest.ends_with("/decide") => {
            require_admin(account)?;
            let id = rest.trim_end_matches("/decide").trim_start_matches('/');
            let input: Value = serde_json::from_slice(body).map_err(|_| (400, "JSON 格式无效".into()))?;
            let keys = |name: &str| input[name].as_array().map(|list| list.iter()
                .filter_map(|key| key.as_str().map(str::to_owned)).collect::<Vec<_>>()).unwrap_or_default();
            let approve = keys("approve");
            let reject = keys("reject");
            let _guard = state.duty_lock.lock().await;
            let approval = crate::duty_approvals::find(&dir, id)?
                .ok_or((404, "审批项不存在".into()))?;
            if approve.is_empty() && reject.is_empty() {
                return Err((400, "请选择要通过或驳回的修改".into()));
            }
            let context = ApprovalContext::load(state, &approval)?;
            let mut queue = crate::duty_approvals::reconcile_reverts(&dir, &approval, &context.snapshot)?;
            let Some(approval) = queue.remove(id) else {
                return Ok(response(200, json!({
                    "revision": context.snapshot.revision, "applied": [], "rejected": [], "pending": [],
                })));
            };
            let mut accepted = vec![];
            let mut rejected = vec![];
            let mut remaining = std::collections::BTreeMap::new();
            for (key, value) in &approval.changes {
                if !context.effective(&approval, key, value) { continue; }
                if approve.iter().any(|item| item == key) {
                    accepted.push((key.clone(), value.clone()));
                } else if reject.iter().any(|item| item == key) {
                    rejected.push(key.clone());
                } else {
                    // 既没通过也没驳回：留在队列里，管理员可以稍后再处理。
                    remaining.insert(key.clone(), value.clone());
                }
            }
            let batch_id = format!("approve-{}", approval.id);
            let (file, relative) = published_duty(state, &approval.resource_id, &encoded(Path::new(&approval.relative)))?;
            let document = shared_duty_document(state, &approval.resource_id, &file, &relative)?;
            let values = accepted.iter().map(|(key, value)| {
                let before = approval.before.get(key);
                let current = context.current_value(&approval, key);
                let current = current.as_ref().or(before).unwrap_or(&Value::Null);
                let merged = crate::duty_shared::apply_operation(key, current, before, value)?;
                Ok((key.clone(), merged))
            }).collect::<Result<Vec<_>, (u16, String)>>()?;
            let accepted_for_apply = values;
            let batch_for_apply = batch_id.clone();
            let rejected_for_record = rejected.clone();
            let mut snapshot = None;
            if !accepted_for_apply.is_empty() || !rejected_for_record.is_empty() {
                let decision = crate::duty_shared::Decision {
                    approval: approval.id.clone(),
                    version: String::new(),
                    approved: accepted.iter().map(|(key, _)| key.clone()).collect(),
                    rejected: rejected_for_record,
                    at: now(),
                };
                let (status, result, changed) = tokio::task::spawn_blocking(move || {
                    crate::duty_shared::apply(&document, &batch_for_apply, &accepted_for_apply, decision)
                })
                .await.map_err(|error| (500, error.to_string()))??;
                if status != 200 {
                    return Err((status, "批复写入失败".into()));
                }
                if changed {
                    state.duty_changes.send_modify(|change| *change = change.wrapping_add(1));
                }
                snapshot = Some(result);
            }
            let pending_keys = remaining.keys().cloned().collect::<Vec<_>>();
            if remaining.is_empty() {
                crate::duty_approvals::remove(&dir, &approval)?;
            } else {
                crate::duty_approvals::keep_remaining(&dir, &approval, remaining)?;
            }
            let revision = snapshot.map(|item| item.revision).unwrap_or(context.snapshot.revision);
            Ok(response(200, json!({
                "revision": revision,
                "applied": accepted.iter().map(|(key, _)| key.clone()).collect::<Vec<_>>(),
                "rejected": rejected,
                "pending": pending_keys,
            })))
        }
        _ => Err((404, "审批接口不存在".into())),
    }
}

async fn route(
    state: &Arc<Shared>,
    method: &str,
    path: &str,
    body: &[u8],
    account_token: Option<&str>,
) -> ApiResult {
    let account = match account_token {
        Some(token) => crate::accounts::from_token(&state.data_dir, token)?,
        None => None,
    };
    if let Some(rest) = path.strip_prefix("/api/v1/duty-rule-versions/") {
        return duty_rule_versions_route(state, method, rest, body, account.as_ref()).await;
    }
    if let Some(rest) = path.strip_prefix("/api/v1/duty-rules/") {
        return duty_rules_route(state, method, rest, body, account.as_ref(), false).await;
    }
    if let Some(rest) = path.strip_prefix("/api/v1/duty-rule-drafts/") {
        return duty_rules_route(state, method, rest, body, account.as_ref(), true).await;
    }
    if let Some(rest) = path.strip_prefix("/api/v1/duty-shared/") {
        return shared_duty(state, method, rest, body, account).await;
    }
    if let Some(rest) = path.strip_prefix("/api/v1/accounts") {
        return accounts_route(state, method, rest, body, account.as_ref(), account_token).await;
    }
    if let Some(rest) = path.strip_prefix("/api/v1/duty-approvals") {
        return approvals_route(state, method, rest, body, account.as_ref()).await;
    }
    if let Some(rest) = path.strip_prefix("/api/v1/text-history/") {
        let _lock = state.sync_lock.lock().await;
        let mounts=state.config.mounts.clone();let data=state.data_dir.clone();
        let method=method.to_owned();let rest=rest.to_owned();let body=body.to_vec();
        let (status,value)=tokio::task::spawn_blocking(move||crate::text_history::history(&mounts,&data,&method,&rest,&body)).await.map_err(|e|(500,e.to_string()))??;
        return Ok(response(status,value));
    }
    if path == "/api/v1/text" {
        if method != "GET" { return Err((405,"文本目录列表仅支持 GET".into())); }
        let mounts = state.config.mounts.clone();
        let value = tokio::task::spawn_blocking(move || crate::text_sync::catalog(&mounts)).await
            .map_err(|e|(500,e.to_string()))?.map_err(|e|(500,e))?;
        return Ok(response(200,value));
    }
    if let Some(rest) = path.strip_prefix("/api/v1/text/") {
        let _lock = state.sync_lock.lock().await;
        let mounts = state.config.mounts.clone();
        let method = method.to_owned(); let rest = rest.to_owned(); let body = body.to_vec();
        let data = state.data_dir.clone();
        let (status,value) = tokio::task::spawn_blocking(move || crate::text_history::save(&mounts,&data,&method,&rest,&body))
            .await.map_err(|e|(500,e.to_string()))??;
        return Ok(response(status,value));
    }
    if let Some(rest) = path.strip_prefix("/api/v1/bank-sync/") {
        let _lock = state.sync_lock.lock().await;
        let (status, value) = crate::bank_sync::route(&state.data_dir, &state.config.mounts, method, rest, body)?;
        return Ok(response(status, value));
    }
    if method == "GET" && path == "/api/v1/health" {
        return Ok(response(
            200,
            json!({"service":"question-bank-service","version":1}),
        ));
    }
    if let Some(rest) = path.strip_prefix("/api/v1/sync/") {
        let Some((space, kind)) = rest.split_once('/') else {
            return Err((400, "同步路径无效".into()));
        };
        if ["banks", "duty"].contains(&kind) {
            return Err((410, "题库和值班表不使用同步存储，请从发布目录手动获取".into()));
        }
        if !valid_id(space) || !["knowledge", "summaries", "chat", "config"].contains(&kind) {
            return Err((400, "同步空间或数据类型无效".into()));
        }
        let _lock = state.sync_lock.lock().await;
        if kind == "config" {
            if method == "GET" {
                return Ok(response(200, crate::api_config::load(&state.data_dir, space).map_err(|e| (500, e))?));
            }
            if method == "PUT" {
                let input: Value = serde_json::from_slice(body).map_err(|_| (400, "JSON 格式无效".into()))?;
                let revision = input["baseRevision"].as_u64().ok_or((400, "同步版本无效".into()))?;
                crate::api_config::validate(&input["data"]).map_err(|e| (400, e))?;
                let (status, next) = crate::api_config::save(&state.data_dir, space, revision, input["data"].clone()).map_err(|e| (500, e))?;
                return Ok(response(status, next));
            }
            return Err((405, "只支持 GET / PUT".into()));
        }
        let file = state
            .data_dir
            .join("sync")
            .join(space)
            .join(format!("{kind}.json"));
        let current: Value = if file.exists() {
            read_json(&file).map_err(|e| (500, e))?
        } else {
            json!({"revision":0,"data":null})
        };
        if method == "GET" {
            return Ok(response(200, current));
        }
        if method == "PUT" {
            let input: Value =
                serde_json::from_slice(body).map_err(|_| (400, "JSON 格式无效".into()))?;
            if input["baseRevision"].as_u64().is_none() || !input["data"].is_object() {
                return Err((400, "同步数据缺少版本或内容".into()));
            }
            if input["baseRevision"] != current["revision"] {
                return Ok(response(409, current));
            }
            let next = json!({"revision":current["revision"].as_u64().unwrap_or(0)+1,"data":input["data"],"updatedAt":now()});
            write_json(&file, &next).map_err(|e| (500, e))?;
            return Ok(response(200, next));
        }
        return Err((405, "只支持 GET / PUT".into()));
    }
    if method != "GET" {
        return Err((405, "只支持读取资源".into()));
    }
    if [
        "/bank-index.json",
        "/duty-index.json",
        "/api/v1/knowledge",
        "/api/v1/catalog",
        "/app-update.json",
    ]
    .contains(&path)
    {
        let mounts: Vec<Mount> = state.config.mounts.iter()
            .filter(|m| path != "/app-update.json" || m.kind == "package").cloned().collect();
        let catalog = tokio::task::spawn_blocking(move || catalog(&mounts))
            .await
            .map_err(|e| (500, e.to_string()))?
            .map_err(|e| (500, e))?;
        let value = match path {
            "/bank-index.json" => catalog["banks"].clone(),
            "/duty-index.json" => catalog["duties"].clone(),
            "/api/v1/knowledge" => catalog["knowledge"].clone(),
            "/app-update.json" => json!(crate::packages::releases(catalog["packages"]["items"].as_array().unwrap())),
            _ => catalog,
        };
        return Ok(response(200, value));
    }
    if let Some(rest) = path.strip_prefix("/files/") {
        let Some((id, relative)) = rest.split_once('/') else {
            return Err((404, "文件不存在".into()));
        };
        let mount = state
            .config
            .mounts
            .iter()
            .find(|m| m.enabled && m.id == id)
            .ok_or((404, "目录不存在".into()))?;
        let file = safe_file(&mount.path, relative).map_err(|e| (403, e))?;
        if !mount_file_allowed(mount, &file) || !file.is_file() {
            return Err((404, "文件类型不允许或不存在".into()));
        }
        let size = fs::metadata(&file).map_err(|e| (404, e.to_string()))?.len();
        if size > file_limit(mount) {
            return Err((413, "文件超过此目录允许的大小".into()));
        }
        if mount.kind == "package" {
            crate::packages::metadata(&file).map_err(|e| (404, e))?;
            let file = tokio::fs::File::open(&file).await.map_err(|e| (500,e.to_string()))?;
            return Ok(Response::builder().status(200)
                .header("Content-Type", "application/octet-stream")
                .header("Content-Length", size)
                .header("Content-Disposition", "attachment")
                .header("Access-Control-Allow-Origin", "*")
                .header("Cache-Control", "no-store")
                .body(Body::from_stream(tokio_util::io::ReaderStream::new(file))).unwrap());
        }
        let mime = mime(&file);
        let bytes = tokio::fs::read(&file)
            .await
            .map_err(|e| (500, e.to_string()))?;
        let mut response = bytes_response(200, mime, bytes);
        if mount.kind == "duty" && mime == "application/json; charset=utf-8" {
            response.extensions_mut().insert(CompressDutyFile);
            response.headers_mut().append("vary", axum::http::HeaderValue::from_static("Accept-Encoding"));
        }
        return Ok(response);
    }
    if let Some(rest) = path.strip_prefix("/api/v1/images/") {
        let Some((id, relative)) = rest.split_once('/') else {
            return Err((404, "目录不存在".into()));
        };
        let mount = state
            .config
            .mounts
            .iter()
            .find(|m| m.enabled && m.id == id)
            .ok_or((404, "目录不存在".into()))?;
        let dir = safe_file(&mount.path, relative).map_err(|e| (403, e))?;
        let mut files = vec![];
        for entry in fs::read_dir(dir).map_err(|e| (404, e.to_string()))? {
            let entry = entry.map_err(|e| (500, e.to_string()))?;
            if !entry
                .file_type()
                .map_err(|e| (500, e.to_string()))?
                .is_file()
                || !is_image(&entry.path())
            {
                continue;
            }
            let root = fs::canonicalize(&mount.path).map_err(|e| (500, e.to_string()))?;
            let full = fs::canonicalize(entry.path()).map_err(|e| (500, e.to_string()))?;
            if !full.starts_with(&root) {
                continue;
            }
            files.push(json!({"name":entry.file_name().to_string_lossy(),"type":"file","download_url":file_url(&mount.id,full.strip_prefix(root).unwrap())}));
        }
        return Ok(response(200, json!(files)));
    }
    Err((404, "接口不存在".into()))
}
pub fn safe_file(root: &str, encoded: &str) -> Result<PathBuf, String> {
    let decoded = percent_encoding::percent_decode_str(encoded)
        .decode_utf8()
        .map_err(|_| "路径编码无效")?;
    if decoded.contains('\\') || decoded.contains(':') || decoded.contains('\0') {
        return Err("路径无效".into());
    }
    let p = Path::new(decoded.as_ref());
    if p.components().any(|c| !matches!(c, Component::Normal(_)))
        || p.components()
            .any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
    {
        return Err("禁止访问此路径".into());
    }
    let root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let file = fs::canonicalize(root.join(p)).map_err(|e| e.to_string())?;
    let relative = file.strip_prefix(&root).map_err(|_| "路径超出发布目录")?;
    if relative.components().any(|component| component.as_os_str().to_string_lossy().starts_with('.')) {
        return Err("禁止访问此路径".into());
    }
    Ok(file)
}
fn ext(p: &Path) -> String {
    p.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase()
}
fn is_image(p: &Path) -> bool {
    ["png", "jpg", "jpeg", "gif", "webp"].contains(&ext(p).as_str())
}
fn allowed(p: &Path) -> bool {
    is_image(p) || ["json", "md", "txt"].contains(&ext(p).as_str())
}
fn is_duty_excel(p: &Path) -> bool {
    ["xlsx", "xls"].contains(&ext(p).as_str())
        && !p.file_name().unwrap_or_default().to_string_lossy().starts_with("~$")
}
fn mount_file_allowed(mount: &Mount, path: &Path) -> bool {
    if crate::text_sync::is_text_mount(mount) { crate::text_sync::allowed(path) }
    else if mount.kind == "package" { crate::packages::metadata(path).is_ok() }
    else { allowed(path) || (mount.kind == "duty" && is_duty_excel(path)) }
}
fn file_limit(mount: &Mount) -> u64 {
    if crate::text_sync::is_text_mount(mount) { crate::text_sync::MAX_TEXT }
    else if mount.kind == "package" { crate::packages::MAX_PACKAGE } else { MAX_FILE }
}
fn mime(p: &Path) -> &'static str {
    match ext(p).as_str() {
        "json" => "application/json; charset=utf-8",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xls" => "application/vnd.ms-excel",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "text/plain; charset=utf-8",
    }
}
fn encoded(p: &Path) -> String {
    p.components()
        .map(|c| {
            utf8_percent_encode(&c.as_os_str().to_string_lossy(), NON_ALPHANUMERIC).to_string()
        })
        .collect::<Vec<_>>()
        .join("/")
}
fn file_url(id: &str, relative: &Path) -> String {
    format!("/files/{id}/{}", encoded(relative))
}
fn walk(root: &Path, dir: &Path, files: &mut Vec<PathBuf>, depth: usize, mount: &Mount) -> Result<(), String> {
    if depth > 12 {
        return Err("目录层级超过 12 层".into());
    }
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let e = entry.map_err(|e| e.to_string())?;
        if e.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let typ = e.file_type().map_err(|e| e.to_string())?;
        // Do not follow symlinks or Windows junctions outside the root.
        let full = fs::canonicalize(e.path()).map_err(|e| e.to_string())?;
        if !full.starts_with(root) || typ.is_symlink() {
            continue;
        }
        if typ.is_dir() {
            walk(root, &full, files, depth + 1, mount)?;
        } else if typ.is_file() && (if mount.kind == "package" {crate::packages::allowed(&full)} else {mount_file_allowed(mount, &full)}) {
            files.push(full);
            if files.len() > 10000 {
                return Err("发布目录超过 10000 个文件".into());
            }
        }
    }
    Ok(())
}
pub fn catalog(mounts: &[Mount]) -> Result<Value, String> {
    let texts = crate::text_sync::catalog(mounts)?;
    let mut banks = vec![];
    let mut duties = vec![];
    let mut knowledge = vec![];
    let mut warnings = vec![];
    let mut packages = vec![];
    for m in mounts.iter().filter(|m| m.enabled) {
        if crate::text_sync::is_text_mount(m) { continue; }
        let root = match fs::canonicalize(&m.path) {
            Ok(p) => p,
            Err(e) => {
                warnings.push(format!("{}：{e}", m.name));
                continue;
            }
        };
        let mut files = vec![];
        walk(&root, &root, &mut files, 0, m)?;
        files.sort();
        if m.kind == "package" {
            for full in &files {
                match crate::packages::metadata(full) {
                    Ok(mut item) => {
                        item["downloadUrl"] = json!(file_url(&m.id,full.strip_prefix(&root).unwrap()));
                        packages.push(item);
                    }
                    Err(e) => warnings.push(format!("{}：{e}",full.file_name().unwrap().to_string_lossy())),
                }
            }
            continue;
        }
        for full in files
            .iter()
            .filter(|p| ["json", "md", "txt"].contains(&ext(p).as_str()) || (m.kind == "duty" && is_duty_excel(p)))
        {
            if fs::metadata(full).map_err(|e| e.to_string())?.len() > MAX_FILE {
                warnings.push(format!("文件过大：{}", full.display()));
                continue;
            }
            let bytes = fs::read(full).map_err(|e| e.to_string())?;
            let relative = full.strip_prefix(&root).unwrap();
            let filename = format!("{}/{}", m.id, relative.to_string_lossy().replace('\\', "/"));
            let sha = format!("{:x}", Sha256::digest(&bytes));
            let data: Value = if ext(full) == "json" {
                match serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)) {
                    Ok(v) => v,
                    Err(_) => {
                        warnings.push(format!("JSON 无效：{filename}"));
                        continue;
                    }
                }
            } else {
                Value::Null
            };
            let name = data["name"]
                .as_str()
                .or(data["title"].as_str())
                .unwrap_or_else(|| full.file_stem().unwrap().to_str().unwrap_or("未命名"));
            let modified = fs::metadata(full).ok().and_then(|m|m.modified().ok()).and_then(|t|t.duration_since(std::time::UNIX_EPOCH).ok()).map(|t|t.as_millis() as u64).unwrap_or(0);
            let mut item = json!({"name":name,"filename":filename,"downloadUrl":file_url(&m.id,relative),"sha":sha,"updatedAt":modified});
            match m.kind.as_str() {
                "bank" if data["questions"].is_array() => {
                    item["bankId"] = data["bankId"].as_str().filter(|id| !id.trim().is_empty())
                        .map(|id| json!(id)).unwrap_or_else(|| json!(format!("bank:{}", full.file_name().unwrap().to_string_lossy())));
                    let image_dir = full.parent().unwrap().join("image");
                    if image_dir.is_dir() && image_dir.starts_with(&root) {
                        item["imagePath"] = json!(format!(
                            "/api/v1/images/{}/{}",
                            m.id,
                            encoded(image_dir.strip_prefix(&root).unwrap())
                        ));
                        let mut images = vec![];
                        for image in files
                            .iter()
                            .filter(|p| p.parent() == Some(image_dir.as_path()) && is_image(p))
                        {
                            if fs::metadata(image).map_err(|e| e.to_string())?.len() > MAX_FILE {
                                continue;
                            }
                            let image_modified = fs::metadata(image).ok().and_then(|m|m.modified().ok()).and_then(|t|t.duration_since(std::time::UNIX_EPOCH).ok()).map(|t|t.as_millis() as u64).unwrap_or(0);
                            item["updatedAt"] = json!(item["updatedAt"].as_u64().unwrap_or(0).max(image_modified));
                            images.push(json!({"filename":image.file_name().unwrap().to_string_lossy(),"sha":format!("{:x}",Sha256::digest(fs::read(image).map_err(|e| e.to_string())?))}));
                        }
                        item["images"] = json!(images);
                    }
                    banks.push(item);
                }
                "duty" if is_duty_excel(full) || ["shifts", "roles", "drills", "weekDrills"]
                    .iter().any(|key| data[*key].is_array()) => duties.push(item),
                "knowledge" => {
                    let content = if data.is_null() {
                        String::from_utf8(bytes).map_err(|_| "知识库文本必须是 UTF-8")?
                    } else {
                        data["content"].as_str().unwrap_or("").to_owned()
                    };
                    if !content.is_empty() {
                        knowledge.push(json!({"id":format!("published-{filename}"),"title":name,"category":m.name,"content":content,"createdAt":"1970-01-01T00:00:00Z","updatedAt":format!("{}",fs::metadata(full).ok().and_then(|x|x.modified().ok()).and_then(|x|x.duration_since(std::time::UNIX_EPOCH).ok()).map(|x|x.as_secs()).unwrap_or(0)),"sourceHash":sha}));
                    }
                }
                _ => {}
            }
        }
    }
    Ok(
        json!({"banks":{"systemBanks":[],"userBanks":banks},"duties":{"systemDuties":[],"userDuties":duties},"knowledge":{"items":knowledge},"packages":{"items":packages},"texts":texts,"warnings":warnings}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn shared_duty_updates_two_clients_without_writing_reference() {
        let dir = std::env::temp_dir().join(format!("shared-duty-{}", uuid::Uuid::new_v4()));
        let published = dir.join("published");
        fs::create_dir_all(&published).unwrap();
        let file = published.join("排班表.xlsx");
        let reference = b"reference workbook";
        fs::write(&file, reference).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut config = Config::default();
        config.port = listener.local_addr().unwrap().port();
        drop(listener);
        config.mounts = vec![Mount {
            id: "duty".into(), name: "排班表".into(), path: published.to_string_lossy().into(),
            kind: "duty".into(), enabled: true,
        }];
        let data = dir.join("state");
        let legacy_key = format!("{:x}", Sha256::digest("duty/排班表.xlsx".as_bytes()));
        let legacy = data.join("duty-shared").join(format!("{legacy_key}.json"));
        write_json(&legacy, &json!({"revision":0,"entries":{},"recent":["already-applied"]})).unwrap();
        let sidecar = published.join(".排班表.xlsx.annotations.json");
        let service = start(config.clone(), data.clone()).await.unwrap();
        let host = format!("http://127.0.0.1:{}", config.port);
        let resource = format!("duty/{}", encoded(Path::new("排班表.xlsx")));
        let sheet = format!("{host}/api/v1/duty-shared/sheet/{resource}");
        let watch = format!("{host}/api/v1/duty-shared/watch/0/{resource}");
        let a = reqwest::Client::new();
        let b = reqwest::Client::new();
        let token = &config.access_token;
        assert_eq!(a.get(&sheet).send().await.unwrap().status(), 401);
        let get = || async {
            let bytes = a.get(&sheet).bearer_auth(token).send().await.unwrap().bytes().await.unwrap();
            serde_json::from_slice::<Value>(&bytes).unwrap()
        };
        assert_eq!(get().await, json!({"revision":0,"entries":{}}));
        assert_eq!(read_json::<Value>(&sidecar).unwrap()["recent"][0], "already-applied");
        let private_url = format!("{host}{}", file_url("duty", Path::new(".排班表.xlsx.annotations.json")));
        assert!(!a.get(private_url).bearer_auth(token).send().await.unwrap().status().is_success());
        let wait = tokio::spawn({
            let token = token.clone();
            async move { b.get(watch).bearer_auth(token).send().await.unwrap() }
        });
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while service.shared.duty_changes.receiver_count() == 0 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        }).await.unwrap();
        let first = json!({"id":"first","changes":{"drill/2026-11-28/C":{
            "expected":null,"value":[{"date":"2026-11-28","group":"C","name":"夜班演练"},
                {"date":"2026-11-28","group":"C","name":"第二项演练"}]
        }}});
        // 匿名提交现在只入队，直接写入需要管理员账号。
        let login: Value = serde_json::from_slice(&a.post(format!("{host}/api/v1/accounts/login"))
            .bearer_auth(token).header("content-type", "application/json")
            .body(json!({"username":"admin","password":"admin"}).to_string())
            .send().await.unwrap().bytes().await.unwrap()).unwrap();
        let admin_token = login["token"].as_str().unwrap().to_owned();
        let put = |input: Value| {
            a.put(&sheet).bearer_auth(token).header("content-type", "application/json")
                .header("X-Account-Token", &admin_token)
                .body(input.to_string()).send()
        };
        assert_eq!(put(first.clone()).await.unwrap().status(), 200);
        let remote = tokio::time::timeout(std::time::Duration::from_secs(3), wait).await.unwrap().unwrap();
        let snapshot: Value = serde_json::from_slice(&remote.bytes().await.unwrap()).unwrap();
        assert_eq!(snapshot["entries"]["drill/2026-11-28/C"]["value"][0]["name"], "夜班演练");
        assert_eq!(snapshot["entries"]["drill/2026-11-28/C"]["value"][1]["name"], "第二项演练");
        assert_eq!(put(first).await.unwrap().status(), 200);
        assert_eq!(get().await["revision"], 1);
        let stale = json!({"id":"stale","changes":{"drill/2026-11-28/C":{"expected":null,"value":null}}});
        assert_eq!(put(stale).await.unwrap().status(), 409);
        let disjoint = json!({"id":"other_day","changes":{"role/2026-11-29/C/night":{
            "expected":null,"value":{"date":"2026-11-29","group":"C","shiftType":"night","posts":[{"person":"赵锐","name":"四层"}]}
        }}});
        assert_eq!(put(disjoint).await.unwrap().status(), 200);
        let invalid = json!({"id":"invalid","changes":{"drill/2026-11-28/C":{
            "expected":"first","value":[{"date":"2026-12-01","group":"C","name":"错误的日期"}]
        }}});
        assert_eq!(put(invalid).await.unwrap().status(), 400);
        let deletion = json!({"id":"remove","changes":{"drill/2026-11-28/C":{"expected":"first","value":null}}});
        assert_eq!(put(deletion).await.unwrap().status(), 200);
        let latest = get().await;
        assert_eq!(latest["revision"], 3);
        assert_eq!(read_json::<Value>(&sidecar).unwrap()["revision"], 3);
        assert_eq!(read_json::<Value>(&legacy).unwrap()["revision"], 0);
        assert!(latest["entries"]["drill/2026-11-28/C"]["value"].is_null());
        assert_eq!(fs::read(&file).unwrap(), reference);
        service.stop().await.unwrap();
        let restarted = start(config.clone(), data).await.unwrap();
        assert_eq!(get().await, latest);
        restarted.stop().await.unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn text_sync_authenticated_roundtrip_and_concurrent_conflict() {
        async fn value(response: reqwest::Response) -> Value { serde_json::from_slice(&response.bytes().await.unwrap()).unwrap() }
        let dir = std::env::temp_dir().join(format!("text-http-{}",uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let sample = std::env::var_os("TEXT_SYNC_SAMPLE_FILE").map(PathBuf::from);
        let bytes = sample.as_ref().map(|p|fs::read(p).unwrap()).unwrap_or_else(|| "第一章\r\n中文正文\r\n".as_bytes().to_vec());
        let name = sample.as_ref().and_then(|p|p.file_name()).unwrap_or_else(||std::ffi::OsStr::new("正文.txt")).to_string_lossy().into_owned();
        fs::write(dir.join(&name),&bytes).unwrap();
        let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = socket.local_addr().unwrap().port(); drop(socket);
        let mut config = Config::default(); config.port=port;
        config.mounts=vec![Mount{id:"novel".into(),name:"小说目录".into(),path:dir.to_string_lossy().into(),kind:"小说".into(),enabled:true}];
        config.validate().unwrap(); let token=config.access_token.clone();
        let running=start(config,dir.join("state")).await.unwrap();
        let client=reqwest::Client::new(); let base=format!("http://127.0.0.1:{port}");
        let index=value(client.get(format!("{base}/api/v1/text")).bearer_auth(&token).send().await.unwrap()).await;
        assert_eq!(index["folders"][0]["kind"],"小说");
        assert_eq!(index["items"][0]["sha"],format!("{:x}",Sha256::digest(&bytes)));
        let download=index["items"][0]["downloadUrl"].as_str().unwrap();
        let raw=client.get(format!("{base}{download}")).bearer_auth(&token).send().await.unwrap().bytes().await.unwrap();
        assert_eq!(raw.as_ref(),bytes.as_slice(),"原始文本下载字节必须相同");
        let sync=index["items"][0]["syncUrl"].as_str().unwrap();
        let current=value(client.get(format!("{base}{sync}")).bearer_auth(&token).send().await.unwrap()).await;
        assert_eq!(current["content"].as_str().unwrap().as_bytes(),bytes);
        let unauthorized=client.put(format!("{base}{sync}")).header("Content-Type","application/json").body(serde_json::to_vec(&json!({"baseSha":current["sha"],"content":"unauthorized"})).unwrap()).send().await.unwrap();
        assert_eq!(unauthorized.status().as_u16(),401);
        let first=client.put(format!("{base}{sync}")).bearer_auth(&token).header("Content-Type","application/json").body(serde_json::to_vec(&json!({"baseSha":current["sha"],"content":"并发更新 A"})).unwrap()).send();
        let second=client.put(format!("{base}{sync}")).bearer_auth(&token).header("Content-Type","application/json").body(serde_json::to_vec(&json!({"baseSha":current["sha"],"content":"并发更新 B"})).unwrap()).send();
        let (a,b)=tokio::join!(first,second); let mut codes=[a.unwrap().status().as_u16(),b.unwrap().status().as_u16()]; codes.sort();
        assert_eq!(codes,[200,409]);
        let saved=fs::read_to_string(dir.join(&name)).unwrap(); assert!(["并发更新 A","并发更新 B"].contains(&saved.as_str()));
        running.stop().await.unwrap(); fs::remove_dir_all(&dir).unwrap();
    }
    #[tokio::test]
    async fn package_updates_and_large_authenticated_downloads() {
        let dir = std::env::temp_dir().join(format!("package-api-{}",uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let name = "Answer_Test_v0.4.4_build2026102101_arm64.apk";
        let file = fs::File::create(dir.join(name)).unwrap();
        let size = MAX_FILE + 17;
        file.set_len(size).unwrap(); drop(file);
        fs::write(dir.join("Answer_Test_v0.5.0_build9_x64.exe"),b"installer").unwrap();
        fs::write(dir.join("Answer_Test_v0.4.4_arm64.apk"),b"no build").unwrap();
        fs::write(dir.join("private.json"),b"{}").unwrap();
        let mount = Mount{id:"packages".into(),name:"软件包".into(),path:dir.to_string_lossy().into(),kind:"package".into(),enabled:true};
        let disabled = Mount{id:"disabled".into(),enabled:false,..mount.clone()};
        let ordinary = Mount{id:"ordinary".into(),kind:"bank".into(),..mount.clone()};
        let mut config = Config::default();
        // Use an ephemeral listener port selected in the same controlled test.
        let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        config.port = socket.local_addr().unwrap().port(); drop(socket);
        config.mounts=vec![mount,disabled,ordinary]; config.validate().unwrap();
        let token=config.access_token.clone();
        let running=start(config,dir.join("data")).await.unwrap();
        let base=format!("http://127.0.0.1:{}",running.shared.config.port);
        let client=reqwest::Client::new();
        assert_eq!(client.get(format!("{base}/app-update.json")).send().await.unwrap().status(),401);
        let res=client.get(format!("{base}/app-update.json")).bearer_auth(&token).send().await.unwrap();
        let list: Value=serde_json::from_slice(&res.bytes().await.unwrap()).unwrap();
        assert_eq!(list.as_array().unwrap().len(),2);
        let asset=list.as_array().unwrap().iter().find(|v|v["version"]=="0.4.4").unwrap()["assets"][0].clone();
        let url=format!("{base}{}",asset["browser_download_url"].as_str().unwrap());
        assert_eq!(client.get(&url).send().await.unwrap().status(),401);
        let mut response=client.get(&url).bearer_auth(&token).send().await.unwrap();
        assert_eq!(response.status(),200); assert_eq!(response.content_length(),Some(size));
        let mut total=0;
        while let Some(chunk)=response.chunk().await.unwrap(){assert!(chunk.iter().all(|b|*b==0));total+=chunk.len() as u64;}
        assert_eq!(total,size);
        for path in [format!("/files/disabled/{name}"),format!("/files/ordinary/{name}"),"/files/packages/private.json".into(),"/files/packages/Answer_Test_v0.4.4_arm64.apk".into()] {
            assert_eq!(client.get(format!("{base}{path}")).bearer_auth(&token).send().await.unwrap().status(),404);
        }
        let catalog=catalog(&running.shared.config.mounts).unwrap();
        assert_eq!(catalog["packages"]["items"].as_array().unwrap().len(),2);
        assert!(catalog["warnings"].as_array().unwrap().iter().any(|v|v.as_str().unwrap().contains("构建号")));
        running.stop().await.unwrap();
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn rejects_traversal() {
        let dir = std::env::temp_dir().join(format!("bank-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("ok.json"), "{}").unwrap();
        for p in [
            "../secret",
            "%2e%2e/secret",
            "C:/secret",
            "..%5csecret",
            "/absolute",
            ".hidden",
        ] {
            assert!(safe_file(dir.to_str().unwrap(), p).is_err(), "{p}");
        }
        assert!(safe_file(dir.to_str().unwrap(), "ok.json").is_ok());
        fs::remove_file(dir.join("ok.json")).unwrap();
        fs::remove_dir(dir).unwrap();
    }
    #[test]
    fn traffic_aggregates() {
        let mut m = Metrics::default();
        for _ in 0..2 {
            m.record(Record {
                time: now(),
                method: "GET".into(),
                path: "/".into(),
                status: 200,
                upload: 20,
                download: 5,
                peer: "local".into(),
                ..Record::default()
            });
        }
        assert_eq!(m.upload, 40);
        assert_eq!(m.download, 10);
        assert_eq!(m.days.len(), 1);
        assert_eq!(m.days[0].requests, 2);
    }

    #[tokio::test]
    async fn traffic_tracks_external_body_bytes_and_active_fetch_lifetime() {
        use tokio::io::AsyncWriteExt;
        let dir = std::env::temp_dir().join(format!("traffic-active-{}", uuid::Uuid::new_v4()));
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let config = Config { port, ..Config::default() };
        let token = config.access_token.clone();
        let running = start(config, dir.clone()).await.unwrap();
        let state = &running.shared;
        let (status, _) = desk_request(state, "GET", "/api/v1/duty-approvals", b"", None).await.unwrap();
        assert!(matches!(status, 401 | 403));
        assert_eq!(state.metrics.lock().unwrap().requests, 0);
        let (status, _) = request(port, "OPTIONS", "/api/v1/health", &token, Value::Null).await;
        assert_eq!(status, 204);
        assert_eq!(state.metrics.lock().unwrap().requests, 0);
        let (status, value) = request(port, "GET", "/api/v1/health", &token, Value::Null).await;
        assert_eq!(status, 200);
        assert_eq!(state.metrics.lock().unwrap().upload, value.to_string().len() as u64);

        let (mut source, incoming) = tokio::io::duplex(32);
        let mut body = LoggedBody {
            body: Body::from_stream(tokio_util::io::ReaderStream::new(incoming)),
            state: state.clone(),
            record: Some(Record { method: "GET".into(), ..Record::default() }),
            active: Some(FetchGuard::new(state, "[::ffff:127.0.0.1]:4321".parse().unwrap(), "测试文件".into())),
        };
        assert_eq!(state.active_fetches()[0].ip.to_string(), "127.0.0.1");
        source.write_all(b"123").await.unwrap();
        let frame = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx)).await.unwrap().unwrap();
        assert_eq!(frame.data_ref().unwrap().len(), 3);
        assert_eq!(state.active_fetches().len(), 1);
        drop(body); // 模拟客户端中断，还有未发送的文件内容。
        assert!(state.active_fetches().is_empty());
        assert_eq!(state.metrics.lock().unwrap().records.last().unwrap().upload, 3);
        running.stop().await.unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn frp_listener_uses_reported_peer_and_preserves_direct_http() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = std::env::temp_dir().join(format!("frp-real-ip-{}", uuid::Uuid::new_v4()));
        let direct = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = direct.local_addr().unwrap().port();
        let frp_port = proxy.local_addr().unwrap().port();
        drop((direct, proxy));
        let config = Config { port, frp_proxy_port: Some(frp_port), ..Config::default() };
        let token = config.access_token.clone();
        let running = start(config, dir.clone()).await.unwrap();
        let request = format!("GET /api/v1/health HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nX-Forwarded-For: 192.0.2.222\r\nConnection: close\r\n\r\n");

        let mut direct = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        direct.write_all(request.as_bytes()).await.unwrap();
        let mut reply = Vec::new();
        direct.read_to_end(&mut reply).await.unwrap();
        assert!(reply.starts_with(b"HTTP/1.1 200"));

        for (family, source, destination, expected) in [
            (0x11, vec![192, 0, 2, 8], vec![192, 0, 2, 10], "192.0.2.8:12345"),
            (0x21, "2001:db8::8".parse::<std::net::Ipv6Addr>().unwrap().octets().to_vec(),
                "2001:db8::10".parse::<std::net::Ipv6Addr>().unwrap().octets().to_vec(), "[2001:db8::8]:12345"),
        ] {
            let mut tunneled = tokio::net::TcpStream::connect(("127.0.0.1", frp_port)).await.unwrap();
            let mut prefix = b"\r\n\r\n\0\r\nQUIT\n".to_vec();
            prefix.extend([0x21, family, 0, (source.len() + destination.len() + 4) as u8]);
            prefix.extend(source);
            prefix.extend(destination);
            prefix.extend([0x30, 0x39, 0x46, 0xA1]);
            tunneled.write_all(&prefix[..8]).await.unwrap();
            tunneled.write_all(&prefix[8..]).await.unwrap();
            tunneled.write_all(request.as_bytes()).await.unwrap();
            reply.clear();
            tunneled.read_to_end(&mut reply).await.unwrap();
            assert!(reply.starts_with(b"HTTP/1.1 200"));
            assert_eq!(running.shared.metrics.lock().unwrap().records.last().unwrap().peer, expected);
        }
        let mut missing = tokio::net::TcpStream::connect(("127.0.0.1", frp_port)).await.unwrap();
        missing.write_all(request.as_bytes()).await.unwrap();
        reply.clear();
        let _ = missing.read_to_end(&mut reply).await;
        assert!(reply.is_empty());
        {
            let metrics = running.shared.metrics.lock().unwrap();
            assert_eq!(metrics.records.len(), 3);
            assert!(metrics.records[0].peer.starts_with("127.0.0.1:"));
        }
        running.stop().await.unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    async fn request(
        port: u16,
        method: &str,
        path: &str,
        token: &str,
        value: Value,
    ) -> (u16, Value) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let body = if value.is_null() {
            String::new()
        } else {
            value.to_string()
        };
        let req=format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut response = vec![];
        stream.read_to_end(&mut response).await.unwrap();
        let text = String::from_utf8(response).unwrap();
        let (headers, body) = text.split_once("\r\n\r\n").unwrap();
        let code = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
        (code, serde_json::from_str(body).unwrap_or(json!(body)))
    }
    #[tokio::test]
    async fn request_details_include_file_json_errors_and_survive_restart() {
        let dir = std::env::temp_dir().join(format!("request-detail-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("排班表.xlsx"), b"PK\x03\x04file-bytes").unwrap();
        let port = (0..30).find_map(|_| {
            let tcp = std::net::TcpListener::bind("127.0.0.1:0").ok()?;
            let port = tcp.local_addr().ok()?.port();
            let _udp = std::net::UdpSocket::bind(("127.0.0.1", port)).ok()?;
            Some(port)
        }).unwrap();
        let mut config = Config::default(); config.port = port;
        config.mounts.push(Mount { id: "excel".into(), name: "发布排班".into(), kind: "duty".into(), path: dir.to_string_lossy().into_owned(), enabled: true });
        let running = start(config.clone(), dir.join("state")).await.unwrap();
        let base = format!("http://127.0.0.1:{port}");
        let client = reqwest::Client::new();
        let path = file_url("excel", Path::new("排班表.xlsx"));
        let res = client.get(format!("{base}{path}?token=hidden-query&offset=0"))
            .bearer_auth(&config.access_token).header("user-agent", "detail-test").send().await.unwrap();
        assert_eq!(res.status(),200); let _ = res.bytes().await.unwrap();
        let payload = json!({"baseRevision":0,"data":{"items":[],"note":"用户上传内容","accessToken":"private-body-key"}});
        let res = client.put(format!("{base}/api/v1/sync/test/knowledge")).bearer_auth(&config.access_token)
            .header("content-type", "application/json").body(payload.to_string()).send().await.unwrap();
        assert_eq!(res.status(),200); let _ = res.bytes().await.unwrap();
        assert_eq!(client.get(format!("{base}/api/v1/health")).send().await.unwrap().status(),401);
        assert_eq!(client.request(reqwest::Method::OPTIONS, format!("{base}/api/v1/health")).send().await.unwrap().status(),204);
        let records = running.shared.metrics.lock().unwrap().records.clone();
        assert_eq!(records.len(),3);
        assert!(records.iter().all(|r| r.method != "OPTIONS"));
        assert!(records.iter().all(|r| !r.id.is_empty() && r.has_detail));
        let file = records[0].detail.as_ref().unwrap();
        assert!(file.resource.contains("排班表.xlsx") && file.local_path.as_ref().unwrap().ends_with("排班表.xlsx"));
        assert_eq!(file.direction,"upload"); assert_eq!(file.response_body.kind,"binary");
        assert!(file.query.contains("[已隐藏]") && !file.query.contains("hidden-query"));
        assert_eq!(file.request_headers["authorization"],"[已隐藏]");
        assert_eq!(file.request_headers["user-agent"],"detail-test");
        let write = records[1].detail.as_ref().unwrap();
        assert_eq!(write.direction,"download");
        assert!(write.request_body.text.contains("用户上传内容"));
        assert!(!write.request_body.text.contains("private-body-key"));
        assert!(records[2].detail.as_ref().unwrap().response_body.text.contains("访问密钥无效"));
        running.stop().await.unwrap();
        let persisted: Metrics = read_json(&dir.join("state/traffic.json")).unwrap();
        assert_eq!(persisted.records[0].id,records[0].id);
        assert_eq!(persisted.records[0].detail.as_ref().unwrap().resource,file.resource);
        let text = fs::read_to_string(dir.join("state/traffic.json")).unwrap();
        for secret in [&config.access_token, "private-body-key", "hidden-query"] { assert!(!text.contains(secret)); }
        fs::remove_dir_all(dir).unwrap();
    }
    #[tokio::test]
    async fn duty_json_download_negotiates_gzip_without_changing_workbook_bytes() {
        use std::io::Read;
        let dir = std::env::temp_dir().join(format!("duty-gzip-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let shifts = vec![json!({"date":"2026-11-30","shiftType":"night","tasks":["巡检"]}); 512];
        let raw = serde_json::to_vec(&json!({"name":"排班表","shifts":shifts})).unwrap();
        fs::write(dir.join("rota.json"), &raw).unwrap();
        let mut config = Config::default();
        config.port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        config.mounts.push(Mount { id:"duty".into(), name:"排班表".into(), kind:"duty".into(),
            path:dir.to_string_lossy().into(), enabled:true });
        let service = start(config.clone(), dir.join("state")).await.unwrap();
        let url = format!("http://127.0.0.1:{}/files/duty/rota.json", config.port);
        let client = reqwest::Client::new();
        let response = client.get(&url).bearer_auth(&config.access_token)
            .header("Accept-Encoding", "gzip").send().await.unwrap();
        assert_eq!(response.headers()["content-encoding"], "gzip");
        assert_eq!(response.headers()["vary"], "Accept-Encoding");
        let compressed = response.bytes().await.unwrap();
        assert!(compressed.len() < raw.len());
        let mut decoded = Vec::new();
        flate2::read::GzDecoder::new(compressed.as_ref()).read_to_end(&mut decoded).unwrap();
        assert_eq!(decoded, raw);
        let response = client.get(&url).bearer_auth(&config.access_token)
            .header("Accept-Encoding", "gzip;q=0").send().await.unwrap();
        assert!(!response.headers().contains_key("content-encoding"));
        assert_eq!(response.bytes().await.unwrap().as_ref(), raw.as_slice());
        service.stop().await.unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn duty_excel_catalog_and_binary_download() {
        let dir = std::env::temp_dir().join(format!("duty-excel-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let bytes = b"PK\x03\x04\xff\x00excel-binary";
        fs::write(dir.join("排班表.xlsx"), bytes).unwrap();
        fs::write(dir.join("旧排班表.xls"), bytes).unwrap();
        fs::write(dir.join("~$排班表.xlsx"), bytes).unwrap();
        fs::write(dir.join(".hidden.xlsx"), bytes).unwrap();
        let mount = Mount { id: "duty".into(), name: "排班表".into(),
            path: dir.to_string_lossy().into_owned(), kind: "duty".into(), enabled: true };
        let index = catalog(&[mount.clone()]).unwrap();
        let items = index["duties"]["userDuties"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|item| item["sha"] == format!("{:x}", Sha256::digest(bytes))));
        let mut disabled = mount.clone(); disabled.enabled = false;
        assert!(catalog(&[disabled]).unwrap()["duties"]["userDuties"].as_array().unwrap().is_empty());
        let ordinary = Mount { id: "bank".into(), kind: "bank".into(), ..mount.clone() };
        assert!(!mount_file_allowed(&ordinary, &dir.join("排班表.xlsx")));
        assert!(!mount_file_allowed(&mount, &dir.join("~$排班表.xlsx")));
        let port = (0..30).find_map(|_| {
            let tcp = std::net::TcpListener::bind("127.0.0.1:0").ok()?;
            let port = tcp.local_addr().ok()?.port();
            let _udp = std::net::UdpSocket::bind(("127.0.0.1", port)).ok()?;
            Some(port)
        }).unwrap();
        let mut config = Config::default();
        config.port = port; config.mounts = vec![mount, ordinary];
        let running = start(config.clone(), dir.join("state")).await.unwrap();
        let client = reqwest::Client::new();
        for item in items {
            let path = format!("/api/v1/desk-duty-source/duty/{}", encoded(Path::new(item["filename"].as_str().unwrap().split_once('/').unwrap().1)));
            let (status, raw) = desk_request(&running.shared, "GET", &path, b"", None).await.unwrap();
            assert_eq!(status, 200);
            assert_eq!(serde_json::from_str::<Value>(&raw).unwrap()["data"], base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes));
            let url = format!("http://127.0.0.1:{port}{}", item["downloadUrl"].as_str().unwrap());
            assert_eq!(client.get(&url).send().await.unwrap().status(), 401);
            let response = client.get(&url).bearer_auth(&config.access_token).send().await.unwrap();
            assert_eq!(response.status(), 200);
            assert!(response.headers()["content-type"].to_str().unwrap().contains("spreadsheet")
                || response.headers()["content-type"] == "application/vnd.ms-excel");
            assert_eq!(response.bytes().await.unwrap().as_ref(), bytes);
        }
        for path in ["/files/bank/%E6%8E%92%E7%8F%AD%E8%A1%A8.xlsx", "/api/v1/sync/test/duty"] {
            let status = client.get(format!("http://127.0.0.1:{port}{path}"))
                .bearer_auth(&config.access_token).send().await.unwrap().status();
            assert_eq!(status.as_u16(), if path.starts_with("/files/") {404} else {410});
        }
        assert!(!dir.join("state/sync/test/duty.json").exists());
        running.stop().await.unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }
    #[tokio::test]
    async fn service_lifecycle_auth_catalog_and_sync_conflict() {
        let dir = std::env::temp_dir().join(format!("bank-service-test-{}", uuid::Uuid::new_v4()));
        let bank = dir.join("bank");
        let knowledge = dir.join("knowledge");
        let duty = dir.join("duty");
        for p in [&bank, &knowledge, &duty] {
            fs::create_dir_all(p).unwrap();
        }
        fs::write(bank.join("中文题库.json"),r#"{"name":"测试题库","questions":[{"type":"single-choice","content":"测试","correctAnswer":"A"}]}"#).unwrap();
        fs::write(knowledge.join("知识.md"), "测试知识内容").unwrap();
        fs::write(duty.join("duty.json"), r#"{"name":"值班表","shifts":[]}"#).unwrap();
        let port = (0..30).find_map(|_| {
            let tcp = std::net::TcpListener::bind("127.0.0.1:0").ok()?;
            let port = tcp.local_addr().ok()?.port();
            let _udp = std::net::UdpSocket::bind(("127.0.0.1",port)).ok()?;
            Some(port)
        }).expect("没有可用于测试的本地 TCP/UDP 端口");
        let mut config = Config::default();
        config.port = port;
        for (id, path, kind) in [
            ("bank", &bank, "bank"),
            ("knowledge", &knowledge, "knowledge"),
            ("duty", &duty, "duty"),
        ] {
            config.mounts.push(Mount {
                id: id.into(),
                name: id.into(),
                path: path.to_string_lossy().into_owned(),
                kind: kind.into(),
                enabled: true,
            });
        }
        let running = start(config.clone(), dir.join("state")).await.unwrap();
        let token = &config.access_token;
        assert_eq!(
            request(port, "GET", "/api/v1/health", "wrong", Value::Null)
                .await
                .0,
            401
        );
        assert_eq!(
            request(port, "GET", "/api/v1/health", token, Value::Null)
                .await
                .1["service"],
            "question-bank-service"
        );
        let (_, index) = request(port, "GET", "/bank-index.json", token, Value::Null).await;
        assert_eq!(index["userBanks"].as_array().unwrap().len(), 1);
        assert!(index["userBanks"][0]["updatedAt"].as_u64().unwrap() > 0);
        assert!(index["userBanks"][0]["bankId"].as_str().unwrap().starts_with("bank:"));
        let url = index["userBanks"][0]["downloadUrl"].as_str().unwrap();
        assert_eq!(
            request(port, "GET", url, token, Value::Null).await.1["name"],
            "测试题库"
        );
        assert_eq!(
            request(port, "GET", "/api/v1/knowledge", token, Value::Null)
                .await
                .1["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            request(port, "GET", "/duty-index.json", token, Value::Null)
                .await
                .1["userDuties"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            request(port, "GET", "/files/bank/%2e%2e/secret", token, Value::Null)
                .await
                .0,
            403
        );
        let path = "/api/v1/sync/device-a/knowledge";
        let payload = json!({"baseRevision":0,"data":{"items":[],"categories":[]}});
        let (left, right) = tokio::join!(
            request(port, "PUT", path, token, payload.clone()),
            request(port, "PUT", path, token, payload)
        );
        assert!([left.0, right.0] == [200, 409] || [left.0, right.0] == [409, 200]);
        assert_eq!(
            request(port, "GET", path, token, Value::Null).await.1["revision"],
            1
        );
        assert_eq!(
            request(
                port,
                "GET",
                "/api/v1/sync/device-b/knowledge",
                token,
                Value::Null
            )
            .await
            .1["revision"],
            0
        );
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        socket
            .send_to(
                json!({"token":token,"path":"/api/v1/health"})
                    .to_string()
                    .as_bytes(),
                ("127.0.0.1", port),
            )
            .await
            .unwrap();
        let mut packet = [0u8; 2048];
        let (len, _) = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            socket.recv_from(&mut packet),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&packet[..len]).unwrap()["service"],
            "question-bank-service"
        );
        socket
            .send_to(
                json!({"token":token,"path":url,"offset":0})
                    .to_string()
                    .as_bytes(),
                ("127.0.0.1", port),
            )
            .await
            .unwrap();
        let (len, _) = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            socket.recv_from(&mut packet),
        )
        .await
        .unwrap()
        .unwrap();
        let chunk: Value = serde_json::from_slice(&packet[..len]).unwrap();
        use base64::Engine;
        let restored = base64::engine::general_purpose::STANDARD
            .decode(chunk["data"].as_str().unwrap())
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&restored).unwrap()["name"],
            "测试题库"
        );
        for kind in ["knowledge", "summaries", "chat"] {
            let path = format!("/api/v1/sync/roundtrip/{kind}");
            let payload = json!({"baseRevision":0,"data":{"channel":kind}});
            assert_eq!(request(port,"PUT",&path,token,payload.clone()).await.0,200);
            assert_eq!(request(port,"PUT",&path,token,payload).await.0,409);
            assert_eq!(request(port,"GET",&path,token,Value::Null).await.1["data"]["channel"],kind);
        }
        for path in ["/api/v1/bank-sync/hash-test/manifest", "/api/v1/bank-sync/hash-test/banks/local-bank", "/api/v1/sync/roundtrip/duty", "/api/v1/sync/roundtrip/banks"] {
            for method in ["GET", "PUT"] {
                assert_eq!(request(port,method,path,token,json!({"baseRevision":0,"data":{}})).await.0,410);
            }
        }
        assert!(!dir.join("state/sync/hash-test").exists());
        assert!(!dir.join("state/sync/roundtrip/duty.json").exists());
        assert!(!dir.join("state/sync/roundtrip/banks.json").exists());
        let api_path = "/api/v1/sync/roundtrip/config";
        let api_data = json!({"schema":1,"entries":[{"id":"profile","version":"first","ancestors":[],"value":{
            "name":"接口配置","apiKey":"api-roundtrip-key","apiPassword":"api-roundtrip-password",
            "apiModel":"test-model","apiEndpoint":"https://example.test","apiProvider":""}}]});
        assert_eq!(request(port,"GET",api_path,"invalid-key",Value::Null).await.0,401);
        assert_eq!(request(port,"PUT",api_path,token,json!({"baseRevision":0,"data":api_data})).await.0,200);
        assert_eq!(request(port,"GET",api_path,token,Value::Null).await.1["data"],api_data);
        // A local service-desk edit uses the same file and lock as the HTTP client.
        let mut desk_data = api_data.clone();
        desk_data["entries"][0]["value"]["apiKey"] = json!("desk-roundtrip-key");
        desk_data["entries"][0]["value"]["concurrency"] = json!(4);
        desk_data["entries"][0]["version"] = json!("second");
        desk_data["entries"][0]["ancestors"] = json!(["first"]);
        {
            let _guard = running.shared.sync_lock.lock().await;
            assert_eq!(crate::api_config::save(&running.shared.data_dir,"roundtrip",1,desk_data.clone()).unwrap().0,200);
        }
        let conflict = request(port,"PUT",api_path,token,json!({"baseRevision":1,"data":api_data})).await;
        assert_eq!(conflict.0,409); assert_eq!(conflict.1["data"],desk_data);
        assert_eq!(request(port,"PUT",api_path,token,json!({"baseRevision":2,"data":{"schema":1,"entries":[{}]}})).await.0,400);
        assert_eq!(request(port,"GET",api_path,token,Value::Null).await.1["data"],desk_data);
        running.stop().await.unwrap();
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_err());
        let history: Metrics = read_json(&dir.join("state/traffic.json")).unwrap();
        let history_text = serde_json::to_string(&history).unwrap();
        for secret in ["api-roundtrip-key", "desk-roundtrip-key", "api-roundtrip-password"] {
            assert!(!history_text.contains(secret), "API secrets must not enter request history");
        }
        assert!(history.requests >= 13);
        assert!(history.upload > 0);
        assert!(history.download > 0);
        let restarted = start(config.clone(), dir.join("state")).await.unwrap();
        assert_eq!(
            restarted.shared.metrics.lock().unwrap().requests,
            history.requests
        );
        assert_eq!(request(port,"GET",api_path,token,Value::Null).await.1["data"],desk_data);
        for kind in ["knowledge", "summaries", "chat"] {
            let path=format!("/api/v1/sync/roundtrip/{kind}");
            let result=request(port,"GET",&path,token,Value::Null).await;
            assert_eq!(result.0,200);assert_eq!(result.1["revision"],1);assert_eq!(result.1["data"]["channel"],kind);
        }
        restarted.stop().await.unwrap();
        assert!(
            dir.starts_with(std::env::temp_dir())
                && dir
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("bank-service-test-")
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn accounts_seed_login_and_member_changes_require_approval() {
        let dir = std::env::temp_dir().join(format!("accounts-test-{}", uuid::Uuid::new_v4()));
        let published = dir.join("published");
        fs::create_dir_all(&published).unwrap();
        fs::write(published.join("排班表.xlsx"), b"reference workbook").unwrap();
        let port = (0..30).find_map(|_| {
            let tcp = std::net::TcpListener::bind("127.0.0.1:0").ok()?;
            let port = tcp.local_addr().ok()?.port();
            let _udp = std::net::UdpSocket::bind(("127.0.0.1", port)).ok()?;
            Some(port)
        }).expect("no test port available for both TCP and UDP");
        let mut config = Config::default();
        config.port = port;
        config.mounts = vec![Mount {
            id: "duty".into(), name: "排班表".into(), path: published.to_string_lossy().into(),
            kind: "duty".into(), enabled: true,
        }];
        let service = start(config.clone(), dir.join("state")).await.unwrap();
        let base = format!("http://127.0.0.1:{port}");
        let client = reqwest::Client::new();
        let resource = format!("duty/{}", encoded(Path::new("排班表.xlsx")));
        let sheet = format!("{base}/api/v1/duty-shared/sheet/{resource}");

        let post = |path: String, body: Value| {
            client.post(format!("{base}{path}")).bearer_auth(&config.access_token)
                .header("Content-Type", "application/json").body(body.to_string()).send()
        };
        let read = |response: reqwest::Response| async move {
            let status = response.status().as_u16();
            let bytes = response.bytes().await.unwrap();
            (status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
        };
        // 内置 admin/admin 可直接登录，错误密码被拒绝。
        assert_eq!(post("/api/v1/accounts/login".into(), json!({"username":"admin","password":"wrong"}))
            .await.unwrap().status(), 401);
        let (status, admin) = read(post("/api/v1/accounts/login".into(),
            json!({"username":"admin","password":"admin"})).await.unwrap()).await;
        assert_eq!(status, 200);
        let admin_token = admin["token"].as_str().unwrap().to_owned();
        assert_eq!(admin["user"]["role"], "admin");
        assert!(admin["user"].get("passwordHash").is_none());

        // 自助注册的账号默认未开通，登录被拒；管理员开通后可登录。
        let (status, registered) = read(post("/api/v1/accounts/register".into(),
            json!({"username":"zhangsan","password":"secret123"})).await.unwrap()).await;
        assert_eq!(status, 201);
        assert_eq!(post("/api/v1/accounts/login".into(),
            json!({"username":"zhangsan","password":"secret123"})).await.unwrap().status(), 403);
        let member_id = registered["user"]["id"].as_str().unwrap();
        assert_eq!(client.post(format!("{base}/api/v1/accounts/{member_id}/enabled"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &admin_token)
            .header("Content-Type", "application/json").body(json!({"enabled":true}).to_string())
            .send().await.unwrap().status(), 200);
        let (_, member) = read(post("/api/v1/accounts/login".into(),
            json!({"username":"zhangsan","password":"secret123"})).await.unwrap()).await;
        let member_token = member["token"].as_str().unwrap().to_owned();

        let anonymous_submitter = uuid::Uuid::new_v4().to_string();
        let change = json!({"id":"member-change","anonymousSubmitter":anonymous_submitter,"changes":{"role/2026-11-29/C/night":{
            "expected":null,"value":{"date":"2026-11-29","group":"C","shiftType":"night","posts":[{"person":"赵锐","name":"四层"}]}
        }}});
        let put = |token: Option<&str>| {
            let mut request = client.put(&sheet).bearer_auth(&config.access_token)
                .header("Content-Type", "application/json").body(change.to_string());
            if let Some(token) = token { request = request.header("X-Account-Token", token); }
            request.send()
        };
        // member 提交只入队，共享快照保持不变。
        let queued = put(Some(&member_token)).await.unwrap();
        assert_eq!(queued.status(), 202);
        let pending: Value = serde_json::from_slice(&queued.bytes().await.unwrap()).unwrap();
        assert_eq!(pending["pending"], true);
        let get = || async {
            serde_json::from_slice::<Value>(&client.get(&sheet).bearer_auth(&config.access_token)
                .send().await.unwrap().bytes().await.unwrap()).unwrap()
        };
        assert_eq!(get().await["revision"], 0);
        // 重复提交同一 batch 不重复入队。
        assert_eq!(put(Some(&member_token)).await.unwrap().status(), 202);
        let (_, list) = read(client.get(format!("{base}/api/v1/duty-approvals"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &admin_token)
            .send().await.unwrap()).await;
        assert_eq!(list["items"].as_array().unwrap().len(), 1);
        assert_eq!(list["items"][0]["accountName"], "zhangsan");
        assert!(list["items"][0]["anonymousSubmitter"].is_null());
        // 非管理员不能查看待审列表。
        assert_eq!(client.get(format!("{base}/api/v1/duty-approvals"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &member_token)
            .send().await.unwrap().status(), 403);

        let approval_id = list["items"][0]["id"].as_str().unwrap();
        let mut identical = change.clone();
        identical["id"] = json!("same-value-other-client");
        let submit_identical = || client.put(&sheet).bearer_auth(&config.access_token)
            .header("Content-Type", "application/json").body(identical.to_string()).send();
        let (code, duplicate) = read(submit_identical().await.unwrap()).await;
        assert_eq!(code, 202);
        let (status, result) = desk_request(&service.shared, "POST", &format!("/api/v1/duty-approvals/{approval_id}/decide"),
            json!({"approve":["role/2026-11-29/C/night"],"reject":[]}).to_string().as_bytes(), Some(&admin_token)).await.unwrap();
        let decided: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(status, 200);
        assert_eq!(decided["revision"], 1);
        assert_eq!(decided["applied"], json!(["role/2026-11-29/C/night"]));
        assert_eq!(decided["rejected"], json!([]));
        assert_eq!(decided["pending"], json!([]));
        let snapshot = get().await;
        assert_eq!(snapshot["entries"]["role/2026-11-29/C/night"]["value"]["posts"][0]["person"], "赵锐");
        let (_, left) = read(client.get(format!("{base}/api/v1/duty-approvals"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &admin_token)
            .send().await.unwrap()).await;
        assert_eq!(left["items"].as_array().unwrap().len(), 0);
        assert_eq!(left["effectiveOnly"], true);
        let (_, desk_list) = desk_request(&service.shared, "GET", "/api/v1/duty-approvals", b"", Some(&admin_token)).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&desk_list).unwrap(), left);
        let (_, status) = read(post("/api/v1/duty-approvals/status".into(), json!({
            "resourceId":"duty", "relative":"排班表.xlsx",
            "submissions":[{"id":duplicate["approvalId"],"batchId":"same-value-other-client"}],
        })).await.unwrap()).await;
        assert_eq!(status["activeIds"], json!([]));
        assert_eq!(submit_identical().await.unwrap().status(), 200);

        // 再次修改同一字段：批复时该 key 已有旧版本，仍需能覆盖写入。
        let second = json!({"id":"member-change-2","changes":{"role/2026-11-29/C/night":{
            "expected":null,"value":{"date":"2026-11-29","group":"C","shiftType":"night","posts":[{"person":"钱进","name":"四层"}]}
        }}});
        assert_eq!(client.put(&sheet).bearer_auth(&config.access_token)
            .header("X-Account-Token", &member_token)
            .header("Content-Type", "application/json").body(second.to_string())
            .send().await.unwrap().status(), 202);
        let (_, again) = read(client.get(format!("{base}/api/v1/duty-approvals"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &admin_token)
            .send().await.unwrap()).await;
        let second_id = again["items"][0]["id"].as_str().unwrap();
        let (status, decided) = read(client.post(format!("{base}/api/v1/duty-approvals/{second_id}/decide"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &admin_token)
            .header("Content-Type", "application/json")
            .body(json!({"approve":["role/2026-11-29/C/night"]}).to_string())
            .send().await.unwrap()).await;
        assert_eq!(status, 200);
        assert_eq!(decided["revision"], 2);
        assert_eq!(get().await["entries"]["role/2026-11-29/C/night"]["value"]["posts"][0]["person"], "钱进");

        // 未登录也能提交：同样只入队，不改共享快照，审批项没有账号名。
        assert_eq!(put(None).await.unwrap().status(), 202);
        assert_eq!(get().await["revision"], 2);
        let (_, anonymous) = read(client.get(format!("{base}/api/v1/duty-approvals"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &admin_token)
            .send().await.unwrap()).await;
        assert_eq!(anonymous["items"].as_array().unwrap().len(), 1);
        assert_eq!(anonymous["items"][0]["accountName"], "");
        assert_eq!(anonymous["items"][0]["anonymousSubmitter"], anonymous_submitter);
        // 驳回：不写条目，但要在快照里留下批复结果，提交者才能收到通知并撤回本地改动。
        let anonymous_id = anonymous["items"][0]["id"].as_str().unwrap();
        let status_query = |id: &str, batch_id: &str| json!({
            "resourceId":"duty", "relative":"排班表.xlsx",
            "submissions":[{"id":id,"batchId":batch_id}],
        });
        let (status, active) = read(post("/api/v1/duty-approvals/status".into(),
            status_query(anonymous_id, "member-change")).await.unwrap()).await;
        assert_eq!(status, 200);
        assert_eq!(active, json!({"activeIds":[anonymous_id]}));
        assert_eq!(client.post(format!("{base}/api/v1/duty-approvals/status"))
            .body(status_query(anonymous_id, "member-change").to_string()).send().await.unwrap().status(), 401);
        let (_, wrong_batch) = read(post("/api/v1/duty-approvals/status".into(),
            status_query(anonymous_id, "wrong-batch")).await.unwrap()).await;
        assert_eq!(wrong_batch, json!({"activeIds":[]}));
        let (status, result) = desk_request(&service.shared, "POST", &format!("/api/v1/duty-approvals/{anonymous_id}/decide"),
            json!({"approve":[],"reject":["role/2026-11-29/C/night"]}).to_string().as_bytes(), Some(&admin_token)).await.unwrap();
        let rejected: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(status, 200);
        assert_eq!(rejected["rejected"].as_array().unwrap().len(), 1);
        let after = get().await;
        assert_eq!(after["revision"], 3);
        let last = after["decisions"].as_array().unwrap().last().unwrap();
        assert_eq!(last["approval"], anonymous_id);
        assert_eq!(last["rejected"][0], "role/2026-11-29/C/night");
        assert_eq!(after["entries"]["role/2026-11-29/C/night"]["value"]["posts"][0]["person"], "钱进");

        let (_, queued) = read(put(None).await.unwrap()).await;
        let deleted_id = queued["approvalId"].as_str().unwrap();
        let queue_key = crate::duty_approvals::key("duty", "排班表.xlsx");
        fs::remove_file(dir.join("state/duty-approvals").join(format!("{queue_key}.json"))).unwrap();
        let (status, inactive) = read(post("/api/v1/duty-approvals/status".into(),
            status_query(deleted_id, "member-change")).await.unwrap()).await;
        assert_eq!(status, 200);
        assert_eq!(inactive, json!({"activeIds":[]}));
        assert_eq!(get().await["revision"], 3, "Deleting a queued file does not write a decision");
        let (_, admin_queue) = read(client.get(format!("{base}/api/v1/duty-approvals"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &admin_token)
            .send().await.unwrap()).await;
        assert_eq!(admin_queue, json!({"items":[],"effectiveOnly":true}));

        let role_key = "role/2026-11-29/C/night";
        let baseline = after["entries"][role_key]["value"].clone();
        let mut report = baseline.clone();
        report["posts"].as_array_mut().unwrap().push(json!({"name":"做表", "person":"赵锐"}));
        let mut cleaning = report.clone();
        cleaning["posts"].as_array_mut().unwrap().push(json!({"name":"保洁(1/4)", "person":"祝坤"}));
        let submit = |id: &str, before: Value, value: Value| {
            client.put(&sheet).bearer_auth(&config.access_token).header("Content-Type", "application/json")
                .body(json!({"id":id, "anonymousSubmitter":anonymous_submitter, "changes":{
                    (role_key):{"expected":null, "before":before,"value":value,"reference":baseline}
                }}).to_string()).send()
        };
        let (code, first) = read(submit("one-operation", baseline.clone(), report.clone()).await.unwrap()).await;
        assert_eq!(code, 202);
        let (code, _) = read(submit("duplicate-operation", baseline.clone(), report.clone()).await.unwrap()).await;
        assert_eq!(code, 200);
        let (code, second) = read(submit("two-operation", baseline.clone(), cleaning.clone()).await.unwrap()).await;
        assert_eq!(code, 202);
        let first_id = first["approvalId"].as_str().unwrap();
        let second_id = second["approvalId"].as_str().unwrap();
        let (code, _) = read(client.post(format!("{base}/api/v1/duty-approvals/{second_id}/decide"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &admin_token)
            .header("Content-Type", "application/json").body(json!({"approve":[role_key]}).to_string())
            .send().await.unwrap()).await;
        assert_eq!(code, 200);
        let live = get().await["entries"][role_key]["value"].clone();
        assert!(live["posts"].as_array().unwrap().iter().any(|post| post["name"] == "保洁(1/4)"));
        assert!(!live["posts"].as_array().unwrap().iter().any(|post| post["name"] == "做表"),
            "Approving one action must not include an earlier pending action");
        let (code, _) = read(submit("undo-report", cleaning, live.clone()).await.unwrap()).await;
        assert_eq!(code, 200);
        let (_, inactive) = read(post("/api/v1/duty-approvals/status".into(),
            status_query(first_id, "one-operation")).await.unwrap()).await;
        assert_eq!(inactive, json!({"activeIds":[]}));
        let (code, _) = read(submit("already-current", live.clone(), live.clone()).await.unwrap()).await;
        assert_eq!(code, 200);
        let (_, empty) = read(client.get(format!("{base}/api/v1/duty-approvals"))
            .bearer_auth(&config.access_token).header("X-Account-Token", &admin_token)
            .send().await.unwrap()).await;
        assert_eq!(empty, json!({"items":[],"effectiveOnly":true}));
        assert_eq!(get().await["entries"][role_key]["value"], live);

        // 两轮修改后又改回，中间审批页轮询也不会留下第一笔。
        let mut original = live.clone();
        original["posts"].as_array_mut().unwrap().push(json!({"name":"做表", "person":"祝坤"}));
        let setup = json!({"id":"report-original","changes":{(role_key):{
            "expected":get().await["entries"][role_key]["version"], "value":original
        }}});
        assert_eq!(client.put(&sheet).bearer_auth(&config.access_token)
            .header("X-Account-Token", &admin_token).header("Content-Type", "application/json")
            .body(setup.to_string()).send().await.unwrap().status(), 200);
        let approved = get().await;
        for (edit_id, undo_id, person) in [
            ("report-edit-one", "report-undo-one", "欧武扬"),
            ("report-edit-two", "report-undo-two", "盛天宇"),
        ] {
            let mut edited = original.clone();
            edited["posts"].as_array_mut().unwrap().last_mut().unwrap()["person"] = json!(person);
            let (code, first) = read(submit(edit_id, original.clone(), edited.clone()).await.unwrap()).await;
            assert_eq!(code, 202);
            let (_, listing) = desk_request(&service.shared, "GET", "/api/v1/duty-approvals", b"", Some(&admin_token)).await.unwrap();
            let listing: Value = serde_json::from_str(&listing).unwrap();
            assert_eq!(listing["items"].as_array().unwrap().len(), 1);
            let (code, _) = read(submit(undo_id, edited, original.clone()).await.unwrap()).await;
            assert_eq!(code, 200);
            let (_, listing) = desk_request(&service.shared, "GET", "/api/v1/duty-approvals", b"", Some(&admin_token)).await.unwrap();
            let listing: Value = serde_json::from_str(&listing).unwrap();
            assert_eq!(listing["items"], json!([]));
            let receipt = first["approvalId"].as_str().unwrap();
            let (_, status) = read(post("/api/v1/duty-approvals/status".into(), status_query(receipt, edit_id)).await.unwrap()).await;
            assert_eq!(status["activeIds"], json!([]));
        }
        assert_eq!(get().await, approved);

        let with_report = |person: &str| {
            let mut row = original.clone();
            row["posts"].as_array_mut().unwrap().last_mut().unwrap()["person"] = json!(person);
            row
        };
        let first_edit = with_report("欧武扬");
        let final_edit = with_report("盛天宇");
        let mut before = original.clone();
        let mut receipts = Vec::new();
        let chain = ["欧武扬", "盛天宇", "廖孝鑫", "欧武扬", "孙言超", "盛天宇", "董正午", "祝坤"];
        for (index, person) in chain.into_iter().enumerate() {
            let restored = index + 1 == chain.len();
            let batch_id = format!("repeated-role-{index}");
            let after = with_report(person);
            let (code, result) = read(submit(&batch_id, before, after.clone()).await.unwrap()).await;
            if restored {
                assert_eq!(code, 200);
            } else {
                assert_eq!(code, 202);
                receipts.push(json!({"id":result["approvalId"],"batchId":batch_id}));
            }
            let (_, list) = desk_request(&service.shared, "GET", "/api/v1/duty-approvals", b"", Some(&admin_token)).await.unwrap();
            let list: Value = serde_json::from_str(&list).unwrap();
            assert_eq!(list["items"].as_array().unwrap().len(), usize::from(!restored));
            before = after;
        }
        let (_, status) = read(post("/api/v1/duty-approvals/status".into(), json!({
            "resourceId":"duty", "relative":"排班表.xlsx", "submissions":receipts
        })).await.unwrap()).await;
        assert_eq!(status["activeIds"], json!([]));
        assert_eq!(get().await, approved);
        for cancel in [true, false] {
            let tag = if cancel { "cancel" } else { "approve" };
            let first_batch = format!("first-{tag}");
            let second_batch = format!("second-{tag}");
            let (code, first_receipt) = read(submit(&first_batch, original.clone(), first_edit.clone()).await.unwrap()).await;
            assert_eq!(code, 202);
            let (code, second_receipt) = read(submit(&second_batch, first_edit.clone(), final_edit.clone()).await.unwrap()).await;
            assert_eq!(code, 202);
            let second_receipt = second_receipt["approvalId"].as_str().unwrap();
            let (_, status) = read(post("/api/v1/duty-approvals/status".into(), json!({
                "resourceId":"duty", "relative":"排班表.xlsx", "submissions":[
                    {"id": first_receipt["approvalId"], "batchId": first_batch},
                    {"id": second_receipt, "batchId": second_batch},
                ]
            })).await.unwrap()).await;
            assert_eq!(status["activeIds"], json!([second_receipt]));
            assert!(crate::duty_shared::same_annotation(role_key,
                &status["adjustedBefore"][second_receipt][role_key], &original));
            if cancel {
                let (code, _) = read(submit("return-to-start", final_edit.clone(), original.clone()).await.unwrap()).await;
                assert_eq!(code, 200);
                let (_, listing) = desk_request(&service.shared, "GET", "/api/v1/duty-approvals", b"", Some(&admin_token)).await.unwrap();
                let listing: Value = serde_json::from_str(&listing).unwrap();
                assert_eq!(listing["items"], json!([]));
                assert_eq!(get().await, approved);
            } else {
                let (code, body) = desk_request(&service.shared, "POST",
                    &format!("/api/v1/duty-approvals/{second_receipt}/decide"),
                    json!({"approve":[role_key]}).to_string().as_bytes(), Some(&admin_token)).await.unwrap();
                assert_eq!(code, 200, "{body}");
                let updated = get().await;
                assert_eq!(updated["revision"], approved["revision"].as_u64().unwrap() + 1);
                assert!(crate::duty_shared::same_annotation(role_key, &updated["entries"][role_key]["value"], &final_edit));
            }
        }

        service.stop().await.unwrap();
        fs::remove_dir_all(dir).unwrap();
    }
}
