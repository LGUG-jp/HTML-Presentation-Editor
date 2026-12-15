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

test('N27 テキストボックス全体の削除・入れ子要素照合・Flex/Grid置換空白と安全な拒否（#127）', async t => {
  const { w } = t;
  const bom = '\uFEFF';
  const docHtml = bom + [
    '<!doctype html>',
    '<html lang="ja"><head><meta charset="utf-8"><title>Box Delete</title></head><body>',
    '<section class="slide on">',
    '<div class="card" style="background:#eef; border:1px solid #99c; padding:12px;">',
    '  <h3>カード見出し</h3>',
    '  <!-- </div> のようなコメントに惑わされない -->',
    '  <p>本文の<strong>強調</strong>と説明</p>',
    '  <div class="sub">補足行</div>',
    '</div>',
    '<p class="abs" style="position:absolute; left:40px; top:120px; width:200px; height:60px;">自由配置の<span>文章</span></p>',
    '<p class="keep">残る段落</p>',
    '</section>',
    '</body></html>',
  ].join('\r\n');
  w.acceptInput(docHtml, 'textbox-delete.html');

  const findTarget = (src, selector) => {
    const doc = w.parse(src);
    const els = Array.from(doc.querySelectorAll('*'));
    const el = doc.querySelector(selector);
    const index = els.indexOf(el);
    return { doc, el, index, target: { index, id: String(index), tag: el.localName, kind: w.targetKind(el), old: w.targetKind(el) === 'text' ? el.textContent : null, deletableBox: w.isTextBoxDeleteStructure(el) } };
  };

  // 1. Nested div text box with comment containing </div> -> replaced with flow space, BOM/CRLF kept.
  const card = findTarget(docHtml, '.card');
  assert.equal(card.target.kind, 'box');
  assert.equal(card.target.deletableBox, true);
  assert.equal(w.objectDeleteLabel(card.target), 'テキストボックス');
  const flowSpec = { mode: 'flow', width: 320, height: 112.5, replacement: { layout: 'block', margin: ['0px', '0px', '16px', '0px'], autoWidth: true } };
  const cardPatched = w.patchObjectDeletion(docHtml, card.target, { object: true }, flowSpec);
  assert.equal(cardPatched.next.startsWith(bom), true);
  assert.equal(cardPatched.next.includes('カード見出し'), false);
  assert.equal(cardPatched.next.includes('補足行'), false);
  assert.equal(cardPatched.next.includes('data-hpe-space="1"'), true);
  assert.equal(cardPatched.next.includes('<p class="keep">残る段落</p>'), true);
  assert.equal(cardPatched.next.includes('\r\n<p class="abs"'), true);
  assert.equal(w.commitChange(cardPatched.next), true);
  assert.equal(t.state().history.undo, 1);
  w.moveHistory('undo');
  assert.equal(t.state().source, docHtml);
  w.moveHistory('redo');
  assert.equal(t.state().source, cardPatched.next);
  assert.equal(t.state().original, docHtml);
  w.saveDocument();
  assert.ok((await t.readBlob(t.downloads.at(-1).blob)).equals(Buffer.from(cardPatched.next, 'utf8')));

  // 2. Absolute partially-formatted p text box -> deleted without spacer.
  const abs = findTarget(cardPatched.next, '.abs');
  assert.equal(abs.target.kind, 'block');
  assert.equal(abs.target.deletableBox, true);
  assert.equal(w.objectDeleteLabel(abs.target), '文章');
  const absPatched = w.patchObjectDeletion(cardPatched.next, abs.target, { object: true }, null);
  assert.equal(absPatched.insertion, undefined);
  assert.equal(absPatched.next.includes('自由配置の'), false);
  assert.equal(absPatched.next.includes('<p class="keep">残る段落</p>'), true);

  // 3. Flex and Grid replacement spaceSpec round-trip & tamper rejection.
  const flexSpec = {
    mode: 'flow', width: 240, height: 96,
    replacement: { layout: 'block', margin: ['0px', '0px', '0px', '0px'], autoWidth: true, flex: '1 1 0%', order: '2', alignSelf: 'stretch' },
  };
  const gridSpec = {
    mode: 'flow', width: 300, height: 80,
    replacement: { layout: 'block', margin: ['0px', '0px', '0px', '0px'], autoWidth: true, order: '-1', alignSelf: 'start', justifySelf: 'center', gridColumn: '1 / span 2', gridRow: '2 / 3' },
  };
  const scratchDoc = w.parse('<!doctype html><html><body></body></html>');
  for (const spec of [flowSpec, flexSpec, gridSpec]) {
    const sp = w.createSpace(scratchDoc, spec);
    assert.deepEqual(JSON.parse(JSON.stringify(w.spaceSpec(sp))), spec);
  }
  const tamperedStyles = [
    w.spaceStyle(flexSpec).replace('flex: 1 1 0%;', 'flex: -1 1 0%;'),
    w.spaceStyle(flexSpec).replace('flex: 1 1 0%;', 'flex: 1 1 calc(10px);'),
    w.spaceStyle(flexSpec).replace('order: 2;', 'order: 0;'),
    w.spaceStyle(flexSpec).replace('align-self: stretch;', 'align-self: unsafe center;'),
    w.spaceStyle(gridSpec).replace('grid-column: 1 / span 2;', 'grid-column: auto / auto;'),
    w.spaceStyle(gridSpec).replace('grid-column: 1 / span 2;', 'grid-column: main / 2;'),
    w.spaceStyle(gridSpec).replace('grid-row: 2 / 3;', 'grid-row: span 0 / auto;'),
    w.spaceStyle({ mode: 'flow', width: 50, height: 20, replacement: { layout: 'inline-block', margin: ['0px', '0px', '0px', '0px'], align: 'baseline', autoWidth: false } }) + ' flex: 1 1 0%;',
  ];
  for (const bad of tamperedStyles) {
    const sp = scratchDoc.createElement('span');
    sp.setAttribute('data-hpe-space', '1');
    sp.setAttribute('aria-hidden', 'true');
    sp.setAttribute('style', bad);
    assert.equal(w.spaceSpec(sp), null, 'Tampered replacement space must be rejected: ' + bad);
  }

  // 4. Rejections: .slide/.page, media/table/link/hr containers, deep nested divs, forbidden attrs, paused script, omitted close tag.
  const rejectHtmls = [
    ['<!doctype html><html><body><div class="slide"><p>A</p></div></body></html>', '.slide'],
    ['<!doctype html><html><body><div class="box"><img src="data:image/png;base64,iVBORw0KGgo=" alt="a"><p>A</p></div></body></html>', '.box'],
    ['<!doctype html><html><body><div class="box"><table><tr><td>A</td></tr></table></div></body></html>', '.box'],
    ['<!doctype html><html><body><div class="box"><p><a href="https://example.com/">リンク</a></p></div></body></html>', '.box'],
    ['<!doctype html><html><body><div class="box"><hr><p>A</p></div></body></html>', '.box'],
    ['<!doctype html><html><body><div class="box"><div><div>深い入れ子</div></div></div></body></html>', '.box'],
    ['<!doctype html><html><body><div class="box"><div><p>A</p><p>B</p></div></div></body></html>', '.box'],
    ['<!doctype html><html><body><div id="named" class="box"><p>A</p></div></body></html>', '#named'],
    ['<!doctype html><html><body><div class="box"><p id="inner">A</p></div></body></html>', '.box'],
    ['<!doctype html><html><body><div class="box"><p data-ref="1">A</p></div></body></html>', '.box'],
    ['<!doctype html><html><body><div class="box"><p>A</p></div><script>window.x=1</script></body></html>', '.box'],
  ];
  for (const [badHtml, selector] of rejectHtmls) {
    const found = findTarget(badHtml, selector);
    assert.throws(() => w.objectDeletionTarget(badHtml, found.target), /削除できません|削除を中止しました/, 'Should reject: ' + badHtml);
  }
  // Omitted closing tag must fail safe end-tag verification.
  const omitted = '<!doctype html><html><body><p class="open">前<p class="next">後</p></body></html>';
  const openP = findTarget(omitted, '.open');
  assert.throws(() => w.patchObjectDeletion(omitted, openP.target, { object: true }, flowSpec), /終了位置|HTML構造が変化/);
});

test('N28 テキストボックスの文章全消去・寸法保持スタイル・再入力と安全な拒否（#127）', async t => {
  const { w } = t;
  const bom = '\uFEFF';
  const docHtml = bom + [
    '<!doctype html>',
    '<html lang="ja"><head><meta charset="utf-8"><title>Empty Box</title></head><body>',
    '<div class="card" style="background:#eef; padding:12px; min-height:10px">元の文章 &amp; 確認</div>',
    '<p class="abs" style="position:absolute; left:40px; top:120px; width:200px; height:80px;">自由配置</p>',
    '<div class="raw">素のボックス</div>',
    '<table><tr><td class="cell">セル</td></tr></table>',
    '<p class="mix">前半<span>装飾</span>後半</p>',
    '</body></html>',
  ].join('\r\n');
  w.acceptInput(docHtml, 'empty-textbox.html');

  const getTarget = (src, selector) => {
    const doc = w.parse(src);
    const els = Array.from(doc.querySelectorAll('*'));
    const el = doc.querySelector(selector);
    const index = els.indexOf(el);
    const kind = w.selectionKind(el);
    return {
      index, id: String(index), tag: el.localName, kind,
      old: kind === 'text' ? el.textContent : null,
      emptyText: kind === 'box' && w.isEmptyTextBoxElement(el),
      emptyTextValue: kind === 'box' && w.isEmptyTextBoxElement(el) ? el.textContent : null,
    };
  };

  // 1. Clear with preservePairs (replaces existing min-height, adds min-width, leaves no dummy chars/space attr).
  const card = getTarget(docHtml, '.card');
  const cleared = w.patchEmptyText(docHtml, card, '', [['min-height', '48px'], ['min-width', '120px']]);
  assert.equal(cleared.next.startsWith(bom), true);
  assert.equal(cleared.emptyText.styleChanged, true);
  assert.equal(cleared.emptyText.previousStyle, 'background:#eef; padding:12px; min-height:10px');
  assert.equal(cleared.next.includes('元の文章'), false);
  assert.equal(cleared.next.includes('&nbsp;'), false);
  assert.equal(cleared.next.includes('\u00a0'), false);
  assert.equal(cleared.next.includes('data-hpe-space'), false);
  assert.equal((cleared.next.match(/min-height:/g) || []).length, 1);
  assert.equal(cleared.next.includes('min-height: 48px;'), true);
  assert.equal(cleared.next.includes('min-width: 120px;'), true);
  const emptyCard = getTarget(cleared.next, '.card');
  assert.equal(emptyCard.kind, 'box');
  assert.equal(emptyCard.emptyText, true);
  assert.equal(emptyCard.emptyTextValue, '');
  assert.equal(w.commitChange(cleared.next), true);
  w.moveHistory('undo');
  assert.equal(t.state().source, docHtml);
  w.moveHistory('redo');
  assert.equal(t.state().source, cleared.next);
  assert.equal(t.state().original, docHtml);
  w.saveDocument();
  assert.ok((await t.readBlob(t.downloads.at(-1).blob)).equals(Buffer.from(cleared.next, 'utf8')));

  // 2. Update empty box to whitespace-only ("   ") and then refill with special characters.
  const spaced = w.patchEmptyText(cleared.next, emptyCard, '   ', null);
  assert.equal(spaced.emptyText.styleChanged, false);
  const spaceCard = getTarget(spaced.next, '.card');
  assert.equal(spaceCard.kind, 'box');
  assert.equal(spaceCard.emptyText, true);
  assert.equal(spaceCard.emptyTextValue, '   ');

  const refilled = w.patchFillEmptyText(spaced.next, spaceCard, '再入力 <A & B>\n2行目');
  assert.equal(refilled.next.includes('再入力 &lt;A &amp; B&gt;\n2行目'), true);
  const filledCard = getTarget(refilled.next, '.card');
  assert.equal(filledCard.kind, 'text');
  assert.equal(filledCard.old, '再入力 <A & B>\n2行目');
  assert.equal(w.commitChange(refilled.next), true);
  w.moveHistory('undo');
  assert.equal(t.state().source, cleared.next);
  w.moveHistory('redo');
  assert.equal(t.state().source, refilled.next);

  // 3. Clear element without style attribute -> adds style attribute when preservePairs given, and works without preservePairs.
  const abs = getTarget(docHtml, '.abs');
  const clearedAbs = w.patchEmptyText(docHtml, abs, '  ', null);
  assert.equal(clearedAbs.emptyText.styleChanged, false);
  assert.equal(getTarget(clearedAbs.next, '.abs').kind, 'box');
  const rawBox = getTarget(docHtml, '.raw');
  const clearedRaw = w.patchEmptyText(docHtml, rawBox, '', [['min-height', '24px']]);
  assert.equal(clearedRaw.next.includes('<div class="raw" style="min-height: 24px;"></div>'), true);

  // 4. Rejections: NUL, blank in patchSource/patchFragment, table cell, .slide, bad preservePairs, complex inline CSS, omitted closing tag.
  assert.throws(() => w.patchEmptyText(docHtml, card, ' \0 ', null), /NUL/);
  assert.throws(() => w.patchFillEmptyText(cleared.next, emptyCard, 'abc\0def'), /NUL/);
  assert.throws(() => w.patchSource(docHtml, card.index, card.old, 'abc\0def'), /NUL/);
  assert.throws(() => w.patchSource(docHtml, card.index, card.old, '   '), /空の文章/);
  const mix = getTarget(docHtml, '.mix');
  assert.throws(() => w.patchFragment(docHtml, mix.index, 0, '前半', '   '), /空の文章/);
  assert.throws(() => w.patchFragment(docHtml, mix.index, 0, '前半', 'a\0b'), /NUL/);
  const cell = getTarget(docHtml, '.cell');
  assert.throws(() => w.patchEmptyText(docHtml, cell, '', null), /未対応/);
  const slideHtml = '<!doctype html><html><body><div class="slide">直書き</div></body></html>';
  const slideTarget = getTarget(slideHtml, '.slide');
  assert.throws(() => w.patchEmptyText(slideHtml, slideTarget, '', null), /未対応/);
  assert.throws(() => w.patchEmptyText(docHtml, card, '', [['color', 'red']]), /寸法を保持するスタイル/);
  assert.throws(() => w.patchEmptyText(docHtml, card, '', [['min-height', '-1px']]), /寸法を保持するスタイル/);
  assert.throws(() => w.patchEmptyText(docHtml, card, '', [['min-height', '10px'], ['min-height', '20px']]), /寸法を保持するスタイル/);
  const importantHtml = '<!doctype html><html><body><div class="c" style="background:#eef !important">本文</div></body></html>';
  assert.throws(() => w.patchEmptyText(importantHtml, getTarget(importantHtml, '.c'), '', [['min-height', '24px']]), /複雑なインラインCSS/);
  const omitted = '<!doctype html><html><body><p class="open">前<p class="next">後</p></body></html>';
  assert.throws(() => w.patchEmptyText(omitted, getTarget(omitted, '.open'), '', null), /終了タグ/);
});

contract('N31 リンクを含む文章は表示文字だけを置換し、同じ語・属性・タグを保つ（#143）', w => {
  const raw = H('<p>同じ<strong>同じ</strong>同じ<a title="同じ" href="#end">同じ</a></p>');
  const doc = w.parse(raw), elements = Array.from(doc.querySelectorAll('*'));
  const p = elements.indexOf(doc.querySelector('p')), a = elements.indexOf(doc.querySelector('a'));
  assert.equal(w.patchFragment(raw, p, 2, '同じ', '後'), raw.replace('</strong>同じ', '</strong>後'));
  assert.equal(w.patchFragment(raw, a, 0, '同じ', '<&>'), raw.replace('同じ</a>', '&lt;&amp;&gt;</a>'));
  assert.throws(() => w.patchFragment(raw, a, 0, '別', '後'), /元ソース/);
  assert.throws(() => w.patchFragment(raw, a, 0, '同じ', ''), /空の文章/);
  assert.throws(() => w.patchFragment(raw, p, 1, '同じ', '後'), /元ソース/);
  for (const body of ['<p>前<a href="#end"><em>同じ</em></a></p>', '<form><p>前<a href="#end">同じ</a></p></form>']) {
    assert.equal(w.fragmentIndexes(w.parse(H(body)).querySelector('a')).length, 0);
  }
});

contract('N29 スライド認識・拡張ルール判定・ページ削除制限（#129）', w => {
  const parseDoc = markup => w.parse(markup);

  // 1. Legacy .slide.on
  const legacyDoc = parseDoc('<!doctype html><html><head><style>.slide{display:none}.slide.on{display:block}</style></head><body><section class="slide on"><h1>1</h1></section><section class="slide"><h2>2</h2></section></body></html>');
  const legacyRoots = w.staticSlideRoots(legacyDoc);
  assert.equal(legacyRoots.pages.length, 2);
  assert.equal(legacyRoots.legacy, true);
  assert.equal(legacyRoots.className, 'slide');
  assert.equal(legacyRoots.tag, 'section');
  assert.equal(w.staticSlideRoots(legacyDoc, true).pages.length, 2);

  // 2. Issue #129 reproduction: 10 section.slide under main#deck (JS-stopped flow)
  const deck10 = '<!doctype html><html><head><style>.slide{width:1440px;height:810px}.slide+.slide{margin-top:18px}.slide[aria-hidden=true]{display:none}html.play .slide[aria-hidden=false]{display:block}</style></head><body><div class="viewport"><main id="deck">' +
    Array.from({ length: 10 }, (_, i) => '<section id="s' + (i + 1) + '" class="slide" aria-roledescription="スライド" aria-label="' + (i + 1) + ' / 10"><h1>ページ' + (i + 1) + '</h1></section>').join('') +
    '</main></div></body></html>';
  const deckDoc = parseDoc(deck10);
  const deckRoots = w.staticSlideRoots(deckDoc);
  assert.equal(deckRoots.pages.length, 10);
  assert.equal(deckRoots.ariaInitial, null);
  const deckPlan = w.staticPagePlan(deckDoc, 'data-hpe-test');
  assert.equal(deckPlan.count, 10);
  assert.equal(deckDoc.querySelectorAll('[data-hpe-test-page]').length, 10);

  // 3. Initial aria-hidden deck
  const ariaDoc = parseDoc('<!doctype html><html><head><style>.slide[aria-hidden="true"]{display:none}</style></head><body><main><section class="slide" aria-hidden="false"><h1>1</h1></section><section class="slide" aria-hidden="true"><h2>2</h2></section><section class="slide" aria-hidden="true"><h2>3</h2></section></main></body></html>');
  const ariaRoots = w.staticSlideRoots(ariaDoc);
  assert.equal(ariaRoots.pages.length, 3);
  assert.equal(ariaRoots.ariaInitial, 0);

  // 4. .slide.active and .page flow
  const activeDoc = parseDoc('<!doctype html><html><head><style>.slide{display:none}.slide.active{display:flex}</style></head><body><section class="slide"><h1>1</h1></section><section class="slide active"><h2>2</h2></section></body></html>');
  const activeRoots = w.staticSlideRoots(activeDoc);
  assert.equal(activeRoots.activeIndex, 1);

  const pageDoc = parseDoc('<!doctype html><html><body><section class="page"><h1>1</h1></section><section class="page"><h2>2</h2></section></body></html>');
  const pageRoots = w.staticSlideRoots(pageDoc);
  assert.equal(pageRoots.className, 'page');
  assert.equal(pageRoots.pages.length, 2);
  assert.equal(pageRoots.legacy, false);
  assert.equal(w.staticSlideRoots(pageDoc, true), null);

  // 4b. aria-hidden descendant/related rules vs general UI rules (#129 P2-02)
  const ariaUiDom = new JSDOM('<!doctype html><html><head><style>.slide[aria-hidden="true"]{display:none}.ui-hidden[aria-hidden="true"]{display:none}</style></head><body><section class="slide" aria-hidden="false"><p>1</p><span class="ui-hidden" aria-hidden="true">u</span></section><section class="slide" aria-hidden="true"><p>2</p></section></body></html>');
  try {
    const ariaUiDoc = ariaUiDom.window.document;
    const ariaUiPlan = w.staticPagePlan(ariaUiDoc, 'data-hpe-test');
    assert.equal(w.findExtendedPageRule(ariaUiDoc, ariaUiPlan, w.findStaticPageRule)?.mode, 'aria-hidden');
  } finally { ariaUiDom.window.close(); }

  const ariaDescDom = new JSDOM('<!doctype html><html><head><style>.slide[aria-hidden="true"]{display:none}[aria-hidden="true"] p{display:none}</style></head><body><section class="slide" aria-hidden="false"><p>1</p></section><section class="slide" aria-hidden="true"><p>2</p></section></body></html>');
  try {
    const ariaDescDoc = ariaDescDom.window.document;
    const ariaDescPlan = w.staticPagePlan(ariaDescDoc, 'data-hpe-test');
    assert.equal(w.findExtendedPageRule(ariaDescDoc, ariaDescPlan, w.findStaticPageRule), null);
  } finally { ariaDescDom.window.close(); }

  const ariaPseudoDom = new JSDOM('<!doctype html><html><head><style>.slide[aria-hidden="true"]{display:none}[aria-hidden="true"] p::before{content:"x"}</style></head><body><section class="slide" aria-hidden="false"><p>1</p></section><section class="slide" aria-hidden="true"><p>2</p></section></body></html>');
  try {
    const ariaPseudoDoc = ariaPseudoDom.window.document;
    const ariaPseudoPlan = w.staticPagePlan(ariaPseudoDoc, 'data-hpe-test');
    assert.equal(w.findExtendedPageRule(ariaPseudoDoc, ariaPseudoPlan, w.findStaticPageRule), null);
  } finally { ariaPseudoDom.window.close(); }

  const ariaUiPseudoDom = new JSDOM('<!doctype html><html><head><style>.slide[aria-hidden="true"]{display:none}.ui-hidden[aria-hidden="true"]::before{content:"u"}</style></head><body><section class="slide" aria-hidden="false"><p>1</p><span class="ui-hidden" aria-hidden="true">u</span></section><section class="slide" aria-hidden="true"><p>2</p></section></body></html>');
  try {
    const ariaUiPseudoDoc = ariaUiPseudoDom.window.document;
    const ariaUiPseudoPlan = w.staticPagePlan(ariaUiPseudoDoc, 'data-hpe-test');
    assert.equal(w.findExtendedPageRule(ariaUiPseudoDoc, ariaUiPseudoPlan, w.findStaticPageRule)?.mode, 'aria-hidden');
  } finally { ariaUiPseudoDom.window.close(); }

  // 5. Rejections: nested slides, hidden attribute, duplicate ids, mixed tags, plain web page
  assert.equal(w.staticSlideRoots(parseDoc('<!doctype html><html><body><section class="slide"><section class="slide">nested</section></section></body></html>')), null);
  assert.equal(w.staticSlideRoots(parseDoc('<!doctype html><html><body><section class="slide">1</section><section class="slide" hidden>2</section></body></html>')), null);
  assert.equal(w.staticSlideRoots(parseDoc('<!doctype html><html><body><section id="dup" class="slide">1</section><section id="dup" class="slide">2</section></body></html>')), null);
  assert.equal(w.staticSlideRoots(parseDoc('<!doctype html><html><body><section class="slide">1</section><div class="slide">2</div></body></html>')), null);
  assert.equal(w.staticSlideRoots(parseDoc('<!doctype html><html><body><section><h1>普通のページ1</h1></section><section><h2>普通のページ2</h2></section></body></html>')), null);
});

// ---------------------------------------------------------------------------
// N30: #135/#136/#137 regressions (directEdit text-box-fit status, zero-space
// status overwrite after completion, and flex replaced-image resize)
test('N30 直接編集枠超過時のステータス更新・空白0件メッセージ非上書き・Flex内画像の幅縮小（#135/#136/#137）', async t => {
  // 1. #135: text-box-fit reject during active directEdit updates #status from 「部分更新中」
  const fixedDoc = doc('<div id="box" style="width:200px;height:40px;overflow:hidden">短い文</div>');
  t.w.acceptInput(fixedDoc, 'fixed.html');
  t.w.eval(`
    ready = true;
    const idx = all(parse(source)).findIndex(e => e.id === 'box');
    const token = 'tok135';
    directEdit = { index: idx, awaiting: true, text: '短い文', style: null };
    pending = { token, timer: null, direct: directEdit };
    $('status').textContent = '部分更新中';
    handlePendingPatchMessage({ kind: 'reject', token, reason: 'text-box-fit' });
  `);
  assert.equal(t.status(), 'テキストが枠に収まりません。文章を短くしてください。');
  assert.equal(t.w.eval('directEdit.awaiting'), false);

  // 2. #136: initial space-count: 0 after startPreview(msg) preserves completion message,
  // while subsequent 0-count / spaceShowToggle / showPage still shows zero-space notice
  t.w.acceptInput(base, 'space.html');
  t.w.eval(`
    showSpaces = true;
    startPreview(source, '画像を反映しました。');
    $('status').textContent = readyMessage;
    applySpaceCount(0);
  `);
  assert.equal(t.status(), '画像を反映しました。');
  // Subsequent zero-space update (e.g. scroll) still displays notice
  t.w.eval('applySpaceCount(0);');
  assert.equal(t.status(), '表示範囲内に空白がありません。');
  // Non-zero clears notice
  t.w.eval('applySpaceCount(2);');
  assert.equal(t.status(), '');
  // Turning spaceShowToggle ON resets preserveReadyStatusForZeroSpace so 0-count notifies immediately
  t.w.eval(`
    showSpaces = false;
    startPreview(source, '保存しました。');
    $('status').textContent = readyMessage;
    $('spaceShowToggle').disabled = false;
    $('spaceShowToggle').onclick();
    applySpaceCount(0);
  `);
  assert.equal(t.status(), '表示範囲内に空白がありません。');

  // 3. #137: imageFlexState resolves align-self:auto against parent align-items, and commitImage applies only needed flex overrides
  const flexCase = (parentCss, itemCss, rawBasis) => JSON.parse(JSON.stringify(t.w.imageFlexState(parentCss, itemCss, rawBasis)));
  // Flex default (parent align-items: normal, item align-self: auto) -> flexed & stretch (original #137 case)
  assert.deepEqual(flexCase({ display: 'flex', alignItems: 'normal' }, { flexGrow: '1', flexBasis: '26px', alignSelf: 'auto' }, '26px'), { flexed: true, stretch: true });
  // Flex parent align-items: center, item align-self: auto -> flexed only, preserves centering
  assert.deepEqual(flexCase({ display: 'flex', alignItems: 'center' }, { flexGrow: '1', flexBasis: '26px', alignSelf: 'auto' }, '26px'), { flexed: true, stretch: false });
  // Flex parent align-items: center, item align-self: normal -> normal stretches in flex
  assert.deepEqual(flexCase({ display: 'flex', alignItems: 'center' }, { flexGrow: '1', flexBasis: '26px', alignSelf: 'normal' }, '26px'), { flexed: true, stretch: true });
  // Flex parent align-items: stretch, item class align-self: center -> flexed only, preserves class align-self
  assert.deepEqual(flexCase({ display: 'flex', alignItems: 'stretch' }, { flexGrow: '1', flexBasis: '26px', alignSelf: 'center' }, '26px'), { flexed: true, stretch: false });
  // Grid parent with stale flex: 1 1 26px -> non-flex
  assert.deepEqual(flexCase({ display: 'grid', alignItems: 'center' }, { flexGrow: '1', flexBasis: '26px', alignSelf: 'auto' }, '26px'), { flexed: false, stretch: false });
  // Block parent -> non-flex
  assert.deepEqual(flexCase({ display: 'block', alignItems: 'normal' }, { flexGrow: '0', flexBasis: 'auto', alignSelf: 'auto' }, 'auto'), { flexed: false, stretch: false });

  assert.equal(JSON.stringify(t.w.validImageFlex({ flexed: true, stretch: false })), JSON.stringify({ flexed: true, stretch: false }));
  assert.equal(t.w.validImageFlex(null), null);
  assert.equal(t.w.validImageFlex([]), null);
  assert.equal(t.w.validImageFlex({ flexed: 'yes', stretch: true }), null);

  const flexImgDoc = doc(
    '<style>.centered{flex:1 1 26px;align-self:center}</style>' +
    '<div style="display:flex;height:130px">' +
    '<img id="f1" alt="a" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="flex:1 1 26px;width:440px;height:130px">' +
    '<img id="f2" class="centered" alt="b" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="width:440px;height:130px">' +
    '<img id="fn" alt="n" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="flex:1 1 26px;align-self:normal;width:440px;height:130px">' +
    '</div>' +
    '<div style="display:grid;align-items:center;height:130px">' +
    '<img id="g1" alt="g" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="flex:1 1 26px;width:440px;height:130px">' +
    '</div>' +
    '<div>' +
    '<img id="nf" alt="c" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="width:440px;height:130px">' +
    '</div>'
  );
  t.w.acceptInput(flexImgDoc, 'flex.html');
  const runCommitImage = (id, flex) => t.w.eval(`(() => {
    ready = true;
    const parsed = parse(source), elements = all(parsed);
    const idx = elements.findIndex(e => e.id === ${JSON.stringify(id)});
    const el = elements[idx];
    selected = { id: String(idx), index: idx, kind: 'image', tag: el.localName, source, range: locateStartTag(source, parsed, idx, el), flex: ${JSON.stringify(flex)} };
    commitImage(null, 'width', '120px');
    const next = pending.next;
    clearTimeout(pending.timer);
    pending = null;
    return all(parse(next)).find(e => e.id === ${JSON.stringify(id)}).getAttribute('style');
  })()`);

  // f1: flex item with stretch -> adds flex-grow:0, flex-shrink:0, flex-basis:auto, align-self:flex-start
  const f1Style = runCommitImage('f1', flexCase({ display: 'flex', alignItems: 'normal' }, { flexGrow: '1', flexBasis: '26px', alignSelf: 'auto' }, '26px'));
  assert.match(f1Style, /width:\s*120px/i);
  assert.match(f1Style, /flex-grow:\s*0/i);
  assert.match(f1Style, /flex-shrink:\s*0/i);
  assert.match(f1Style, /flex-basis:\s*auto/i);
  assert.match(f1Style, /align-self:\s*flex-start/i);

  // f2: flex item with CSS-class align-self: center -> resets flex-grow/shrink/basis, does NOT overwrite align-self
  const f2Style = runCommitImage('f2', flexCase({ display: 'flex', alignItems: 'stretch' }, { flexGrow: '1', flexBasis: '26px', alignSelf: 'center' }, '26px'));
  assert.match(f2Style, /width:\s*120px/i);
  assert.match(f2Style, /flex-grow:\s*0/i);
  assert.match(f2Style, /flex-basis:\s*auto/i);
  assert.doesNotMatch(f2Style, /align-self:\s*flex-start/i);

  // fn: flex item with align-self: normal -> normal acts like stretch in flex, so overwritten to flex-start (both via flex & fallback)
  const fnStyle = runCommitImage('fn', flexCase({ display: 'flex', alignItems: 'center' }, { flexGrow: '1', flexBasis: '26px', alignSelf: 'normal' }, '26px'));
  assert.match(fnStyle, /align-self:\s*flex-start/i);
  const fnFallbackStyle = runCommitImage('fn', null);
  assert.match(fnFallbackStyle, /align-self:\s*flex-start/i);

  // g1: grid item with stale flex: 1 1 26px -> preview reports non-flex, so flex/align-self are NOT added
  const g1Style = runCommitImage('g1', flexCase({ display: 'grid', alignItems: 'center' }, { flexGrow: '1', flexBasis: '26px', alignSelf: 'auto' }, '26px'));
  assert.match(g1Style, /width:\s*120px/i);
  assert.doesNotMatch(g1Style, /flex-grow|flex-shrink|flex-basis|align-self/i);

  // nf: block-container non-flex image -> flex properties are NOT added
  const nfStyle = runCommitImage('nf', flexCase({ display: 'block', alignItems: 'normal' }, { flexGrow: '0', flexBasis: 'auto', alignSelf: 'auto' }, 'auto'));
  assert.match(nfStyle, /width:\s*120px/i);
  assert.doesNotMatch(nfStyle, /flex-grow|flex-shrink|flex-basis|align-self/i);

  // flex container with non-flexed regular image (e.g. .slide.on { display:flex; flex-direction:column }, Case 93) -> align-self is NOT added
  const flexRegularStyle = runCommitImage('nf', flexCase({ display: 'flex', alignItems: 'normal' }, { flexGrow: '0', flexBasis: 'auto', alignSelf: 'auto' }, 'auto'));
  assert.match(flexRegularStyle, /width:\s*120px/i);
  assert.doesNotMatch(flexRegularStyle, /flex-grow|flex-shrink|flex-basis|align-self/i);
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
