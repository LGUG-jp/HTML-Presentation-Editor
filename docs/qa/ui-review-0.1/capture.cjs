// UI/UXレビュー用の画面記録スクリプト（回帰テストではない）。
// リポジトリのルートで実行する。Playwrightの準備は tests/README.md と同じ。
//   $env:NODE_PATH = Join-Path $env:TEMP 'hpe-qa-tools\node_modules'
//   node docs/qa/ui-review-0.1/capture.cjs            # 1366×768
//   $env:W='1093'; $env:H='614'; node docs/qa/ui-review-0.1/capture.cjs   # 125%相当
// 出力：%TEMP%\hpe-ui-review\<幅>-<状態>.png と、右パネルの寸法・ボタン位置（標準出力）
const { chromium } = require('playwright');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..', '..', '..');
const app = pathToFileURL(path.join(root, 'html-presentation-editor.html')).href;
const deck = path.join(__dirname, 'review-deck.html');
const out = path.join(os.tmpdir(), 'hpe-ui-review');
const W = Number(process.env.W) || 1366, H = Number(process.env.H) || 768, tag = String(W);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(out, { recursive: true });

(async () => {
  const browser = await chromium.launch({ channel: process.argv[2] || 'chrome' });
  const context = await browser.newContext({ viewport: { width: W, height: H } });
  await context.setOffline(true);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
  await page.goto(app); await delay(500);
  const chooser = page.waitForEvent('filechooser'); await page.click('#open');
  await (await chooser).setFiles(deck); await delay(1200);
  const f = page.frameLocator('#preview');
  // 0.1 final UI fits a wide document when it is loaded. Record that, then work at 100%:
  // Playwright cannot click reliably inside a scaled iframe (see docs/UI-MODERNIZE-0.1a6.md).
  await page.screenshot({ path: path.join(out, tag + '-loaded.png') });
  console.log('loaded zoom', await page.locator('#zoomLevel').inputValue());
  await page.selectOption('#zoomLevel', '1'); await delay(400);
  const record = async (name) => {
    await delay(500);
    const r = await page.evaluate(() => {
      const vis = (e) => e && e.offsetParent !== null && getComputedStyle(e).display !== 'none';
      const a = document.querySelector('aside');
      const y = (id) => { const e = document.getElementById(id); return vis(e) ? Math.round(e.getBoundingClientRect().top) : null; };
      return {
        kind: document.getElementById('selKindText').textContent,
        path: document.getElementById('selectionPath').hidden ? '' : document.getElementById('selectionPath').innerText.replace(/\n/g, ' '),
        cards: [...a.querySelectorAll(':scope > section, :scope > details')].filter(vis).map((e) => (e.querySelector('.cardHead,summary')?.textContent || e.id).trim()),
        asideContent: a.scrollHeight, asideVisible: a.clientHeight,
        y: { apply: y('apply'), styleApply: y('styleApply'), imageApply: y('imageApply'), tableApply: y('tableApply') },
        status: document.getElementById('status').innerText,
      };
    });
    console.log(name, JSON.stringify(r));
    await page.screenshot({ path: path.join(out, tag + '-' + name + '.png') });
  };
  const at = async (selector, position) => { const l = f.locator(selector).first(); await l.scrollIntoViewIfNeeded(); await l.click(position ? { position } : {}); };
  await record('none');
  await at('h1'); await record('heading');
  await at('.lead', { x: 20, y: 10 }); await record('fragment');
  await at('.lead strong'); await record('strong');
  await at('.card', { x: 6, y: 100 }); await record('box');
  await at('img'); await record('image');
  await at('hr'); await record('hr');
  await at('td >> nth=1'); await record('cell');
  await at('tbody tr:first-child td:nth-child(4)'); await record('empty-cell');
  const table = page.locator('#selectionPath button', { hasText: '表' }).first();
  if (await table.count()) { await table.click(); await record('table'); }
  await at('#b'); await record('not-editable');
  await browser.close();
})();
