'use strict';
// Node.js test layer for pull requests (#23).
//
// The real html-presentation-editor.html is loaded into jsdom and its own
// functions are called: this file holds no copy of product logic. Expected
// values come from independent oracles (exact expected strings, round trips,
// byte comparison with the input), not from re-running the product's code.
//
// What jsdom cannot check (CSP, the sandboxed preview iframe and its messages,
// real layout, clipboard, file dialogs) stays in tests/browser-qa.cjs, which
// runs on real browsers before release. See tests/README.md.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let JSDOM, VirtualConsole;
try { ({ JSDOM, VirtualConsole } = require('jsdom')); }
catch { console.error('jsdom is required: npm install --no-save --no-package-lock jsdom@26.1.0'); process.exit(2); }

const app = process.env.QA_APP || path.join(__dirname, '..', 'html-presentation-editor.html');
const appHtml = fs.readFileSync(app, 'utf8');
const MiB = 1024 * 1024;

// Browser APIs that jsdom lacks. These are environment stand-ins only; none of
// them decides a test result. The preview frame gets a size because jsdom has
// no layout and the product refuses to open a document into a zero-size frame.
function shim(w) {
  w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder;
  const Observer = class { observe() {} unobserve() {} disconnect() {} };
  w.ResizeObserver = Observer; w.IntersectionObserver = Observer;
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const P = w.HTMLElement.prototype;
  P.showPopover = P.hidePopover = P.togglePopover = function () {};
  for (const [key, value] of [['clientWidth', 960], ['clientHeight', 540]])
    Object.defineProperty(w.HTMLIFrameElement.prototype, key, { get() { return value; } });
  w.confirm = () => true;
  const D = w.HTMLDialogElement?.prototype;
  if (D && !D.showModal) D.showModal = D.show = function () { this.setAttribute('open', ''); };
  if (D && !D.close) D.close = function () { const wasOpen = this.hasAttribute('open'); this.removeAttribute('open'); if (wasOpen) this.dispatchEvent(new w.Event('close')); };
  if (!w.Blob.prototype.arrayBuffer) w.Blob.prototype.arrayBuffer = function () {
    return new w.Promise((resolve, reject) => {
      const reader = new w.FileReader();
      reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
}

// A fresh product instance. Uncaught page errors fail the test that caused them.
function load() {
  const console_ = new VirtualConsole(), errors = [];
  console_.on('jsdomError', e => errors.push(e.message));
  const dom = new JSDOM(appHtml, {
    runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: console_,
    url: 'file:///C:/hpe/html-presentation-editor.html', beforeParse: shim,
  });
  const w = dom.window;
  const downloads = [];
  w.URL.createObjectURL = blob => { downloads.push({ blob }); return 'blob:hpe-test'; };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () { if (downloads.length) downloads.at(-1).name = this.download; };
  const state = () => w.eval('({source, original, saved, name, hasDocument, history: editHistory.state()})');
  const status = () => w.document.getElementById('status').textContent;
  const readBlob = blob => new Promise((resolve, reject) => {
    const reader = new w.FileReader();
    reader.onload = () => resolve(Buffer.from(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  const indexOf = id => w.eval('all(parse(source)).findIndex(e => e.id === ' + JSON.stringify(id) + ')');
  return { w, errors, downloads, state, status, readBlob, indexOf, close: () => w.close() };
}

// Documents. CRLF, a BOM, a comment, a character reference and a stopped script
// make byte preservation observable.
const doc = body => '\uFEFF<!doctype html>\r\n<html lang="ja"><head><meta charset="utf-8"><title>t</title></head><body>\r\n' +
  '<!-- 作成者のコメント -->\r\n' + body + '\r\n</body></html>\r\n';
const base = doc('<h1 id="t">見出し</h1>\r\n<p id="p">本文 &amp; 説明</p>\r\n<p id="q">二つ目</p>');
const replaceOnce = (s, from, to) => {
  assert.equal(s.split(from).length, 2, 'Oracle anchor must occur once: ' + from);
  return s.replace(from, () => to);
};

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

// ---------------------------------------------------------------------------
// N01-N09: Open, edit, undo/redo, save and keep the original (one flow each)

test('N01 文章の編集・Undo/Redo・保存のバイト列・原本の保持', async t => {
  t.w.acceptInput(base, '資料.html');
  const edited = replaceOnce(base, '<p id="p">本文 &amp; 説明</p>', '<p id="p">本文 &lt;新&gt; &amp; "説明"</p>');
  const next = t.w.patchSource(t.state().source, t.indexOf('p'), '本文 & 説明', '本文 <新> & "説明"');
  assert.equal(next, edited);
  assert.equal(t.w.commitChange(next), true);
  assert.equal(t.state().history.undo, 1);
  assert.equal(t.state().history.redo, 0);
  t.w.moveHistory('undo');
  assert.equal(t.state().source, base);
  t.w.moveHistory('redo');
  assert.equal(t.state().source, edited);
  t.w.saveDocument();
  assert.equal(t.downloads.length, 1, t.status());
  assert.equal(t.downloads[0].name, '資料_編集済.html');
  assert.ok((await t.readBlob(t.downloads[0].blob)).equals(Buffer.from(edited, 'utf8')));
  assert.equal(t.state().original, base);
});

test('N02 書式（文字色）の変更とUndo/Redo', async t => {
  t.w.acceptInput(base, 'design.html');
  const edited = replaceOnce(base, '<p id="p">', '<p id="p" style="color: #ff0000;">');
  const { next } = t.w.patchDesign(t.state().source, t.indexOf('p'), '本文 & 説明', [['color', '#ff0000']]);
  assert.equal(next, edited);
  t.w.commitChange(next);
  t.w.moveHistory('undo');
  assert.equal(t.state().source, base);
  t.w.moveHistory('redo');
  assert.equal(t.state().source, edited);
});

test('N03 選択した文字だけの部分書式', async t => {
  t.w.acceptInput(base, 'range.html');
  const edited = replaceOnce(base, '<p id="p">本文 &amp; 説明</p>', '<p id="p"><span style="font-weight: 700;">本文</span> &amp; 説明</p>');
  const { next } = t.w.patchRangeFormat(t.state().source,
    { index: t.indexOf('p'), nodeIndex: null, old: '本文 & 説明', from: 0, to: 2 }, [['font-weight', '700']], null);
  assert.equal(next, edited);
  t.w.commitChange(next);
  t.w.moveHistory('undo');
  assert.equal(t.state().source, base);
});

test('N04 コード編集の反映（改行コードCRLFの維持）', async t => {
  t.w.acceptInput(base, 'code.html');
  const code = t.w.document.getElementById('code');
  assert.equal(code.value, base.replace(/\r\n/g, '\n'));
  code.value = code.value.replace('二つ目', '二つ目\n追加の行');
  t.w.applyCode();
  assert.equal(t.state().source, replaceOnce(base, '二つ目', '二つ目\r\n追加の行'), t.w.document.getElementById('codeStatus').textContent);
  t.w.moveHistory('undo');
  assert.equal(t.state().source, base);
});

test('N05 履歴は最大20件で、古い変更から破棄する', async t => {
  t.w.acceptInput(base, 'history.html');
  const states = [base];
  for (let i = 1; i <= 25; i++) {
    const before = states.at(-1), old = i === 1 ? '二つ目' : '二つ目' + (i - 1);
    const next = t.w.patchSource(before, t.indexOf('q'), old, '二つ目' + i);
    assert.equal(next, replaceOnce(before, '>' + old + '<', '>二つ目' + i + '<'));
    t.w.commitChange(next); states.push(next);
  }
  let undone = 0;
  for (;;) {
    const before = t.state().source;
    t.w.moveHistory('undo');
    if (t.state().source === before) break;
    undone++;
    assert.equal(t.state().source, states[25 - undone]);
  }
  assert.equal(undone, 20);
  for (let i = 0; i < 20; i++) t.w.moveHistory('redo');
  assert.equal(t.state().source, states[25]);
});

// A textarea normalizes CRLF and CR to LF (HTML spec), so pasted text arrives with LF.
const asPasted = s => s.replace(/\r\n?/g, '\n');

test('N06 貼り付けで開く・未保存の変更があれば確認する', async t => {
  t.w.document.getElementById('pasteDialog').showModal();
  t.w.document.getElementById('pasteSource').value = base;
  t.w.document.getElementById('pasteLoad').click();
  assert.equal(t.w.document.getElementById('pasteError').textContent, '');
  const pasted = asPasted(base);
  assert.equal(t.state().source, pasted);
  assert.equal(t.state().original, pasted);
  assert.equal(t.state().name, 'pasted.html');
  t.w.commitChange(t.w.patchSource(pasted, t.indexOf('q'), '二つ目', '変更'));
  let asked = 0;
  t.w.confirm = () => { asked++; return false; };
  t.w.document.getElementById('pasteSource').value = doc('<p>別の資料</p>');
  t.w.document.getElementById('pasteLoad').click();
  assert.equal(asked, 1);
  assert.equal(t.state().original, pasted, 'Declining the confirmation must keep the current document');
});

test('N07 安全でない資料は開かず、開いている資料と原本を保持する', async t => {
  t.w.acceptInput(base, 'safe.html');
  for (const bad of [doc('<img alt="" src="https://example.invalid/a.png">'), doc('<noscript>x</noscript>'), doc('<p>\0</p>'), '']) {
    t.w.document.getElementById('pasteSource').value = bad;
    t.w.document.getElementById('pasteLoad').click();
    assert.match(t.w.document.getElementById('pasteError').textContent, /読み込みできません/, JSON.stringify(bad.slice(0, 60)));
    assert.equal(t.state().source, base);
    assert.equal(t.state().original, base);
  }
});

test('N08 未反映のコード入力があるときは保存しない', async t => {
  t.w.acceptInput(base, 'draft.html');
  t.w.document.getElementById('code').value += '<!-- draft -->';
  t.w.saveDocument();
  assert.equal(t.downloads.length, 0);
  assert.match(t.status(), /未反映の入力/);
});

// Editing and history on a large document are covered by N01-N05 and N11 with
// small data: jsdom parses 20MiB in about 3 seconds per pass, a real browser far faster.
test('N09 推奨上限の20MiBのファイルを開き、元のバイト列のまま保存できる', async t => {
  const big = doc('<p id="p">本文 &amp; 説明</p>\r\n<img alt="" src="data:image/png;base64,' + 'A'.repeat(20 * MiB - 400) + '">');
  const bytes = Buffer.from(big, 'utf8');
  assert.ok(bytes.length <= 20 * MiB && bytes.length > 20 * MiB - 1024);
  await t.w.loadFile(new t.w.File([bytes], 'large.html', { type: 'text/html' }));
  assert.equal(t.state().source, big, t.status());
  assert.equal(t.state().name, 'large.html');
  t.w.saveDocument();
  assert.ok((await t.readBlob(t.downloads[0].blob)).equals(bytes));
});

// ---------------------------------------------------------------------------
// N10-: Contracts of individual product functions (one shared instance)

const contracts = [];
const contract = (name, fn) => contracts.push({ name, fn });
let seed = 12345;
const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const randomText = (alphabet, len) => { let s = ''; for (let i = 0; i < len; i++) s += alphabet[rnd(alphabet.length)]; return s; };
const randomEdit = (alphabet, s) => { const a = rnd(s.length + 1), b = a + rnd(Math.min(4, s.length - a + 1)); return s.slice(0, a) + randomText(alphabet, rnd(4)) + s.slice(b); };
const textAlphabet = ['a', 'b', '\r\n', '\n', '😀', '\uFEFF', '<', '&amp;', 'あ', '\uD83D'];

contract('N10 履歴：300通りの編集列で、全Undo・全Redoが各状態を完全に復元する', w => {
  for (let k = 0; k < 300; k++) {
    const h = w.makeHistory(1000, 1e9), states = [randomText(textAlphabet, 5 + rnd(30))];
    for (let j = 0; j < 1 + rnd(12); j++) { const next = randomEdit(textAlphabet, states.at(-1)); if (h.commit(states.at(-1), next)) states.push(next); }
    let s = states.at(-1);
    for (let j = states.length - 2; j >= 0; j--) { s = h.undo(s); assert.equal(s, states[j], 'undo k=' + k); }
    for (let j = 1; j < states.length; j++) { s = h.redo(s); assert.equal(s, states[j], 'redo k=' + k); }
  }
});
contract('N11 履歴：容量の上限を超えても直前の1件は残し、件数の上限を守る', w => {
  const h = w.makeHistory(40, 200);
  h.commit('a'.repeat(50), 'b'.repeat(50)); h.commit('b'.repeat(50), 'c'.repeat(50)); h.commit('c'.repeat(100), 'd');
  assert.equal(h.state().undo, 1);
  for (let k = 0; k < 50; k++) {
    const max = 1 + rnd(25), g = w.makeHistory(max); let s = 's';
    for (let j = 0; j < 60; j++) { g.commit(s, s + j); s += j; assert.ok(g.state().undo + g.state().redo <= max); }
  }
});
contract('N12 履歴：現在の内容と一致しないUndoは拒否し、履歴を消費しない', w => {
  const h = w.makeHistory(); h.commit('a', 'b');
  assert.throws(() => h.undo('c'));
  assert.equal(h.state().undo, 1);
});
contract('N13 差分：2000通りで復元でき、サロゲートペアを分割しない', w => {
  const high = c => c >= 0xD800 && c <= 0xDBFF, low = c => c >= 0xDC00 && c <= 0xDFFF;
  for (let k = 0; k < 2000; k++) {
    const a = randomText(textAlphabet, rnd(20)), b = randomEdit(textAlphabet, a), d = w.diffRange(a, b);
    assert.equal(a.slice(0, d.start) + b.slice(d.start, d.endB) + a.slice(d.endA), b);
    assert.ok(!(d.start > 0 && high(a.charCodeAt(d.start - 1)) && low(a.charCodeAt(d.start)) && d.start < d.endA), JSON.stringify([a, b]));
  }
});
contract('N14 コード編集：改行コードがそろった資料で、入力どおりに反映し改行コードを保つ（3000通り）', w => {
  const plain = textAlphabet.filter(c => !/[\r\n]/.test(c));
  for (let k = 0; k < 3000; k++) {
    const eol = ['\n', '\r\n', '\r'][k % 3];
    const raw = randomText(plain, rnd(10)) + eol + randomText(plain, rnd(10)) + eol + randomText(plain, rnd(10));
    const edited = w.eval('normalizeText')(randomEdit([...plain, '\n'], w.eval('normalizeText')(raw))), out = w.codeCandidate(raw, edited);
    assert.equal(w.eval('normalizeText')(out), edited, JSON.stringify([raw, edited, out]));
    assert.ok(!out.replace(/\r\n|\r|\n/g, m => m === eol ? '' : 'X').includes('X'), 'EOL changed ' + JSON.stringify([raw, out]));
  }
  for (const raw of ['\uFEFFa\r\nb\r\n', 'a\rb', 'a\r\nb\nc\r', 'x']) assert.equal(w.codeCandidate(raw, w.eval('normalizeText')(raw)), raw);
});
const H = body => '<!doctype html>\n<html lang="ja"><head><meta charset="utf-8"></head><body>' + body + '</body></html>';
test('N21 出典リンクの保持と明示的な資料JS実行・再確認（#106/#108 第2段階）', async t => {
  const raw = H('<p id="p">本文</p><a href="HTTPS://example.invalid/資料?a=1&amp;b=2#項目" target="_blank">出典</a>' +
    '<a href="http://example.invalid/">参考</a><a href="#p">戻る</a><script>window.qaDocScript=1;</script>');
  t.w.validateInput(raw);
  t.w.acceptInput(raw, '出典.html');
  const doc = t.w.document;
  assert.equal(t.w.eval('trusted'), false);
  assert.equal(doc.getElementById('trusted').disabled, false);
  const preview = new t.w.DOMParser().parseFromString(doc.getElementById('preview').srcdoc, 'text/html');
  assert.equal(preview.querySelectorAll('a').length, 3);
  assert.equal(preview.querySelectorAll('a[href],script:not([nonce])').length, 0);
  // 明示的確認をキャンセルすれば安全モードのまま、承認すればJS有効化しつつa[href]は除去を維持
  let confirmMsg = '';
  t.w.confirm = m => { confirmMsg = m; return false; };
  doc.getElementById('trusted').click();
  assert.match(confirmMsg, /外部リンクを含む資料/);
  assert.equal(t.w.eval('trusted'), false);
  t.w.confirm = m => { confirmMsg = m; return true; };
  doc.getElementById('trusted').click();
  assert.equal(t.w.eval('trusted'), true);
  const trustedPreview = new t.w.DOMParser().parseFromString(doc.getElementById('preview').srcdoc, 'text/html');
  assert.equal(trustedPreview.querySelectorAll('a[href]').length, 0);
  assert.equal(trustedPreview.querySelectorAll('script:not([nonce])').length, 1);
  // 安全モードへ戻して編集・保存してもリンクと原本を保持
  doc.getElementById('safe').click();
  assert.equal(t.w.eval('trusted'), false);
  const next = t.w.patchSource(raw, t.indexOf('p'), '本文', '修正後');
  t.w.commitChange(next);
  t.w.saveDocument();
  const saved = await t.readBlob(t.downloads[0].blob);
  assert.deepEqual(saved, Buffer.from(raw.replace('本文', '修正後')));
  t.w.validateInput(saved.toString());
  // リンク除去→通常警告でJS有効化→Undoで外部リンク復元時は再確認のためJSを停止すること
  const noLinks = next.replace(/<a [^>]*href="https?:[^"]*"[^>]*>.*?<\/a>/gi, '');
  t.w.commitChange(noLinks);
  t.w.render('コード編集を反映しました。');
  assert.equal(doc.getElementById('trusted').disabled, false);
  t.w.eval('trusted = true; render();');
  assert.equal(t.w.eval('trusted'), true);
  t.w.moveHistory('undo');
  assert.equal(t.w.eval('trusted'), false);
  assert.equal(doc.getElementById('trusted').disabled, false);
  const restoredPreview = new t.w.DOMParser().parseFromString(doc.getElementById('preview').srcdoc, 'text/html');
  assert.equal(restoredPreview.querySelectorAll('a[href],script:not([nonce])').length, 0);
  assert.equal(t.w.eval('original'), raw);
  assert.equal(t.w.eval('source'), next);
  t.w.acceptInput(H('<a href="#p">戻る</a><p id="p">本文</p>'), 'local.html');
  assert.equal(doc.getElementById('trusted').disabled, false);
});
contract('N22 外部リンクの例外を通常のHTMLアンカーに限定する（#106）', w => {
  const url = 'https://example.invalid/';
  w.validateInput(H('<a href="' + url + '">出典</a>'));
  for (const href of ['//example.invalid', './doc', 'javascript:void(0)', 'data:text/html,test',
    'h&#9;ttps://example.invalid', ' https://example.invalid', 'https:///example.invalid',
    'https://user@example.invalid', 'https://example.invalid:99999', 'https://example.invalid\\x']) {
    assert.throws(() => w.validateInput(H('<a href="' + href + '">x</a>')), /URL|data:/, href);
  }
  for (const tag of ['<svg><a href="URL">x</a></svg>', '<svg><a xlink:href="URL">x</a></svg>',
    '<area href="URL">', '<a href="URL" ping="URL">x</a>', '<a href="URL" attributionsrc>x</a>',
    '<img src="URL">', '<script src="URL"></script>', '<iframe src="URL"></iframe>']) {
    assert.throws(() => w.validateInput(H(tag.replaceAll('URL', url))), /URL|特殊/, tag);
  }
});
test('N23 装飾を明示した出典リンク付き資料の部分書式・履歴・保存（#108 第1段階）', async t => {
  const link = '<a href="https://example.invalid/?a=1&amp;b=2" style="color: #123456; text-decoration: underline;">出典</a>';
  const raw = H('<p id="p">本文 説明</p>' + link);
  t.w.validateInput(raw);
  t.w.acceptInput(raw, '出典.html');
  const { next } = t.w.patchRangeFormat(raw,
    { index: t.indexOf('p'), nodeIndex: null, old: '本文 説明', from: 0, to: 2 }, [['font-weight', '700']], null);
  const expected = raw.replace('本文 説明', '<span style="font-weight: 700;">本文</span> 説明');
  assert.equal(next, expected);
  assert.equal(t.w.commitChange(next), true);
  t.w.moveHistory('undo');
  assert.equal(t.state().source, raw);
  t.w.moveHistory('redo');
  assert.equal(t.state().source, expected);
  assert.equal(t.state().original, raw);
  assert.equal(t.w.eval('trusted'), false);
  assert.equal(t.w.document.getElementById('trusted').disabled, false);
  const preview = new t.w.DOMParser().parseFromString(t.w.document.getElementById('preview').srcdoc, 'text/html');
  assert.equal(preview.querySelectorAll('a[href]').length, 0);
  assert.equal(preview.querySelector('a').textContent, '出典');
  t.w.saveDocument();
  assert.deepEqual(await t.readBlob(t.downloads[0].blob), Buffer.from(expected));
});
contract('N24 外部リンク除去以外の差分と標準リンク装飾は引き続き拒否（#108）', w => {
  const styled = '<a href="https://example.invalid/" style="color: black; text-decoration: none;">出典</a>';
  const check = (body, allowHiddenScripts = false) =>
    w.previewPreservesMarkup(w.parse(H('<p>本文</p>' + body)), { allowHiddenScripts });
  assert.equal(check(styled), true);
  assert.equal(check(styled + '<script>void 0;</script>', true), true);
  assert.equal(check(styled + '<script>void 0;</script>'), false);
  // The CSSOM integration and actual GUI operations are covered by browser case 191.
  for (const selector of ['*, *::before, *::after', 'a:hover', 'tr:nth-child(even)',
    'tr:nth-last-of-type(-2n + 5)', 'p:first-child::before', 'a:empty', ':root',
    'li:nth-child(+3)', 'li:nth-of-type(n-2)', 'p:only-of-type']) {
    assert.equal(w.linkIndependentSelector(selector), true, selector);
  }
  for (const selector of ['a[href]', 'a:link', 'a:visited', 'a:any-link', 'a:-webkit-any-link',
    'p:has(a)', 'a:not(:link)', 'a:is(:hover, :link)', 'a:focus', 'a:focus-within',
    'a:active', 'a:target', 'tr:nth-child(2n of :any-link)', 'tr:nth-child(odd of a)',
    'a::before:link', 'a::before-unknown', 'a:hovered', 'a::first-letter', 'a:h\\6f ver']) {
    assert.equal(w.linkIndependentSelector(selector), false, selector);
  }
  for (const body of [
    '<a href="https://example.invalid/">出典</a>',
    '<a href="https://example.invalid/" style="color: black">出典</a>',
    '<a href="https://example.invalid/" style="text-decoration: none">出典</a>',
    styled.replace('color: black', 'color: revert'),
    styled + '<p style="all: unset">本文</p>',
    styled + '<p style="content: attr(href)">本文</p>',
    styled + '<a href="#dest" style="color: black; text-decoration: none">内部</a>',
    styled + '<p onclick="void 0">本文</p>',
    styled + '<script type="application/json">{}</script>',
  ]) assert.equal(check(body, true), false, body);
});
contract('N15 外部参照・危険な構文を含む資料を拒否する', w => {
  const rejects = [
    [H('<p style="background:url(./asset.png)">x</p>'), /外部・相対URL/],
    [H('<style>p{background:url(file:///C:/h.png)}</style>'), /外部・相対URL/],
    [H('<style>p{background:url(blob:invalid)}</style>'), /外部・相対URL/],
    [H('<style>p{background:url(javascript:x)}</style>'), /外部・相対URL/],
    [H('<style>p{background:url("https://example.invalid/a")}</style>'), /外部・相対URL/],
    [H('<style>@import "data:text/css,p%7Bcolor:red%7D";</style>'), /@import/],
    [H('<style>p{background:\\75 rl(./a.png)}</style>'), /参照構文/],
    [H('<style>p{background:u/**/rl(./a.png)}</style>'), /参照構文/],
    [H('<style>p{background:image-set("a.png" 1x)}</style>'), /明示的なurl/],
    [H('<style>p{clip-path:url(#missing)}</style>'), /IDが一意に見つかりません/],
    [H('<noscript>x</noscript>'), /noscript/],
  ];
  for (const [s, message] of rejects) assert.throws(() => w.validateInput(s), message, s);
});
contract('N16 安全な資料は受け付ける（拒否の陽性対照）', w => {
  for (const s of [H('<p style="background:url(data:image/gif;base64,R0lGODlhAQABAAAAACw=)">x</p>'),
    H('<style>p{clip-path:url(#c)}</style><svg><clipPath id="c"></clipPath></svg><p>x</p>'), H('<p>plain</p>')]) w.validateInput(s);
});
contract('N17 容量の上限：30MiBちょうどは受け付け、1バイト超は拒否する（UTF-8）', w => {
  const limit = 30 * MiB, at = 'a'.repeat(limit);
  w.checkHtmlSize(at);
  assert.throws(() => w.checkHtmlSize(at.slice(3) + 'あ' + 'a'), /30MiB/);
  assert.equal(Buffer.byteLength(at.slice(3) + 'あ' + 'a'), limit + 1);
});

// ---------------------------------------------------------------------------
// N18-N19: Isolation declared by the page. jsdom does not enforce CSP or the
// iframe sandbox; enforcement is checked on real browsers before release
// (tests/browser-qa.cjs). Here the declarations and the message filter are fixed.

test('N18 編集画面とプレビューが宣言するCSP・サンドボックス', async t => {
  const csp = d => d.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content;
  assert.equal(csp(t.w.document), "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; frame-src about:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
  const frame = t.w.document.getElementById('preview');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  t.w.acceptInput(base, 'csp.html');
  const preview = new t.w.DOMParser().parseFromString(frame.getAttribute('srcdoc') ?? '', 'text/html');
  const session = t.w.eval('session');
  assert.ok(session);
  assert.equal(csp(preview), "default-src 'none'; script-src 'nonce-" + session + "'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
  for (const s of preview.querySelectorAll('script')) assert.equal(s.getAttribute('nonce'), session);
});

test('N19 プレビューからのメッセージは、プレビュー自身かつ現在の鍵のときだけ受け付ける', async t => {
  t.w.acceptInput(base, 'message.html');
  const frame = t.w.document.getElementById('preview'), session = t.w.eval('session');
  const send = (data, source) => t.w.dispatchEvent(new t.w.MessageEvent('message', { data, source }));
  assert.equal(t.w.eval('ready'), false);
  send({ kind: 'ready', key: session + 'x' }, frame.contentWindow);
  send({ kind: 'ready', key: session }, t.w);
  send({ kind: 'ready' }, frame.contentWindow);
  assert.equal(t.w.eval('ready'), false, 'A message with a wrong key or source was accepted');
  send({ kind: 'ready', key: session }, frame.contentWindow);
  assert.equal(t.w.eval('ready'), true, 'Positive control: the genuine message must be accepted');
});

contract('N20 改行コードが混在する資料でも、コード欄の改行を失わない（#92）', w => {
  const normalize = w.eval('normalizeText');
  // The case reproduced on real Edge and Chrome: a blank line typed right after a lone CR.
  const raw = '<!doctype html>\r\n<html lang="ja"><head><meta charset="utf-8"></head><body>\r<p>一行目</p>\r<p>二行目</p>\n</body></html>\n';
  const shown = normalize(raw), at = shown.indexOf('<body>') + '<body>'.length + 1;
  const cr = raw.indexOf('<body>') + '<body>'.length + 1;
  assert.equal(w.codeCandidate(raw, shown.slice(0, at) + '\n' + shown.slice(at)), raw.slice(0, cr) + '\r' + raw.slice(cr));
  // Deleting what separates a lone CR from a lone LF must keep both line breaks.
  assert.equal(normalize(w.codeCandidate('a\rX\nb', 'a\n\nb')), 'a\n\nb');
  // A replacement with a newline must not merge the inserted CR with the original LF.
  assert.equal(w.codeCandidate('a\rX\nb', 'a\n\n\nb'), 'a\r\r\n\nb');
  assert.equal(normalize(w.codeCandidate('a\rX\nb', 'a\n\n\nb')), 'a\n\n\nb');
  // Multiple inserted LFs must not merge inside the insertion either.
  assert.equal(w.codeCandidate('a\rXb\n', 'a\n\n\nb\n'), 'a\r\r\n\nb\n');
  assert.equal(normalize(w.codeCandidate('a\rXb\n', 'a\n\n\nb\n')), 'a\n\n\nb\n');
  const multiple = shown.slice(0, at) + '\n\n' + shown.slice(at);
  assert.equal(normalize(w.codeCandidate(raw, multiple)), multiple);
  assert.equal(w.codeCandidate(raw, multiple), raw.slice(0, cr) + '\r\n\n' + raw.slice(cr));
  // Any edit of a document that mixes CRLF, CR and LF.
  const plain = textAlphabet.filter(c => !/[\r\n]/.test(c));
  for (let k = 0; k < 3000; k++) {
    let raw = '';
    for (let j = 0; j < 1 + rnd(8); j++) raw += randomText(plain, rnd(4)) + ['\r\n', '\r', '\n'][rnd(3)];
    const edited = normalize(randomEdit([...plain, '\n', '\n'], normalize(raw)));
    assert.equal(normalize(w.codeCandidate(raw, edited)), edited, JSON.stringify([raw, edited]));
  }
});

test('N25 リアルタイム更新ONで差分ダイアログ表示中は自動反映を抑止し、閉じた後に再開する（#118）', async t => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  t.w.acceptInput(base, 'live-diff.html');
  const code = t.w.document.getElementById('code');
  const live = t.w.document.getElementById('codeLive');
  const diffDialog = t.w.document.getElementById('diffDialog');
  const diffSummary = t.w.document.getElementById('diffSummary');
  live.checked = true;
  live.dispatchEvent(new t.w.Event('change'));

  // Edit HTML source and immediately open the diff dialog before the 500ms timer fires.
  const edited = replaceOnce(base, '<p id="q">二つ目</p>', '<p id="q">二つ目（差分確認中）</p>');
  code.value = edited.replace(/\r\n?/g, '\n');
  code.dispatchEvent(new t.w.Event('input'));
  t.w.showDiff();
  assert.equal(diffDialog.hasAttribute('open'), true);
  assert.equal(diffSummary.textContent, '原本からの変更はありません。 未反映の入力は含みません。');

  // Even after the debounce window (500ms), auto-apply must stay suspended while diffDialog is open.
  await wait(650);
  assert.equal(t.state().source, base);
  assert.equal(t.w.eval('codeDirty()'), true);
  assert.equal(t.state().history.undo, 0);
  assert.equal(diffSummary.textContent, '原本からの変更はありません。 未反映の入力は含みません。');

  // Direct scheduling or applyCode while any dialog is open must also be blocked.
  t.w.scheduleCode();
  t.w.applyCode(null);
  assert.equal(t.state().source, base);
  assert.equal(t.state().history.undo, 0);

  // Closing diffDialog resumes scheduled live apply and commits the edit cleanly.
  diffDialog.close();
  assert.equal(diffDialog.hasAttribute('open'), false);
  await wait(650);
  assert.equal(t.state().source, edited);
  assert.equal(t.w.eval('codeDirty()'), false);
  assert.equal(t.state().history.undo, 1);

  // When codeLive is OFF, closing diffDialog must not auto-apply pending code edits.
  live.checked = false;
  live.dispatchEvent(new t.w.Event('change'));
  const edited2 = replaceOnce(edited, '<p id="q">二つ目（差分確認中）</p>', '<p id="q">三つ目</p>');
  code.value = edited2.replace(/\r\n?/g, '\n');
  code.dispatchEvent(new t.w.Event('input'));
  t.w.showDiff();
  assert.equal(diffDialog.hasAttribute('open'), true);
  diffDialog.close();
  await wait(650);
  assert.equal(t.state().source, edited);
  assert.equal(t.w.eval('codeDirty()'), true);
  assert.equal(t.state().history.undo, 1);
});

test('N26 差分ダイアログの範囲サマリーに「先頭から」が重複しない（#119）', async t => {
  t.w.acceptInput(base, 'diff-summary.html');
  const edited = replaceOnce(base, '<p id="q">二つ目</p>', '<p id="q">二つ目（更新）</p>');
  const expectedStart = base.indexOf('</p>\r\n</body>');
  assert.equal(t.w.commitChange(edited), true);
  t.w.showDiff();
  const diffDialog = t.w.document.getElementById('diffDialog');
  const summary = t.w.document.getElementById('diffSummary').textContent;
  assert.equal(summary, '変更を含む範囲：先頭から ' + expectedStart + ' UTF-16コード単位 / 原本 0、現在 4 UTF-16コード単位');
  assert.equal(summary.includes('（先頭から）'), false);
  diffDialog.close();

  // With an unapplied code draft, the trailing notice is appended without duplicating 「先頭から」.
  const code = t.w.document.getElementById('code');
  code.value = edited.replace(/\r\n?/g, '\n').replace('見出し', '見出し案');
  t.w.showDiff();
  const summaryWithDraft = t.w.document.getElementById('diffSummary').textContent;
  assert.equal(summaryWithDraft, '変更を含む範囲：先頭から ' + expectedStart + ' UTF-16コード単位 / 原本 0、現在 4 UTF-16コード単位（未反映の入力は含みません）');
  assert.equal(summaryWithDraft.includes('（先頭から）'), false);
  diffDialog.close();
});

// ---------------------------------------------------------------------------
// Known product bugs: kept visible, and the run fails once one is fixed so the
// mark can be removed. Each entry names its Issue. None at present (K01 was #92).
const known = [];

async function main() {
  const started = performance.now(), only = process.env.QA_CASE;
  const results = [];
  const run = async (name, body) => {
    if (only && !name.startsWith(only)) return;
    const t0 = performance.now();
    try { await body(); results.push({ name, ok: true, ms: performance.now() - t0 }); }
    catch (error) { results.push({ name, ok: false, ms: performance.now() - t0, error }); }
  };
  for (const { name, fn } of cases) {
    await run(name, async () => {
      const t = load();
      try { await fn(t); assert.deepEqual(t.errors, [], 'Uncaught page errors'); }
      finally { t.close(); }
    });
  }
  const shared = load();
  for (const { name, fn } of contracts) await run(name, async () => { fn(shared.w); assert.deepEqual(shared.errors, []); });
  for (const { name, issue, fn } of known) {
    await run(name + '（既知の不具合 ' + issue + '）', async () => {
      // Only a failed assertion counts as the bug reproducing; any other error is a broken test.
      let fixed = true;
      try { fn(shared.w); } catch (error) { if (!(error instanceof assert.AssertionError)) throw error; fixed = false; }
      assert.equal(fixed, false, 'This known bug no longer reproduces. Remove it from the known list and add a normal test.');
    });
  }
  shared.close();
  for (const r of results) {
    console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + ' (' + (r.ms / 1000).toFixed(2) + 's)');
    if (!r.ok) console.log(String(r.error?.stack || r.error).split('\n').slice(0, 8).join('\n'));
  }
  const failed = results.filter(r => !r.ok).length;
  console.log(`${results.length - failed}/${results.length} passed; Node test total: ${((performance.now() - started) / 1000).toFixed(2)}s`);
  assert.ok(results.length, 'No case matches QA_CASE');
  process.exitCode = failed ? 1 : 0;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
