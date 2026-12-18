// 服务台完整预览启动器：Vite 开发服务器 + 本地预览桥 + 真实 Rust 服务台（隔离数据副本）。
// 用法：node scripts/service-preview.mjs [--port 1430] [--bridge-port 1431] [--data <目录>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { startBridge } from './service-preview-bridge.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const webPort = Number(argValue('--port', '1430'));
const bridgePort = Number(argValue('--bridge-port', '1431'));
const defaultServiceExe = path.join(repo, 'question-bank-service/src-tauri/target/release/question-bank-service.exe');
const serviceExe = path.resolve(argValue('--service-exe', fs.existsSync(defaultServiceExe)
  ? defaultServiceExe
  : path.join(repo, 'question-bank-service/src-tauri/target/release/Question_Bank_Service_v0.1.4_build20261218F_x64.exe')));
const realData = path.join(process.env.APPDATA, 'com.exam.question-bank-service');
const previewRoot = path.join(repo, 'local-archive/service-preview');
const dataDir = path.resolve(argValue('--data', path.join(previewRoot, 'data')));

function prepareData() {
  if (fs.existsSync(path.join(dataDir, 'config.json'))) return;
  fs.mkdirSync(dataDir, { recursive: true });
  for (const name of ['accounts.json', 'traffic.json', 'sync', 'duty-approvals', 'duty-shared', 'text-file-history']) {
    const source = path.join(realData, name);
    if (!fs.existsSync(source)) continue;
    fs.cpSync(source, path.join(dataDir, name), { recursive: true });
  }
  const config = JSON.parse(fs.readFileSync(path.join(realData, 'config.json'), 'utf8'));
  // 预览使用独立端口，避免与正在运行的服务台冲突。
  config.port = 18090;
  config.frpProxyPort = null;
  // 值班表目录复制一份，规则/标注调试不会改动真实侧车文件。
  const excelSource = path.join(repo, 'Question_bank/private/Excel');
  const excelCopy = path.join(previewRoot, 'Excel');
  if (!fs.existsSync(excelCopy)) fs.cpSync(excelSource, excelCopy, { recursive: true });
  config.mounts = (config.mounts ?? []).map((mount) =>
    mount.kind === 'duty' ? { ...mount, path: excelCopy } : mount,
  );
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config));
}

prepareData();

const bridge = await startBridge({
  dataDir,
  serviceExe,
  bridgePort,
  log: (message) => console.log(`[bridge] ${message}`),
});

const vite = await createServer({
  root: path.join(repo, 'question-bank-service'),
  configFile: path.join(repo, 'question-bank-service/vite.config.ts'),
  server: { port: webPort, strictPort: true, host: '127.0.0.1' },
  plugins: [
    {
      name: 'service-preview-bridge',
      transformIndexHtml(html) {
        return html.replace(
          '<head>',
          `<head>\n    <script src="http://127.0.0.1:${bridgePort}/bridge.js"></script>`,
        );
      },
    },
  ],
});
await vite.listen();
console.log(`[preview] 服务台完整预览：http://127.0.0.1:${webPort}`);
console.log(`[preview] 数据目录：${dataDir}`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await vite.close();
  } catch {}
  try {
    await bridge.close();
  } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
