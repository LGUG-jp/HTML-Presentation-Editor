// モックアップの画面記録スクリプト（回帰テストではない）。リポジトリのルートで実行する。
//   $env:NODE_PATH = 'D:\dev\cbl-tools\playwright-1.62.1\node_modules'   # tests/README.md と同じ準備
//   node docs/mockups/bento-ui-redesign/capture.cjs [chrome|msedge] [出力フォルダー]
// 既定の出力先は docs/mockups/bento-ui-redesign/screens/。オフラインで開き、HTTP(S)要求とページエラーを数える。
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const page0 = pathToFileURL(path.join(__dirname, 'index.html')).href;
const out = process.argv[3] || path.join(__dirname, 'screens');
fs.mkdirSync(out, { recursive: true });

const shots = [
  // [ファイル名, 案, 状態, {panel, code, js, width}]
  ['p1-01-loaded', '1', 'loaded', {}],
  ['p1-02-heading', '1', 'heading', {}],
  ['p1-03-box', '1', 'box', {}],
  ['p1-04-image', '1', 'image', {}],
  ['p1-05-table', '1', 'table', {}],
  ['p1-06-cell', '1', 'cell', {}],
  ['p1-07-dirty', '1', 'dirty', {}],
  ['p1-08-panel-closed-dirty', '1', 'dirty', { panel: false }],
  ['p1-09-code-open', '1', 'heading', { code: true }],
  ['p1-10-drag', '1', 'drag', {}],
  ['p1-11-error', '1', 'error', {}],
  ['p1-12-noedit', '1', 'noedit', {}],
  ['p1-13-js-running', '1', 'table', { js: true }],
  ['p1-14-start-sample', '1', 'start', {}],
  ['p1-17-notice', '1', 'notice', {}],
  ['p1-18-more-menu', '1', 'heading', { menu: true }],
  ['p1-15-1093', '1', 'cell', { width: '1093' }],
  ['p1-16-760', '1', 'heading', { width: '760' }],
  ['p2-01-heading', '2', 'heading', {}],
  ['p2-02-table', '2', 'table', {}],
  ['p2-03-cell', '2', 'cell', {}],
  ['p2-04-dirty', '2', 'dirty', {}],
  ['p2-05-code-open', '2', 'box', { code: true }],
  ['p3-01-heading-closed', '3', 'heading', { panel: false }],
  ['p3-02-table-closed', '3', 'table', { panel: false }],
  ['p3-03-cell-closed', '3', 'cell', { panel: false }],
  ['p3-04-heading-open', '3', 'heading', { panel: true }],
  ['rules', 'rules', 'loaded', {}],
];

(async () => {
  const browser = await chromium.launch({ channel: process.argv[2] || 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1040 } });
  await context.setOffline(true);
  let requests = 0, errors = 0;
  context.on('request', (r) => { if (/^https?:/.test(r.url())) requests++; });
  const page = await context.newPage();
  page.on('pageerror', (e) => { errors++; console.log('PAGEERROR', e.message); });
  await page.goto(page0);
  for (const [name, plan, state, o] of shots) {
    await page.evaluate(([plan, state, o]) => {
      S.plan = plan; S.state = state; S.menu = !!o.menu;
      S.panel = o.panel ?? true; S.code = !!o.code; S.js = !!o.js; S.width = o.width || '1366';
      document.getElementById('mPanel').checked = S.panel; document.getElementById('mCode').checked = S.code;
      document.getElementById('mJs').checked = S.js; document.getElementById('mWidth').value = S.width;
      document.getElementById('mState').value = state; render();
    }, [plan, state, o]);
    await page.waitForTimeout(350);
    const app = plan === 'rules' ? page.locator('#viewport') : page.locator('#app');
    await app.screenshot({ path: path.join(out, name + '.png') });
  }
  console.log(JSON.stringify({ shots: shots.length, httpRequests: requests, pageErrors: errors }));
  await browser.close();
})();
