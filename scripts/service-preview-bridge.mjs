// 服务台浏览器完整预览桥：把前端调用的 Tauri invoke 命令转发到真实的 Rust 服务台。
// 仅用于本地调试，不进入正式构建产物。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const now = () => Math.floor(Date.now() / 1000);
const validId = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 100 && /^[A-Za-z0-9_-]+$/.test(value);

function normalizeUrl(input, port) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) throw '请填写第三方提供的访问链接';
  const value = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw '链接格式无效，请填写 HTTP/HTTPS 地址';
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw '请填写 HTTP/HTTPS 服务地址，不包含账号、查询参数或片段';
  }
  if (port === 0 || url.port === '0') throw '端口必须在 1 到 65535 之间';
  if (port != null) url.port = String(port);
  return url.toString().replace(/\/$/, '');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function bridgeScript(port) {
  return `window.isTauri = true;
window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args = {}) => {
    if (cmd === 'choose_path') {
      const value = window.prompt(args.directory ? '输入文件夹路径（预览模式）' : '输入文件路径（预览模式）', '');
      return value && value.trim() ? value.trim() : null;
    }
    const response = await fetch('http://127.0.0.1:${port}/invoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd, args }),
    });
    const data = await response.json();
    if (!data.ok) throw data.error;
    return data.result;
  },
  transformCallback: () => 0,
  unregisterCallback: () => {},
  convertFileSrc: (value) => value,
};
`;
}

export async function startBridge({ dataDir, serviceExe, bridgePort, log = () => {} }) {
  const configPath = path.join(dataDir, 'config.json');
  const readConfig = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const writeConfig = (config) => fs.writeFileSync(configPath, JSON.stringify(config));
  let child = null;
  let starting = null;

  async function waitHealth(port, token, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) return true;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return false;
  }

  async function startService() {
    if (child) return;
    if (starting) return starting;
    starting = (async () => {
      const config = readConfig();
      const proc = spawn(serviceExe, ['--headless', dataDir], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      proc.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      proc.once('error', (error) => {
        stderr += `\n${error.message}`;
      });
      proc.once('exit', () => {
        if (child === proc) child = null;
      });
      child = proc;
      const ok = await waitHealth(config.port, config.accessToken);
      if (!ok) {
        if (child === proc) {
          child = null;
          try {
            proc.kill();
          } catch {}
        }
        const detail = stderr.trim().split(/\r?\n/).filter(Boolean).pop();
        throw `服务启动失败${detail ? `：${detail}` : ''}`;
      }
      log(`预览服务已启动：http://127.0.0.1:${config.port}`);
    })();
    try {
      await starting;
    } finally {
      starting = null;
    }
  }

  async function stopService() {
    const proc = child;
    if (!proc) return;
    child = null;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      proc.once('exit', finish);
      try {
        proc.kill();
      } catch {
        finish();
      }
      setTimeout(finish, 3000);
    });
  }

  function validateConfig(config) {
    if (!config || typeof config !== 'object') throw '配置无效';
    if (net.isIP(String(config.host ?? '')) === 0) throw '监听地址必须是 IP 地址';
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
      throw '端口必须在 1 到 65535 之间';
    }
    if (typeof config.accessToken !== 'string' || config.accessToken.length < 16) {
      throw '端口不能为 0，访问密钥至少 16 个字符';
    }
    if (
      config.frpProxyPort != null &&
      (!Number.isInteger(config.frpProxyPort) ||
        config.frpProxyPort < 1 ||
        config.frpProxyPort > 65535 ||
        config.frpProxyPort === config.port)
    ) {
      throw 'FRP 真实 IP 端口必须大于 0，且与本地服务端口不同';
    }
    const ids = new Set();
    for (const mount of config.mounts ?? []) {
      if (!validId(mount.id) || ids.has(mount.id)) throw '目录标识重复或无效';
      ids.add(mount.id);
      const kind = String(mount.kind ?? '');
      if (
        kind.trim() !== kind ||
        !kind ||
        [...kind].length > 40 ||
        /[\u0000-\u001f\u007f]/.test(kind)
      ) {
        throw '目录类型需为 1～40 个字符，不能包含控制字符或首尾空格';
      }
      if (mount.enabled) {
        let ok = false;
        try {
          ok = fs.statSync(mount.path).isDirectory();
        } catch {}
        if (!ok) throw `目录不存在：${mount.path}`;
      }
    }
  }

  async function catalogFor(config) {
    const current = readConfig();
    if (child && JSON.stringify(config.mounts) === JSON.stringify(current.mounts)) {
      const response = await fetch(`http://127.0.0.1:${current.port}/api/v1/catalog`, {
        headers: { Authorization: `Bearer ${current.accessToken}` },
      });
      if (!response.ok) throw `目录检查失败（HTTP ${response.status}）`;
      return response.json();
    }
    // 服务未运行或目录尚未保存：用独立端口和临时数据目录启动一次性实例。
    const port = await freePort();
    const token = randomUUID().replace(/-/g, '');
    const dir = path.join(path.dirname(dataDir), `tmp-catalog-${randomUUID()}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        host: '127.0.0.1',
        port,
        frpProxyPort: null,
        accessToken: token,
        theme: 'system',
        mounts: config.mounts,
        publicUrl: '',
        publicPort: null,
      }),
    );
    const proc = spawn(serviceExe, ['--headless', dir], { windowsHide: true, stdio: 'ignore' });
    try {
      if (!(await waitHealth(port, token))) throw '目录检查失败：临时服务未能启动';
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/catalog`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw `目录检查失败（HTTP ${response.status}）`;
      return await response.json();
    } finally {
      try {
        proc.kill();
      } catch {}
      await new Promise((resolve) => {
        proc.once('exit', resolve);
        setTimeout(resolve, 1500);
      });
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }

  function syncOverview() {
    const root = path.join(dataDir, 'sync');
    const rows = [];
    const warnings = [];
    if (!fs.existsSync(root)) return { rows, warnings };
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      if (!validId(id)) continue;
      for (const kind of ['knowledge', 'summaries', 'chat', 'config']) {
        const file = path.join(root, id, `${kind}.json`);
        let stat;
        try {
          stat = fs.lstatSync(file);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.size > 32 * 1024 * 1024) continue;
        try {
          const value = JSON.parse(fs.readFileSync(file, 'utf8'));
          const data = value.data ?? {};
          const count = (key) => (Array.isArray(data[key]) ? data[key].length : 0);
          let records = 0;
          if (kind === 'knowledge') records = count('items');
          else if (kind === 'summaries') records = count('knowledge') + count('questionBank') + count('combined');
          else if (kind === 'chat') records = count('conversations');
          else if (kind === 'config') {
            records = Array.isArray(data.entries)
              ? data.entries.filter((item) => item && item.value !== undefined && item.value !== null).length
              : 0;
          }
          rows.push({
            space: id,
            kind,
            revision: value.revision ?? 0,
            updatedAt: value.updatedAt ?? 0,
            bytes: stat.size,
            records,
          });
        } catch {
          warnings.push(`${id} / ${kind} 的同步记录无法读取`);
        }
      }
    }
    rows.sort((a, b) => a.space.localeCompare(b.space) || a.kind.localeCompare(b.kind));
    return { rows, warnings };
  }

  function apiConfigLoad(space) {
    if (!validId(space)) throw '同步空间 ID 无效';
    const file = path.join(dataDir, 'sync', space, 'config.json');
    if (!fs.existsSync(file)) return { revision: 0, data: null };
    let value;
    try {
      value = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw 'API 配置文件无法读取';
    }
    if (!Number.isInteger(value.revision)) throw 'API 配置版本无效';
    return value;
  }

  function apiConfigSave(space, baseRevision, data) {
    const current = apiConfigLoad(space);
    if (current.revision !== baseRevision) return { status: 409, envelope: current };
    const next = { revision: baseRevision + 1, data, updatedAt: now() };
    const file = path.join(dataDir, 'sync', space, 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(next));
    return { status: 200, envelope: next };
  }

  function deskDutySource(requestPath) {
    const missing = () => ({ status: 404, body: JSON.stringify({ error: '找不到发布排班表' }) });
    const resource = requestPath.slice('api/v1/desk-duty-source/'.length);
    const slash = resource.indexOf('/');
    if (slash < 0) return { status: 404, body: JSON.stringify({ error: '排班表路径无效' }) };
    const id = resource.slice(0, slash);
    const relative = resource.slice(slash + 1);
    const config = readConfig();
    const mount = (config.mounts ?? []).find((item) => item.enabled && item.kind === 'duty' && item.id === id);
    if (!mount) return missing();
    let decoded;
    try {
      decoded = relative.split('/').map(decodeURIComponent).join('/');
    } catch {
      return missing();
    }
    if (decoded.includes('\\') || decoded.includes(':') || decoded.includes('\0')) return missing();
    const parts = decoded.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) return missing();
    let root;
    let file;
    try {
      root = fs.realpathSync(mount.path);
      file = fs.realpathSync(path.join(root, ...parts));
    } catch {
      return missing();
    }
    if (file !== root && !file.startsWith(root + path.sep)) return missing();
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return missing();
    }
    if (!stat.isFile()) return missing();
    const ext = path.extname(file).toLowerCase();
    if (!['.json', '.xlsx', '.xls'].includes(ext)) return missing();
    if (stat.size > 32 * 1024 * 1024) {
      return { status: 413, body: JSON.stringify({ error: '排班表超过发布大小限制' }) };
    }
    return { status: 200, body: JSON.stringify({ data: fs.readFileSync(file).toString('base64') }) };
  }

  async function testEndpoint(url, port, token) {
    const baseUrl = normalizeUrl(url, port);
    const checkedUrl = `${baseUrl}/api/v1/health`;
    const begin = Date.now();
    let success = false;
    let reachable = false;
    let message = '';
    let suggestedUrl;
    try {
      const response = await fetch(checkedUrl, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      reachable = true;
      const status = response.status;
      if (status >= 200 && status < 300) {
        const text = await response.text();
        if (text.length > 8192) {
          message = '地址可连接，但响应超过健康检查大小限制';
        } else {
          try {
            const value = JSON.parse(text);
            if (value.service === 'question-bank-service' && value.version === 1) {
              success = true;
              message = '连接成功，题库服务和访问密钥均有效';
            } else {
              message = '地址可连接，但不是兼容的题库服务台';
            }
          } catch {
            message = '地址可连接，但返回的内容不是题库服务 JSON';
          }
        }
      } else if (status === 501) {
        const server = (response.headers.get('server') ?? '').toLowerCase();
        if (server === 'sakurafrp' && baseUrl.startsWith('http://')) {
          suggestedUrl = baseUrl.replace('http://', 'https://');
          message =
            '第三方 SakuraFrp 节点拦截了明文 HTTP（HTTP 501），尚未连到题库服务。请在第三方 frp 为此隧道启用自动 HTTPS 并配置有效证书，重启隧道后使用 HTTPS 地址测试。';
        } else {
          message = '响应端未实现该请求（HTTP 501），请检查第三方隧道的协议和本地转发目标是否指向题库服务。';
        }
      } else if (status === 401 || status === 403) {
        message = `地址可连接，但访问密钥无效或权限不足（HTTP ${status}）`;
      } else if (status >= 300 && status < 400) {
        message = `地址可连接，但返回重定向（HTTP ${status}），请填写最终服务链接`;
      } else if (status === 404) {
        message = '地址可连接，但找不到题库服务接口（HTTP 404），请检查链接路径';
      } else {
        message = `地址可连接，但服务器返回错误（HTTP ${status}）`;
      }
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        message = '连接超时，请检查链接、端口和第三方 frp 服务';
      } else {
        message = `连接失败：${error?.cause?.message ?? error?.message ?? error}`;
      }
    }
    return {
      success,
      reachable,
      baseUrl,
      checkedUrl,
      latencyMs: Date.now() - begin,
      message,
      ...(suggestedUrl ? { suggestedUrl } : {}),
    };
  }

  async function handle(cmd, args = {}) {
    switch (cmd) {
      case 'get_state': {
        const config = readConfig();
        let metrics = { upload: 0, download: 0, requests: 0, minutes: [], days: [], records: [] };
        const traffic = path.join(dataDir, 'traffic.json');
        if (fs.existsSync(traffic)) {
          try {
            metrics = { ...metrics, ...JSON.parse(fs.readFileSync(traffic, 'utf8')) };
          } catch {}
        }
        metrics.records = (metrics.records ?? []).map((record) => {
          const { detail, ...rest } = record;
          return rest;
        });
        return { config, running: !!child, metrics, dataDir, activeFetches: [] };
      }
      case 'save_config': {
        if (child) throw '请先关闭服务再修改配置';
        validateConfig(args.config);
        writeConfig(args.config);
        return null;
      }
      case 'set_theme': {
        if (!['light', 'dark', 'system'].includes(args.theme)) throw '主题无效';
        const config = readConfig();
        config.theme = args.theme;
        writeConfig(config);
        return null;
      }
      case 'start_service':
        await startService();
        return null;
      case 'stop_service':
        await stopService();
        return null;
      case 'inspect_mounts':
        return catalogFor(args.config);
      case 'get_sync_overview':
        return syncOverview();
      case 'get_api_config':
        return apiConfigLoad(args.space);
      case 'save_api_config':
        return apiConfigSave(args.space, args.baseRevision, args.data);
      case 'desk_request': {
        const method = String(args.method ?? 'GET');
        const requestPath = String(args.path ?? '').replace(/^\/+/, '');
        if (requestPath.startsWith('api/v1/desk-duty-source/')) return deskDutySource(requestPath);
        if (!child) throw '服务未启动';
        const config = readConfig();
        const headers = { Authorization: `Bearer ${config.accessToken}` };
        if (args.accountToken) headers['X-Account-Token'] = args.accountToken;
        if (args.body != null) headers['Content-Type'] = 'application/json';
        const response = await fetch(`http://127.0.0.1:${config.port}/${requestPath}`, {
          method,
          headers,
          body: args.body ?? undefined,
        });
        return { status: response.status, body: await response.text() };
      }
      case 'get_request_detail': {
        const traffic = path.join(dataDir, 'traffic.json');
        let metrics = { records: [] };
        if (fs.existsSync(traffic)) {
          try {
            metrics = JSON.parse(fs.readFileSync(traffic, 'utf8'));
          } catch {}
        }
        const record = (metrics.records ?? []).find((item) => item.id === args.id);
        if (!record) throw '该请求已超出最近 500 条记录范围，请选择其他记录';
        return record.detail ?? null;
      }
      case 'save_public_endpoint': {
        const url = normalizeUrl(args.url, args.port ?? null);
        const config = readConfig();
        config.publicUrl = url;
        config.publicPort = null;
        writeConfig(config);
        return url;
      }
      case 'test_endpoint':
        return testEndpoint(args.url, args.port ?? null, args.token ?? '');
      default:
        throw `预览桥不支持命令：${cmd}`;
    }
  }

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
  const server = http.createServer(async (request, response) => {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, cors);
      response.end();
      return;
    }
    if (request.method === 'GET' && request.url === '/bridge.js') {
      response.writeHead(200, {
        ...cors,
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(bridgeScript(bridgePort));
      return;
    }
    if (request.method === 'POST' && request.url === '/invoke') {
      let body = '';
      for await (const chunk of request) body += chunk;
      try {
        const { cmd, args } = JSON.parse(body || '{}');
        const result = await handle(cmd, args);
        response.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ ok: true, result }));
      } catch (error) {
        response.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        response.end(
          JSON.stringify({
            ok: false,
            error: typeof error === 'string' ? error : error?.message ?? String(error),
          }),
        );
      }
      return;
    }
    response.writeHead(404, cors);
    response.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(bridgePort, '127.0.0.1', resolve);
  });
  log(`预览桥已启动：http://127.0.0.1:${bridgePort}`);
  return {
    server,
    startService,
    stopService,
    close: async () => {
      await stopService();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
