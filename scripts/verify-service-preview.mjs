// 服务台完整预览的浏览器冒烟检查：逐页打开并验证真实接口可用。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(
  'C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright',
);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = process.argv[2] ?? 'http://127.0.0.1:1430/';

const browser = await chromium.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('Failed to load resource')) {
      errors.push(`console: ${message.text()}`);
    }
  });
  page.on('response', (response) => {
    if (response.status() >= 400 && !response.url().endsWith('/favicon.ico')) {
      errors.push(`http ${response.status()}: ${response.url()}`);
    }
  });
  page.setDefaultTimeout(15000);
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.getByText('题库与资料目录').waitFor();
  await page.getByText('服务正在运行').waitFor();
  const mountNames = await page.locator('.mount-name').evaluateAll((inputs) => inputs.map((input) => input.value));
  assert.deepEqual(mountNames, ['Question_bank', 'Knowledge', 'Excel', 'Package']);
  await page.waitForFunction(() => {
    const text = document.querySelector('.catalog-strip')?.textContent ?? '';
    return /9\s*题库/.test(text) && /1\s*值班表/.test(text) && /2\s*软件包/.test(text);
  });
  const strip = await page.locator('.catalog-strip').innerText();
  assert.match(strip, /9\s*题库/);
  assert.match(strip, /1\s*值班表/);
  assert.match(strip, /2\s*软件包/);

  // 流量与历史
  await page.getByRole('button', { name: /流量与历史/ }).click();
  await page.getByText('最近请求').waitFor();
  const rows = await page.locator('.request-row').count();
  assert.ok(rows > 0, '流量历史应有记录');
  const firstToggle = page.locator('.request-toggle').first();
  if (await firstToggle.count()) {
    await firstToggle.click();
    await page.locator('.request-detail').waitFor();
  }

  // API 配置
  await page.getByRole('button', { name: /API 配置/ }).click();
  await page.getByText('与答题软件同步 API 配置').waitFor();
  const spaceInput = page.getByLabel('同步空间 ID');
  await spaceInput.fill(`preview-${Date.now()}`);
  await page.getByRole('button', { name: '载入空间' }).click();
  await page.getByText('此空间没有 API 配置').waitFor();
  await page.getByRole('button', { name: '＋ 新增' }).click();
  await page.getByLabel('配置名称').fill('预览配置');
  await page.getByLabel('接口地址').fill('https://example.test/v1');
  await page.getByLabel('模型').fill('demo-model');
  await page.getByLabel('API Key').fill('preview-key');
  await page.getByRole('button', { name: '保存到同步空间' }).click();
  await page.getByText('已保存到同步空间').waitFor();

  // 账户
  await page.getByRole('button', { name: /账户/ }).click();
  const accountPanel = page.locator('section.panel', { hasText: '使用内置管理员 admin 登录后管理账号' });
  await accountPanel.getByLabel('账号').fill('admin');
  await accountPanel.getByLabel('密码').fill('admin');
  await accountPanel.getByRole('button', { name: '登录' }).click();
  await page.getByText('当前：').waitFor();
  await page.getByText('admin', { exact: true }).first().waitFor();

  // 审核
  await page.getByRole('button', { name: /审核/ }).click();
  await page.getByText('修改审核').waitFor();

  // 值班规则
  await page.getByRole('button', { name: /值班规则/ }).click();
  await page.getByText('排班表', { exact: true }).waitFor();
  await page.locator('.rules-views button').first().waitFor();
  const viewButtons = await page.locator('.rules-views button').allInnerTexts();
  assert.ok(viewButtons.some((text) => text.includes('分配预览')), '规则页应包含分配预览');
  await page.locator('.rules-views button', { hasText: '分配预览' }).click();
  await page.locator('.rule-sheet').waitFor();

  // 客户端
  await page.getByRole('button', { name: /客户端/ }).click();
  await page.getByRole('heading', { name: /正在获取数据/ }).waitFor();

  // 小说目录
  await page.getByRole('button', { name: /小说目录/ }).click();
  await page.getByText('小说作品目录').waitFor();

  // 主题切换
  await page.getByLabel('主题').selectOption('dark');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.getByLabel('主题').selectOption('light');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');

  assert.deepEqual(errors, [], `页面错误：${errors.join('\n')}`);
  console.log('PASS: 服务台完整预览各页签与真实接口均可用');
} finally {
  await browser.close();
}
