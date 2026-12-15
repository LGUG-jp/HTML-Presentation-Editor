const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const HTML_LIMIT = 30 * 1024 * 1024;
const qaFont=require('node:fs').readFileSync(require('node:path').join(__dirname,'fixtures','Ahem.ttf')).toString('base64');
const qaFontCss='@font-face{font-family:QA;src:url(data:font/ttf;base64,'+qaFont+')}body{font-family:QA}';
const root = path.resolve(__dirname, '..');
const app = process.env.QA_APP || path.join(root, 'html-presentation-editor.html');
const fixture = path.join(__dirname, 'fixtures', 'ui-regression.html');
// The editor's former start-up sample. Cases that were written against it open it first (same bytes, same name).
const legacySample = path.join(__dirname, 'fixtures', 'startup-legacy.html');
const scrollFixture = path.join(__dirname, 'fixtures', 'scroll-regression.html');
const interactionFixture = path.join(__dirname, 'fixtures', 'preview-interaction-demo.html');
const channel = process.argv[2] || 'chrome';
const captures = process.env.QA_SCREENSHOTS;
const smoke = process.env.QA_CASE === 'smoke';
const cases = [];
const test = (name, run) => cases.push({ name, run });
const clipboardTest = (name, run, { fullOnly = false } = {}) => {
  cases.push({ name, run, usesClipboard: true, fullOnly });
};
const html = (body) => '<!doctype html>\n<html lang="ja"><head><meta charset="utf-8"></head><body>' + body + '</body></html>';
const source = (p) => p.locator('#source').textContent();
const field = (p, id) => p.locator('#' + id);
const insertionMenus = {
  addParagraph: 'addTextMenuButton',
  textPlacementPick: 'addTextMenuButton',
  imageInsertPick: 'addImageMenuButton',
  imagePlacementPick: 'addImageMenuButton',
};
const inspectorApplyIds=new Set(['styleApply','imageApply','spaceApply','textBoxApply','tableApply','tableSizeApply','tableBorderApply']);
const inspectorClearIds=new Set(['styleClear','imageClear','spaceClear','textBoxClear','tableClear','tableSizeClear','tableBorderClear']);
const inspectorDeleteIds=new Set(['textDelete','imageDelete','spaceDelete','lineDelete']);
function inspectorProxyId(id){
  return inspectorApplyIds.has(id)?'inspectorApply':inspectorClearIds.has(id)?'inspectorClear':inspectorDeleteIds.has(id)?'inspectorDelete':null;
}
async function openSelectionPath(page){
  if(!(await field(page,'selectionPath').isVisible()))await field(page,'selectionPathToggle').click();
}
async function showSpaceMarks(page) {
  const toggle=field(page,'spaceShowToggle');
  if(await toggle.getAttribute('aria-pressed')!=='true')await toggle.click();
}
async function click(page, id) {
  if(id==='spaceSelectNext')await showSpaceMarks(page);
  if(['directTextApply','directTextCancel'].includes(id)&&
     await field(page,'directTextDialog').isVisible()&&!(await field(page,id).isVisible())){
    return page.keyboard.press(id==='directTextApply'?'Control+Enter':'Escape');
  }
  const proxy=inspectorProxyId(id);
  if(proxy){
    const button=field(page,proxy);
    await until(async()=>assert.equal(await button.getAttribute('data-target'),id));
    return button.click();
  }
  const target = field(page, id);
  if (insertionMenus[id] && !(await target.isVisible())) await field(page, insertionMenus[id]).click();
  // The preview is an out-of-process iframe (sandboxed srcdoc). Right after a
  // layout change or showModal(), the browser can still route input by its old
  // hit-test data, so a click on host UI where the preview is or just was can
  // reach the preview instead (#90: cases 53/103/177 paste dialog, 81 code box).
  // Confirm the pointer reaches the target in the host document first.
  await target.waitFor();
  return clickStableNavigation(page,target,id);
}
async function clickStableNavigation(page,target,id){
  await target.scrollIntoViewIfNeeded();
  // Reopening a document can change the slide rail, auto-fit zoom and stage
  // geometry asynchronously. A single :hover check can reflect an old frame.
  // Wait for a stable hit target before a single real mouse press/release.
  const snapshot = () => target.evaluate(el => {
    const rect = node => {
      const r = node.getBoundingClientRect();
      return [r.x, r.y, r.width, r.height];
    };
    const button = rect(el), x = button[0] + button[2] / 2, y = button[1] + button[3] / 2;
    const hit = document.elementFromPoint(x, y);
    const blocker=hit?.closest('#slideRail,#inspector,#stage,#codePanel,#slideFoldRail')||hit;
    return { button, stage: rect(document.getElementById('stage')),
      preview: rect(document.getElementById('preview')),
      enabled: !el.disabled && el.getAttribute('aria-disabled')!=='true', hit: hit === el || el.contains(hit), hovered: el.matches(':hover'),
      hitTarget: blocker ? blocker.localName+(blocker.id?'#'+blocker.id:'') : null, x, y };
  });
  const paint = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await until(async () => {
    const before = await snapshot();
    assert.ok(before.enabled && before.hit && before.button[2] > 0 && before.button[3] > 0,
      id + ' is not a reachable button: ' + JSON.stringify(before));
    await page.mouse.move(before.x, before.y);
    await paint();
    const after = await snapshot();
    assert.deepEqual(after.button, before.button, id + ' moved during layout');
    assert.deepEqual(after.stage, before.stage, 'Stage moved during layout');
    assert.deepEqual(after.preview, before.preview, 'Preview moved during layout');
    assert.ok(after.enabled && after.hit && after.hovered, 'Pointer did not reach ' + id + ': ' + JSON.stringify(after));
  });
  // Do not send a second pointer move with mouse.click: it could target a
  // different layer. Never retry the actual click or skip the page assertion.
  await page.mouse.down();
  await page.mouse.up();
}
// Issue #11: "原本に戻す" moved into the toolbar's "その他" menu. Open the menu first, then press it.
const clickReset = async (p) => { if (await field(p, 'moreMenu').isHidden()) await click(p, 'moreButton'); await click(p, 'reset'); };
const preview = (p) => p.frameLocator('#preview');
const frame = async (p) => (await field(p, 'preview').elementHandle()).contentFrame();
const renderSource = (p) => field(p, 'preview').getAttribute('srcdoc');
const status = (p, id, pattern) => until(async () => assert.match(await field(p, id).innerText(), pattern));
const ready = (p) => until(async () => assert.doesNotMatch(await field(p, 'status').innerText(), /^プレビュー準備中$|^$/));
const history = (p, undo, redo) => status(p, 'editState', new RegExp('元に戻す ' + undo + '件 / やり直す ' + redo + '件'));

async function until(check, timeout = 4500) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() >= end) throw error;
      await delay(35);
    }
  }
}

async function screenshot(page, name) {
  if (captures) {
    await fs.mkdir(captures, { recursive: true });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({
      path: path.join(captures, name + '.png'),
      fullPage: page.viewportSize().width <= 800,
    });
  }
}

// A ready message comes from the document bridge, not the browser compositor.
 // For successful loads, also wait for the host viewport and zoom to settle.
async function settledLoad(page) {
  await ready(page);
  const snapshot=()=>page.evaluate(()=>{
    const frame=document.getElementById('preview'),stage=document.getElementById('stage');
    const rect=el=>{const r=el.getBoundingClientRect();return [r.x,r.y,r.width,r.height]};
    return {session,ready:ready&&!pageRequest&&!pending,frame:rect(frame),stage:rect(stage),zoom};
  });
  await until(async()=>{
    const before=await snapshot();
    assert.ok(before.ready&&before.session&&before.frame[2]>0&&before.frame[3]>0,JSON.stringify(before));
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.deepEqual(await snapshot(),before,'Preview layout changed after ready');
  });
}
async function openFile(page, file = fixture, expectOpen = true, fileNameTimeout) {
  const chooser = page.waitForEvent('filechooser');
  await click(page, await field(page,'startup').isVisible() ? 'startupDrop' : 'open');
  await (await chooser).setFiles(file);
  if (expectOpen) {
    const name = typeof file === 'string' ? path.basename(file) : file.name;
    if (fileNameTimeout === undefined) {
      await until(async () => assert.equal(await field(page, 'fileName').innerText(), name));
    } else {
      const deadline = Date.now() + fileNameTimeout;
      await until(async () => assert.equal(await field(page, 'fileName').innerText({
        timeout: Math.max(1, deadline - Date.now())
      }), name), fileNameTimeout);
    }
    await settledLoad(page);
  }
}

function loadPayload(page, name, buffer, expectOpen = true, fileNameTimeout) {
  return openFile(page, { name, mimeType: 'text/html', buffer: Buffer.from(buffer) }, expectOpen, fileNameTimeout);
}

// The explicitly opened sample is named sample.html, so the legacy copy gets its own name: openFile() waits for the
// shown file name to change, which would otherwise pass before the legacy sample is loaded.
async function openLegacySample(page) {
  const text = await fs.readFile(legacySample, 'utf8');
  await loadPayload(page, 'startup-legacy.html', text);
  await until(async () => assert.equal(await source(page), text));
}

async function paste(page, content) {
  await click(page, 'paste');
  await field(page, 'pasteSource').fill(content);
  await click(page, 'pasteLoad');
  assert.equal(await field(page, 'pasteDialog').isVisible(), false, 'Paste was not accepted: ' + await field(page, 'pasteError').innerText());
  await settledLoad(page);
}

async function pick(page, selector, expected) {
  const target = preview(page).locator(selector);
  await target.scrollIntoViewIfNeeded();
  await target.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await target.click();
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), expected));
}

// Click actual rendered text (not an injected span) using a real pointer event.
async function fragmentPosition(page, selector, nodeIndex, line=0) {
  const target=preview(page).locator(selector);
  await target.scrollIntoViewIfNeeded();
  const position=await target.evaluate((el,{nodeIndex,line})=>{
    const node=el.childNodes[nodeIndex];
    if(node?.nodeType!==3)throw Error('Expected a text node');
    const range=document.createRange();range.selectNodeContents(node);
    const rects=Array.from(range.getClientRects()).filter(r=>r.width>0&&r.height>0);
    const r=rects[line],b=el.getBoundingClientRect();
    if(!r)throw Error('Missing text rectangle');
    return {x:r.left-b.left-el.clientLeft+r.width/2,y:r.top-b.top-el.clientTop+r.height/2};
  },{nodeIndex,line});
  return { target, position };
}
async function clickFragment(page, selector, nodeIndex, line=0) {
  const { target, position } = await fragmentPosition(page, selector, nodeIndex, line);
  await target.click({ position });
}
async function pickFragment(page,selector,nodeIndex,value,line=0){
  await clickFragment(page,selector,nodeIndex,line);
  await status(page,'selKindText',/文章の一部分/);
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.old ?? null),value));
}
async function clickParagraphBlank(target) {
  await target.scrollIntoViewIfNeeded();
  const position = await target.evaluate(el => {
    const box = el.getBoundingClientRect();
    const x = el.clientWidth - 5, y = el.clientHeight / 2;
    const clientX = box.left + el.clientLeft + x, clientY = box.top + el.clientTop + y;
    const range = document.createRange();
    range.selectNodeContents(el);
    const overContent = Array.from(range.getClientRects()).some(r =>
      clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom);
    if (overContent || document.elementFromPoint(clientX, clientY) !== el) throw Error('Expected blank paragraph area');
    return { x, y };
  });
  await target.click({ position });
}

// Text editing happens on the document itself: Enter opens the direct
// editor for the current selection, Ctrl+Enter commits it as one history.
async function manualText(page, text) {
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const dialog = field(page, 'directTextDialog');
  await dialog.waitFor({ state: 'visible' });
  await field(page, 'directTextValue').fill(text);
  await page.keyboard.press('Control+Enter');
  await dialog.waitFor({ state: 'hidden' });
  await status(page, 'status', /^反映しました。/);
}

function answer(page, accept, pattern, type = 'confirm') {
  return new Promise((resolve, reject) => page.once('dialog', async (dialog) => {
    try {
      await (accept ? dialog.accept() : dialog.dismiss());
      assert.equal(dialog.type(), type);
      assert.match(dialog.message(), pattern);
      resolve();
    } catch (error) {
      reject(error);
    }
  }));
}

async function trusted(page) {
  await Promise.all([answer(page, true, /信頼できる資料/), click(page, 'trusted')]);
  await ready(page);
  await status(page, 'mode', /実行中/);
}

async function interaction(page, mode) {
  const id=mode==='operate'?'interactionOperate':'interactionEdit';
  await click(page,id);
  await until(async()=>assert.equal(await field(page,id).getAttribute('aria-pressed'),'true'));
}

async function download(page, name) {
  const event = page.waitForEvent('download');
  await click(page, 'save');
  const result = await event;
  assert.equal(result.suggestedFilename(), name);
  return fs.readFile(await result.path());
}

const design = {
  fontSize: '28', fontColor: '#aa2040', bgColor: '#ffeedd', fontWeight: 'bold',
  fontStyle: 'italic', underline: 'underline', textAlign: 'center', lineHeight: '1.5',
  opacity: '80', borderRadius: '6',
};
const formatFields = new Set(['fontWeight', 'fontStyle', 'underline', 'textAlign']);
const formatToggleOn = {fontWeight:'bold',fontStyle:'italic',underline:'underline'};
const formatChoice = (page, id, value) => field(page, id + 'Seg').locator('button[data-value="' + (formatToggleOn[id]||value) + '"]');
// Open a native disclosure only when the intended controls are folded.
async function openDetails(page, id) {
  if ((await field(page, id).getAttribute('open')) === null) await field(page, id).locator('summary').click();
}
const openTableBorder = (page) => openDetails(page, 'tableBorderPanel');
async function openTextBoxLayout(page) {
  await field(page, 'textBoxPanel').waitFor({ state: 'visible' });
  await openDetails(page, 'textBoxLayout');
}
async function fillDesign(page, values) {
  for (const [id, value] of Object.entries(values)) {
    if (formatFields.has(id)) {
      const button=formatChoice(page,id,value);
      if(formatToggleOn[id]){
        const pressed=String(value===formatToggleOn[id]);
        for(let attempt=0;attempt<2&&await button.getAttribute('aria-pressed')!==pressed;attempt++)await button.click();
        assert.equal(await button.getAttribute('aria-pressed'),pressed);
      }else await button.click();
    }
    else if (id === 'opacity') await field(page, 'opacitySlider').fill(value);
    else await field(page, id).fill(value);
  }
}


test('175 オフラインヘルプ・未反映入力と選択・履歴の維持', async page => {
  const raw=html('<p id="help-target">ヘルプの確認</p>');
  await paste(page,raw);
  await pick(page,'#help-target','ヘルプの確認');
  // The unapplied draft is a panel setting now; text itself edits in place.
  await fillDesign(page,{fontSize:'24'});
  const selected=await field(page,'selKindText').innerText();
  const editState=await field(page,'editState').innerText();
  const rendered=await renderSource(page);
  await click(page,'helpOpen');
  const dialog=page.getByRole('dialog',{name:'ヘルプ・使い方',exact:true});
  assert.equal(await dialog.isVisible(),true);
  assert.equal(await dialog.getByRole('heading',{name:'基本の使い方'}).count(),1);
  assert.equal(await dialog.getByRole('heading',{name:'対応範囲と利用上の注意'}).count(),1);
  assert.match(await dialog.innerText(),/任意の複雑なHTMLへの完全対応を保証するものではありません/);
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Delete');
  assert.equal(await source(page),raw);
  assert.equal(await renderSource(page),rendered);
  await page.keyboard.press('Escape');
  await until(async()=>assert.equal(await dialog.isVisible(),false));
  await until(async()=>assert.equal(await field(page,'helpOpen').evaluate(el=>el===document.activeElement),true));
  assert.equal(await field(page,'fontSize').inputValue(),'24');
  assert.equal(await field(page,'selKindText').innerText(),selected);
  assert.equal(await field(page,'editState').innerText(),editState);
  await click(page,'helpOpen');
  await click(page,'helpClose');
  await until(async()=>assert.equal(await dialog.isVisible(),false));
  assert.equal(await field(page,'fontSize').inputValue(),'24');
  await click(page,'styleClear');
  await manualText(page,'未反映の文章');
  assert.equal(await source(page),raw.replace('ヘルプの確認','未反映の文章'));
  await history(page,1,0);
  await pick(page,'#help-target','未反映の文章');
  const edited=await source(page);
  await click(page,'helpOpen');
  let downloaded=false;
  const onDownload=()=>{downloaded=true};
  page.on('download',onDownload);
  try{
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Control+s');
    await delay(200);
    assert.equal(downloaded,false);
    assert.equal(await source(page),edited);
    await history(page,1,0);
  }finally{page.off('download',onDownload)}
  await click(page,'helpClose');
  await until(async()=>assert.equal(await dialog.isVisible(),false));
  await click(page,'undo');
  await until(async()=>assert.equal(await source(page),raw));
  await history(page,0,1);
});

test('01 初期画面・ファイル選択・ドラッグ＆ドロップ', async (page) => {
  assert.equal(await field(page, 'preview').getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await field(page,'startup').isVisible(),true);
  assert.equal(await field(page,'preview').isVisible(),false);
  assert.equal(await field(page,'preview').getAttribute('srcdoc'),null);
  assert.equal(await source(page),'');
  assert.equal(await field(page,'save').isDisabled(),true);
  assert.equal(await field(page,'startupLimits').innerText(),'対応形式：HTML（推奨20 MiB以下）');
  assert.equal(await field(page,'startupChoose').count(),0);
  assert.equal(await field(page,'startupNotice').isVisible(),true);
  assert.match(await field(page,'startupNotice').innerText(),/元のHTML資料の構造をできる限り維持するため、一部の編集操作に制限を設けています。/);
  assert.match(await field(page,'startupNotice').innerText(),/HTML資料の作り方によっては、正しく表示・編集できない場合があります。/);
  await screenshot(page,'01-initial');
  const chooser=page.waitForEvent('filechooser');
  await field(page,'startupDrop').focus();
  await page.keyboard.press('Enter');
  await (await chooser).setFiles([]);
  assert.equal(await field(page,'startup').isVisible(),true);
  await loadPayload(page,'wrong.pdf','not HTML',false);
  await status(page,'status',/HTMLファイルを選択/);
  await loadPayload(page,'invalid.html',Buffer.from([0xff]),false);
  await status(page,'status',/読み込みできません/);
  await loadPayload(page,'external.html',html('<img src="https://example.invalid/a.png">'),false);
  await status(page,'status',/外部・相対URL/);
  assert.equal(await field(page,'startup').isVisible(),true);
  assert.equal(await source(page),'');
  await openFile(page);
  assert.equal(await field(page,'startup').isVisible(),false);
  for(const id of ['textAssistToggle','textAssistCard','value','live','apply'])assert.equal(await field(page,id).count(),0,id+' must not exist');
  const raw = await fs.readFile(fixture, 'utf8');
  assert.equal(await source(page), raw);
  assert.equal(await preview(page).locator('section.page').count(), 3);
  await screenshot(page, '02-file-loaded');
  const dropped = html('<h1>ドロップした資料</h1>');
  const transfer = await page.evaluateHandle((content) => {
    const data = new DataTransfer();
    data.items.add(new File([content], 'dropped.htm', { type: 'text/html' }));
    return data;
  }, dropped);
  await field(page, 'drop').dispatchEvent('dragover', { dataTransfer: transfer });
  assert.match(await field(page, 'drop').getAttribute('class'), /over/);
  await field(page, 'drop').dispatchEvent('drop', { dataTransfer: transfer });
  await transfer.dispose();
  await status(page, 'fileName', /^dropped.htm$/);
  assert.equal(await source(page), dropped);
  assert.equal(await preview(page).locator('h1').innerText(), 'ドロップした資料');
  assert.equal(await field(page, 'drop').getAttribute('class'), '');
});

test('02 HTML貼り付け・Markdownフェンス・履歴初期化', async (page) => {
  const raw = html('<p>貼り付けた文章</p>');
  await click(page, 'paste');
  await field(page, 'pasteSource').fill(raw);
  await screenshot(page, '03-paste');
  await click(page, 'pasteLoad');
  await status(page, 'fileName', /^pasted.html$/);
  assert.equal(await source(page), raw);
  await pick(page, 'p', '貼り付けた文章');
  await manualText(page, '編集した文章');
  await history(page, 1, 0);
  await Promise.all([answer(page, true, /破棄/), paste(page, '  ```HTML\n' + raw + '\n```\n')]);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  assert.equal(await field(page, 'codeLive').isChecked(), false);
  const saved = await download(page, 'pasted_編集済.html');
  assert.deepEqual(saved, Buffer.from(raw));
});

test('03 文章手動編集・装飾と特殊文字・差分・原本復元', async (page) => {
  await openFile(page);
  const raw = await source(page);
  await click(page, 'diff');
  await status(page, 'diffBefore', /^変更なし$/);
  await click(page, 'diffClose');
  await clickParagraphBlank(preview(page).locator('section:first-child p').nth(1));
  await status(page, 'status', /直接編集できません/);
  await pick(page, 'h1', '業務改善');
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const dialog = field(page, 'directTextDialog');
  await dialog.waitFor({ state: 'visible' });
  await field(page, 'directTextValue').fill('業務改善 & <試作> 😀');
  await delay(480);
  assert.equal(await source(page), raw);
  assert.equal(await preview(page).locator('h1').innerText(), '業務改善');
  await screenshot(page, '04-text-edit');
  await page.keyboard.press('Control+Enter');
  await dialog.waitFor({ state: 'hidden' });
  await status(page, 'status', /^反映しました。/);
  const edited = raw.replace('<h1>業務改善</h1>', '<h1>業務改善 &amp; &lt;試作&gt; 😀</h1>');
  assert.equal(await source(page), edited);
  assert.equal(await preview(page).locator('h1').innerText(), '業務改善 & <試作> 😀');
  assert.equal(await preview(page).locator('section:first-child p').first().innerText(), '業務改善');
  assert.equal(await preview(page).locator('strong').innerText(), '文章');
  // An unconfirmed draft never reaches the diff: cancel it, then compare.
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'visible' });
  await field(page, 'directTextValue').fill('未反映の追加文');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await source(page), edited);
  await history(page, 1, 0);
  await click(page, 'diff');
  assert.match(await field(page, 'diffAfter').locator('mark').innerText(), /&amp; &lt;試作&gt;/);
  assert.doesNotMatch(await field(page, 'diffAfter').innerText(), /未反映の追加文/);
  await screenshot(page, '07-diff');
  await click(page, 'diffClose');
  await Promise.all([answer(page, true, /原本に戻しますか/), clickReset(page)]);
  await ready(page);
  assert.equal(await source(page), raw);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), edited);
});

test('04 確定時のみ反映・IMEイベント・1セッション1履歴', async (page) => {
  await openLegacySample(page);
  const raw = await source(page);
  await pick(page, 'h1', '業務改善');
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const dialog = field(page, 'directTextDialog'), value = field(page, 'directTextValue');
  await dialog.waitFor({ state: 'visible' });
  await value.dispatchEvent('compositionstart');
  await value.fill('にほんご');
  await delay(520);
  assert.equal(await source(page), raw);
  assert.equal(await field(page, 'directTextApply').isDisabled(), true);
  await value.fill('日本語');
  await value.dispatchEvent('compositionend', { data: '日本語' });
  // No live update: composition end alone must not touch the document.
  await delay(520);
  assert.equal(await source(page), raw);
  assert.equal(await preview(page).locator('h1').innerText(), '業務改善');
  await value.fill('日本語の編集');
  await page.keyboard.press('Control+Enter');
  await dialog.waitFor({ state: 'hidden' });
  await until(async () => assert.equal(await preview(page).locator('h1').innerText(), '日本語の編集'));
  await history(page, 1, 0);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), raw);
  await history(page, 0, 1);
  await click(page, 'redo');
  await ready(page);
  assert.equal(await preview(page).locator('h1').innerText(), '日本語の編集');
  await click(page, 'undo');
  await ready(page);
  await pick(page, 'h1', '業務改善');
  await manualText(page, '別の変更');
  await history(page, 1, 0);
});

test('05 実ブラウザの入力経路で日本語を合成・確定', async (page) => {
  await openLegacySample(page);
  const raw = await source(page);
  await pick(page, 'h1', '業務改善');
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const dialog = field(page, 'directTextDialog');
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await field(page, 'directTextValue').evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press('ControlOrMeta+A');
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.imeSetComposition', { text: 'にほんご', selectionStart: 4, selectionEnd: 4 });
    assert.equal(await field(page, 'directTextValue').inputValue(), 'にほんご');
    await delay(520);
    assert.equal(await source(page), raw);
    assert.equal(await field(page, 'directTextApply').isDisabled(), true);
    await cdp.send('Input.insertText', { text: '日本語' });
    // Composition commit alone does not apply; explicit confirm does.
    await delay(520);
    assert.equal(await source(page), raw);
    await page.keyboard.press('Control+Enter');
    await dialog.waitFor({ state: 'hidden' });
    await until(async () => assert.equal(await preview(page).locator('h1').innerText(), '日本語'));
    await history(page, 1, 0);
  } finally {
    await cdp.detach();
  }
});

test('06 Undo/Redoの縦・横・入れ子スクロールと新規読込', async (page) => {
  await openFile(page, scrollFixture);
  await pick(page, '#edit', 'スクロール位置を保つ');
  await manualText(page, '最初の編集');
  await manualText(page, '二回目の編集');
  async function position() {
    return (await frame(page)).evaluate(() => {
      const inner = document.getElementById('scroller');
      return [window.scrollY, inner.scrollLeft, inner.scrollTop];
    });
  }
  await (await frame(page)).evaluate(() => window.scrollTo(0, 810));
  const box = await preview(page).locator('#scroller').boundingBox();
  await page.mouse.move(box.x + 80, box.y + 50);
  await page.mouse.wheel(140, 190);
  await until(async () => assert.deepEqual(await position(), [810, 140, 190]));
  // The bridge reports scroll asynchronously on the following animation frame.
  await (await frame(page)).evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  for (const [action, text] of [['undo', '最初の編集'], ['undo', 'スクロール位置を保つ'], ['redo', '最初の編集'], ['redo', '二回目の編集']]) {
    await click(page, action);
    await ready(page);
    assert.equal(await preview(page).locator('#edit').innerText(), text);
    assert.deepEqual(await position(), [810, 140, 190]);
  }
  await Promise.all([answer(page, true, /破棄/), openFile(page, scrollFixture)]);
  await until(async () => assert.deepEqual(await position(), [0, 0, 0]));
});

test('07 レイアウトが縮む場合のスクロール復元', async (page) => {
  await openFile(page, scrollFixture);
  await field(page, 'codePanel').locator('summary').click();
  const code = field(page, 'code');
  await code.fill((await code.inputValue()).replace('min-height:2600px', 'min-height:4200px'));
  await click(page, 'codeApply');
  await ready(page);
  const f = await frame(page);
  await f.evaluate(() => window.scrollTo(0, 3500));
  await until(async () => assert.ok(await f.evaluate(() => window.scrollY > 2500)));
  await f.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await click(page, 'undo');
  await ready(page);
  const position = await (await frame(page)).evaluate(() => ({
    y: scrollY, max: document.scrollingElement.scrollHeight - innerHeight,
  }));
  assert.ok(position.max > 0 && position.max < 2500);
  assert.equal(position.y, position.max);
});

test('08 10種類のデザイン編集・既存CSS維持・デザイン履歴', async (page) => {
  await openFile(page);
  const raw = await source(page);
  await pick(page, '#styled', '編集対象');
  const before = await renderSource(page);
  await fillDesign(page, design);
  await screenshot(page, '05-design-edit');
  assert.equal(await field(page, 'code').evaluate((el) => el.readOnly), true);
  await click(page, 'styleApply');
  await until(async () => assert.notEqual(await source(page), raw));
  const expectedStyle = 'padding: 4px; color: #334155; font-size: 28px; color: #aa2040; background-color: #ffeedd; font-weight: bold; font-style: italic; text-decoration-line: underline; text-align: center; line-height: 1.5; opacity: 0.8; border-radius: 6px;';
  const edited = raw.replace('style="padding: 4px; color: #334155"', 'style="' + expectedStyle + '"');
  assert.equal(await source(page), edited);
  assert.equal(await renderSource(page), before);
  const computed = await preview(page).locator('#styled').evaluate((el) => {
    const style = getComputedStyle(el);
    return [style.fontSize, style.color, style.backgroundColor, style.fontWeight, style.fontStyle,
      style.textDecorationLine, style.textAlign, style.lineHeight, style.opacity, style.borderRadius, style.padding];
  });
  assert.deepEqual(computed, ['28px', 'rgb(170, 32, 64)', 'rgb(255, 238, 221)', '700', 'italic', 'underline', 'center', '42px', '0.8', '6px', '4px']);
  assert.match(await field(page, 'styleStatus').innerText(), /デザインを反映しました/);
  const scrollY = async () => (await frame(page)).evaluate(() => window.scrollY);
  // A taller preview may already show the target without scrolling; set a known position explicitly.
  await (await frame(page)).evaluate(() => new Promise((resolve) => {
    window.scrollTo(0, 240);
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
  const y = await scrollY();
  assert.ok(y > 0);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), raw);
  assert.equal(await scrollY(), y);
  await click(page, 'redo');
  await ready(page);
  assert.equal(await source(page), edited);
  assert.equal(await scrollY(), y);
  assert.equal(await preview(page).locator('#styled').getAttribute('style'), expectedStyle);
});

test('09 デザインの入力エラー・複雑CSS拒否・優先指定の警告', async (page) => {
  await openFile(page);
  const raw = await source(page);
  await pick(page, '#complex', '複雑CSS（拒否確認）');
  await fillDesign(page, { fontSize: '24' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /複雑なインラインCSS/);
  assert.equal(await source(page), raw);
  await click(page, 'styleClear');
  await pick(page, '#styled', '編集対象');
  await fillDesign(page, { fontColor: '#abc' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /#RRGGBB/);
  await screenshot(page, '11-design-error');
  await click(page, 'styleClear');
  await fillDesign(page, { lineHeight: '5.1' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /範囲外/);
  assert.equal(await source(page), raw);
  await click(page, 'styleClear');
  await history(page, 0, 0);
  await paste(page, html('<style>p{color:green!important;font-weight:normal!important;line-height:3!important}</style><p>優先指定</p>'));
  await pick(page, 'p', '優先指定');
  for (const [id, property, input, actual] of [
    ['fontColor', 'color', '#aa2040', 'rgb(0, 128, 0)'],
    ['fontWeight', 'font-weight', 'bold', '400'],
    ['lineHeight', 'line-height', '1.5', '48px'],
  ]) {
    await fillDesign(page, { [id]: input });
    await click(page, 'styleApply');
    await status(page, 'styleStatus', /既存CSS・継承・演出/);
    assert.ok((await source(page)).includes(property + ': ' + input + ';'));
    assert.equal(await preview(page).locator('p').evaluate((el, key) => getComputedStyle(el).getPropertyValue(key), property), actual);
  }
});

test('10 CSSアニメーション・資料JS・再読み込みなしの部分編集', async (page) => {
  await openLegacySample(page);
  await preview(page).locator('#tick').click();
  assert.match(await preview(page).locator('#tick').innerText(), /: 0$/);
  await trusted(page);
  await interaction(page,'operate');
  await preview(page).locator('#tick').click();
  await preview(page).locator('#next').click();
  await interaction(page,'edit');
  assert.match(await preview(page).locator('#tick').innerText(), /: 1$/);
  assert.equal(await preview(page).locator('#slide2').isVisible(), true);
  await pick(page, '#slide2 p', '第2ページ');
  const before = await renderSource(page);
  const f = await frame(page);
  await f.evaluate(() => { window.qaAnimation = document.querySelector('#spinner').getAnimations()[0]; });
  const time = await f.evaluate(() => window.qaAnimation.currentTime);
  await manualText(page, '第2ページを編集');
  await fillDesign(page, { fontColor: '#225588' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  assert.equal(await renderSource(page), before);
  assert.equal(await preview(page).locator('#slide2 p').innerText(), '第2ページを編集');
  assert.match(await preview(page).locator('#tick').innerText(), /: 1$/);
  await until(async () => assert.equal(await f.evaluate((start) => {
    const current = document.querySelector('#spinner').getAnimations()[0];
    return current === window.qaAnimation && current.currentTime > start;
  }, time), true));
  await field(page, 'codePanel').locator('summary').click();
  const code = field(page, 'code');
  await code.fill((await code.inputValue()).replace('第2ページを編集', 'コードで変更'));
  await click(page, 'codeApply');
  await ready(page);
  await status(page, 'mode', /JS停止/);
  assert.match(await preview(page).locator('#tick').innerText(), /: 0$/);
});

test('11 コード選択連携・検索・手動反映・取り消し', async (page) => {
  await openFile(page);
  await pick(page, 'h1', '業務改善');
  await click(page, 'showCode');
  const code = field(page, 'code');
  const selection = () => code.evaluate((el) => [el.selectionStart, el.selectionEnd, el.value.slice(el.selectionStart, el.selectionEnd)]);
  const first = await selection();
  assert.equal(first[2], '業務改善');
  await field(page, 'codeSearch').fill('業務改善');
  await click(page, 'findNext');
  assert.ok((await selection())[0] > first[0]);
  await click(page, 'findPrev');
  assert.deepEqual(await selection(), first);
  await field(page, 'codeSearch').press('Enter');
  assert.ok((await selection())[0] > first[0]);
  await field(page, 'codeSearch').press('Shift+Enter');
  assert.deepEqual(await selection(), first);
  await screenshot(page, '06-code-editor');
  const raw = await source(page);
  await code.fill((await code.inputValue()).replace('業務改善', 'コードから編集'));
  await preview(page).locator('section:first-child p').first().click();
  await status(page, 'status', /コードを反映またはクリアして/);
  await click(page, 'codeDiscard');
  assert.equal(await source(page), raw);
  const changed = (await code.inputValue()).replace('業務改善', '反映したコード');
  await code.fill(changed);
  await click(page, 'codeApply');
  await ready(page);
  assert.equal(await preview(page).locator('h1').innerText(), '反映したコード');
  await history(page, 1, 0);
});

test('12 コードの自動反映・IME待機・履歴集約・不正コード拒否', async (page) => {
  await openLegacySample(page);
  await field(page, 'codePanel').locator('summary').click();
  const code = field(page, 'code');
  const raw = await source(page);
  await field(page, 'codeLive').check();
  await code.dispatchEvent('compositionstart');
  await code.fill(raw.replace('<h1>業務改善', '<h1>にほんご'));
  await delay(600);
  assert.equal(await source(page), raw);
  await code.fill(raw.replace('<h1>業務改善', '<h1>日本語'));
  await code.dispatchEvent('compositionend', { data: '日本語' });
  await until(async () => assert.equal(await preview(page).locator('h1').innerText(), '日本語'));
  await code.fill(raw.replace('<h1>業務改善', '<h1>日本語の続き'));
  await until(async () => assert.equal(await preview(page).locator('h1').innerText(), '日本語の続き'));
  await history(page, 1, 0);
  const edited = await source(page);
  const invalid = edited.replace('</body>', '<img src="https://example.invalid/test.png"></body>');
  await code.fill(invalid);
  await status(page, 'codeStatus', /反映できません.*外部/);
  assert.equal(await source(page), edited);
  assert.equal(await code.inputValue(), invalid.replace(/\r\n?/g, '\n'));
  await click(page, 'codeDiscard');
  await history(page, 1, 0);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), raw);
});

clipboardTest('13 クリップボードの自動コピーと拒否時の選択', async (page) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await field(page, 'codePanel').locator('summary').click();
  await click(page, 'copyCode');
  await status(page, 'codeStatus', /確定済みHTMLをコピーしました/);
  // Windows clipboard text uses platform line endings.
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copied.replaceAll('\r\n', '\n'), await source(page));
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException('test fixture', 'NotAllowedError'); };
  });
  await click(page, 'copyCode');
  await status(page, 'codeStatus', /Ctrl\+C/);
  const selected = await field(page, 'code').evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd));
  assert.equal(selected, await source(page));
});

test('14 文章・デザイン・コードの未反映入力とキャンセル', async (page) => {
  await openLegacySample(page);
  await pick(page, 'h1', '業務改善');
  const raw = await source(page);
  const downloads = [];
  page.on('download', (event) => downloads.push(event));
  // The text draft lives in the modal direct editor: saving is suppressed and
  // no other operation can discard it; only confirm or cancel ends the edit.
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const dialog = field(page, 'directTextDialog');
  await dialog.waitFor({ state: 'visible' });
  await field(page, 'directTextValue').fill('文章ドラフト');
  assert.equal(await field(page, 'save').isDisabled(), true);
  await page.keyboard.press('Control+s');
  await status(page, 'directTextError', /確定またはキャンセル/);
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await field(page, 'directTextValue').inputValue(), '文章ドラフト');
  assert.equal(await source(page), raw);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  assert.equal(await page.evaluate(() => selected?.old ?? null), '業務改善');
  await fillDesign(page, { fontSize: '24' });
  await click(page, 'save');
  await status(page, 'status', /未反映の入力/);
  await Promise.all([answer(page, false, /まだ反映していない/), click(page, 'trusted')]);
  assert.equal(await field(page, 'fontSize').inputValue(), '24');
  await click(page, 'styleClear');
  await field(page, 'codePanel').locator('summary').click();
  await field(page, 'code').fill(raw.replace('業務改善', 'コードドラフト'));
  await click(page, 'save');
  await status(page, 'status', /未反映の入力/);
  await Promise.all([answer(page, false, /原本に戻しますか/), clickReset(page)]);
  assert.match(await field(page, 'code').inputValue(), /コードドラフト/);
  assert.equal(await source(page), raw);
  assert.equal(downloads.length, 0);
});

test('15 貼り付け取消と未確定入力・コードのリアルタイム更新再開', async (page) => {
  await openLegacySample(page);
  await pick(page, 'h1', '業務改善');
  const raw = await source(page);
  // Text has no delayed apply: cancelling the edit and the paste dialog
  // must not let a stray timer commit anything afterwards.
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const dialog = field(page, 'directTextDialog');
  await dialog.waitFor({ state: 'visible' });
  await field(page, 'directTextValue').fill('貼り付け取消後の本文');
  await delay(480);
  assert.equal(await source(page), raw);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await click(page, 'paste');
  await delay(480);
  assert.equal(await source(page), raw);
  await click(page, 'pasteCancel');
  await delay(480);
  assert.equal(await source(page), raw);
  assert.equal(await preview(page).locator('h1').innerText(), '業務改善');
  await manualText(page, '貼り付け取消後の本文');
  await field(page, 'codePanel').locator('summary').click();
  await field(page, 'codeLive').check();
  const text = await source(page);
  await field(page, 'code').fill(text.replace('貼り付け取消後の本文', '貼り付け取消後のコード'));
  await click(page, 'paste');
  await delay(560);
  assert.equal(await source(page), text);
  await page.keyboard.press('Escape');
  await until(async () => assert.equal(await preview(page).locator('h1').innerText(), '貼り付け取消後のコード'));
});

test('16 無効入力・外部参照拒否・埋め込み画像', async (page) => {
  const raw = await source(page);
  await click(page, 'paste');
  await field(page, 'pasteSource').fill('<p>断片です</p>');
  await click(page, 'pasteLoad');
  await status(page, 'pasteError', /自己完結したHTML資料/);
  await field(page, 'pasteSource').fill(html('<script src="https://example.invalid/slide.js"></script>'));
  await click(page, 'pasteLoad');
  await status(page, 'pasteError', /外部・相対URL/);
  await screenshot(page, '10-input-warning');
  await click(page, 'pasteCancel');
  await loadPayload(page, 'external.html', html('<img src="./slide.png">'), false);
  await status(page, 'status', /外部・相対URL/);
  await loadPayload(page, 'external-css.html', html('<style>p{background:url(image.png)}</style>'), false);
  await status(page, 'status', /CSSのURL参照/);
  await loadPayload(page, 'invalid.html', Buffer.from([0xff, 0x00]), false);
  await status(page, 'status', /読み込みできません/);
  await loadPayload(page, 'too-large.html', Buffer.alloc(HTML_LIMIT + 1, 65), false);
  await status(page, 'status', /上限は30MiB/);
  assert.equal(await source(page), raw);
  const data = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  await loadPayload(page, 'embedded.html', html('<img src="' + data + '" alt="埋め込み画像">'));
  await until(async () => assert.equal(await preview(page).locator('img').evaluate((img) => img.naturalWidth), 1));
});

test('17 保存・再読込・BOMとCRLF・原本のバイト維持', async (page, tmp) => {
  const body = (await fs.readFile(fixture, 'utf8')).replace(/\r?\n/g, '\r\n');
  const bytes = Buffer.from('\uFEFF' + body);
  const originalPath = path.join(tmp, 'encoding.html');
  await fs.writeFile(originalPath, bytes);
  await openFile(page, originalPath);
  const identical = await download(page, 'encoding_編集済.html');
  assert.deepEqual(identical, bytes);
  await pick(page, 'h1', '業務改善');
  await manualText(page, '保存した見出し');
  await fillDesign(page, { fontSize: '26' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  await field(page, 'codePanel').locator('summary').click();
  const code = field(page, 'code');
  await code.fill((await code.inputValue()).replace('</title>', '（確認）</title>\n<!-- 保存検証 -->'));
  await click(page, 'codeApply');
  await ready(page);
  const result = await download(page, 'encoding_編集済.html');
  const expected = '\uFEFF' + body
    .replace('<h1>業務改善</h1>', '<h1 style="font-size: 26px;">保存した見出し</h1>')
    .replace('</title>', '（確認）</title>\r\n<!-- 保存検証 -->');
  assert.deepEqual(result, Buffer.from(expected));
  assert.deepEqual(await fs.readFile(originalPath), bytes);
  assert.doesNotMatch(result.toString(), /data-hpe-|Content-Security-Policy|scroll-position/);
  const savedPath = path.join(tmp, 'encoding_編集済.html');
  await fs.writeFile(savedPath, result);
  const standalone = await page.context().newPage();
  try {
    await standalone.goto(pathToFileURL(savedPath).href);
    assert.equal(await standalone.locator('h1').innerText(), '保存した見出し');
    await standalone.locator('#counter').click();
    assert.match(await standalone.locator('#counter').innerText(), /: 1$/);
  } finally {
    await standalone.close();
  }
  await Promise.all([answer(page, true, /破棄/), openFile(page, savedPath)]);
  await status(page, 'fileName', /^encoding_編集済.html$/);
  assert.equal(await source(page), expected);
  await history(page, 0, 0);
  assert.equal(await preview(page).locator('h1').evaluate((el) => getComputedStyle(el).fontSize), '26px');
});

test('18 動的複製要素と編集時の対象変化を拒否', async (page) => {
  const sample = html('<p id="item">元の文章</p><button id="clone">複製する</button><script>' +
    'const item=document.getElementById("item");document.getElementById("clone").onclick=()=>{' +
    'const copy=item.cloneNode(true);copy.id="copy";item.after(copy)};</script>');
  await paste(page, sample);
  await trusted(page);
  await pick(page, '#item', '元の文章');
  const f = await frame(page);
  await f.evaluate(() => document.getElementById('clone').click());
  await preview(page).locator('#copy').click();
  await status(page, 'status', /直接編集できません/);
  await f.evaluate(() => document.getElementById('copy').remove());
  await pick(page, '#item', '元の文章');
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const dialog = field(page, 'directTextDialog');
  await dialog.waitFor({ state: 'visible' });
  await f.evaluate(() => document.getElementById('clone').click());
  await field(page, 'directTextValue').fill('変更してはいけない');
  await page.keyboard.press('Control+Enter');
  await status(page, 'directTextError', /表示要素が変化したため/);
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await field(page, 'directTextValue').inputValue(), '変更してはいけない');
  assert.equal(await preview(page).locator('#copy').count(), 0);
  assert.equal(await source(page), sample);
  await history(page, 0, 0);
  await click(page, 'directTextCancel');
  await dialog.waitFor({ state: 'hidden' });
});

test('19 複数ページ・狭い画面・基本のキーボード操作', async (page) => {
  await openFile(page);
  await preview(page).locator('#last').scrollIntoViewIfNeeded();
  assert.equal(await preview(page).locator('#last').innerText(), '最終ページ');
  assert.ok(await (await frame(page)).evaluate(() => window.scrollY > 1000));
  await screenshot(page, '08-multi-page');
  await page.setViewportSize({ width: 390, height: 844 });
  await field(page, 'open').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'paste');
  await page.keyboard.press('Enter');
  assert.equal(await field(page, 'pasteDialog').isVisible(), true);
  await page.keyboard.press('Escape');
  assert.equal(await field(page, 'pasteDialog').isVisible(), false);
  await pick(page, 'h1', '業務改善');
  assert.equal(await field(page, 'stylePanel').isVisible(), true);
  assert.equal(await field(page, 'save').isVisible(), true);
  await screenshot(page, '09-narrow');
});

test('20 読み込み競合中の編集・離脱警告・差分表示', async (page) => {
  await openLegacySample(page);
  const raw = await source(page);
  await pick(page, 'h1', '業務改善');
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      await new Promise((resolve) => { window.qaFinishRead = resolve; });
      return read.call(this);
    };
  });
  await loadPayload(page, 'race.html', html('<p>競合する資料</p>'), false);
  // Direct editing cannot start while a file is being read; a panel draft
  // entered meanwhile must still make the load abort instead of swapping
  // the document under the user.
  await fillDesign(page, { fontSize: '24' });
  await page.evaluate(() => window.qaFinishRead());
  await status(page, 'status', /読み込み中に資料が変化/);
  assert.equal(await source(page), raw);
  assert.equal(await field(page, 'fontSize').inputValue(), '24');
  const cdp = await page.context().newCDPSession(page);
  try {
    await Promise.all([answer(page, false, /^$/, 'beforeunload'), cdp.send('Page.reload')]);
  } finally {
    await cdp.detach();
  }
  assert.equal(await field(page, 'fontSize').inputValue(), '24');
  await click(page, 'styleClear');
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const dialog = field(page, 'directTextDialog');
  await dialog.waitFor({ state: 'visible' });
  await field(page, 'directTextValue').fill('読み込み待ちの入力');
  const cdp2 = await page.context().newCDPSession(page);
  try {
    await Promise.all([answer(page, false, /^$/, 'beforeunload'), cdp2.send('Page.reload')]);
  } finally {
    await cdp2.detach();
  }
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await field(page, 'directTextValue').inputValue(), '読み込み待ちの入力');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  // A diff opened during a pending read belongs to the old document (#139).
  await manualText(page, '変更した見出し');
  const edited = await source(page);
  const diff = field(page, 'diffDialog');
  async function readWithDiff(content) {
    await page.evaluate(() => { delete window.qaFinishRead; });
    await Promise.all([
      answer(page, true, /破棄/),
      loadPayload(page, 'next.html', content, false),
    ]);
    await page.waitForFunction(() => !!window.qaFinishRead);
    await click(page, 'diff');
    await diff.waitFor({ state: 'visible' });
    await page.evaluate(() => window.qaFinishRead());
  }
  await readWithDiff('plain text');
  await status(page, 'status', /読み込みできません/);
  assert.equal(await source(page), edited);
  assert.equal(await diff.isVisible(), true);
  assert.match(await field(page, 'diffAfter').innerText(), /変更した見出し/);
  await click(page, 'diffClose');

  const next = html('<p>新しい資料</p>');
  await readWithDiff(next);
  await until(async () => assert.equal(await source(page), next));
  assert.equal(await diff.isVisible(), false);
  await click(page, 'diff');
  assert.equal(await field(page, 'diffSummary').innerText(), '原本からの変更はありません。');
});

test('21 履歴の件数・容量上限と差分区間', async (page) => {
  // Check the history data structure directly so repeated rendering cannot mask its limits.
  const result = await page.evaluate(() => {
    const entries = makeHistory();
    for (let i = 0; i < 45; i++) entries.commit(String(i), String(i + 1));
    let earliest = '45';
    const full = entries.state();
    for (let i = 0; i < 20; i++) earliest = entries.undo(earliest);
    const exhausted=entries.undo(earliest)===null;
    const redoCount=entries.state().redo;
    const limited = makeHistory(40, 200);
    limited.commit('a'.repeat(50), 'b'.repeat(50));
    limited.commit('b'.repeat(50), 'c'.repeat(50));
    const capacity = limited.state();
    limited.commit('c'.repeat(100), 'd');
    const oversized = limited.state();
    const samples = [
      ['', 'a'], ['abc', 'ac'], ['abc', 'axc'], ['abc', 'abc'],
      ['\uFEFFa😀\r\nb', '\uFEFFa😀x\r\nb'], ['abcdefgh', 'abXdefYh'],
    ];
    const ranges = samples.every(([before, after]) => {
      const delta = diffRange(before, after);
      return before.slice(0, delta.start) + after.slice(delta.start, delta.endB) + before.slice(delta.endA) === after;
    });
    const large='a'.repeat(20*1024*1024-16)+'開始😀\r\n終';
    const small=makeHistory();
    const mid=large.replace('開始','途中'),last=large.replace('開始','最後');
    small.commit(large,mid,'typing');
    small.commit(mid,last,'typing');
    const compact=small.state();
    const groupedUndo=small.undo(last)===large,groupedRedo=small.redo(large)===last;
    small.commit(last,mid,'another');
    const beforeRevert=small.state();
    small.commit(mid,last,'another');
    const afterRevert=small.state();
    const prior=small.undo(last)===large;
    const oldRedo=small.state();
    small.commit(large,mid);
    const branched=small.state();
    const mismatch=makeHistory();
    mismatch.commit('a','b');
    let refused=false;try{mismatch.undo('c')}catch{refused=mismatch.state().undo===1}
    return { full, earliest, exhausted, redoCount, capacity, oversized, ranges,compact,groupedUndo,groupedRedo,beforeRevert,afterRevert,prior,oldRedo,branched,refused };
  });
  assert.equal(result.full.undo, 20);
  assert.equal(result.earliest, '25');
  assert.equal(result.exhausted,true);
  assert.equal(result.redoCount,20);
  assert.equal(result.capacity.undo, 1);
  assert.equal(result.oversized.undo, 1);
  assert.equal(result.ranges, true);
  assert.equal(result.compact.undo,1);
  assert.ok(result.compact.bytes<256);
  assert.ok(result.groupedUndo&&result.groupedRedo&&result.prior&&result.refused);
  assert.equal(result.beforeRevert.undo,2);
  assert.equal(result.afterRevert.undo,1);
  assert.equal(result.oldRedo.redo,1);
  assert.equal(result.branched.redo,0);
});

test('22 プレビューの拡大縮小・幅に合わせる・縮小中の選択と編集', async (page) => {
  const wide = html('<style>body{margin:0}.slide{width:1600px;height:900px;padding:40px;box-sizing:border-box;background:#eef}</style><div class="slide"><h1>横長スライド</h1><p id="t">縮小中に編集</p></div>');
  await loadPayload(page, 'wide.html', wide);
  const transform = () => field(page, 'preview').evaluate((el) => el.style.transform);
  // A document wider than the preview is fitted once when it is loaded (0.1 final UI, M8).
  await until(async () => assert.match(await transform(), /^scale\(0\.\d+\)$/));
  await until(async () => assert.ok(await (await frame(page)).evaluate(() => document.scrollingElement.scrollWidth - innerWidth <= 1)));
  await field(page, 'zoomLevel').selectOption('1');
  assert.equal(await transform(), '');
  await until(async () => assert.ok(await (await frame(page)).evaluate(() => document.scrollingElement.scrollWidth > innerWidth)));
  await delay(300);
  assert.equal(await transform(), '', 'auto-fit does not return after a manual zoom');
  await click(page, 'zoomFit');
  await until(async () => assert.match(await transform(), /^scale\(0\.\d+\)$/));
  const fitted = await (await frame(page)).evaluate(() => document.scrollingElement.scrollWidth - innerWidth);
  assert.ok(fitted <= 1, 'document fits horizontally after zoomFit');
  await screenshot(page, '14-zoom-fit');
  // Click with real mouse coordinates mapped through the scaled iframe (as a user would).
  const scale = Number((await transform()).match(/scale\(([\d.]+)\)/)[1]);
  const box = await field(page, 'preview').boundingBox();
  const rect = await preview(page).locator('#t').evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x + 10, y: r.y + r.height / 2 }; });
  await page.mouse.click(box.x + rect.x * scale, box.y + rect.y * scale);
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), '縮小中に編集'));
  await manualText(page, '縮小中に編集した');
  await until(async () => assert.equal(await preview(page).locator('#t').innerText(), '縮小中に編集した'));
  assert.match(await source(page), /<p id="t">縮小中に編集した<\/p>/);
  await field(page, 'zoomLevel').selectOption('1');
  assert.equal(await transform(), '');
  await click(page, 'zoomOut');
  assert.equal(await field(page, 'zoomLevel').inputValue(), '0.9');
  await click(page, 'zoomIn');
  await click(page, 'zoomIn');
  assert.equal(await field(page, 'zoomLevel').inputValue(), '1.1');
  assert.equal(await transform(), 'scale(1.1)');
  await click(page, 'undo');
  await ready(page);
  assert.equal(await transform(), 'scale(1.1)');
  assert.equal(await preview(page).locator('#t').innerText(), '縮小中に編集');
});

test('23 選択した要素の現在値表示と現在値からの増減', async (page) => {
  const doc = html('<style>p.big{font-size:22px;color:#336699;line-height:33px;font-weight:700;text-align:center}</style><p class="big" id="t">現在値</p><p id="plain">標準の段落</p>');
  await loadPayload(page, 'current.html', doc);
  const raw = await source(page);
  await pick(page, '#t', '現在値');
  await until(async () => assert.equal(await field(page, 'fontSize').getAttribute('placeholder'), '22'));
  assert.equal(await field(page, 'fontColor').getAttribute('placeholder'), '#336699');
  assert.equal(await field(page, 'lineHeight').getAttribute('placeholder'), '1.5');
  assert.equal(await field(page, 'fontWeightNow').innerText(), '太字');
  assert.equal(await field(page, 'textAlignNow').innerText(), '中央');
  // Current values are hints only: nothing is written and the draft stays clean.
  assert.equal(await field(page, 'fontSize').inputValue(), '');
  assert.equal(await field(page, 'styleApply').isDisabled(), true);
  assert.equal(await source(page), raw);
  await page.locator('.step[data-step-for="fontSize"][data-dir="1"]').click();
  assert.equal(await field(page, 'fontSize').inputValue(), '24');
  await page.locator('.step[data-step-for="fontSize"][data-dir="1"]').click();
  assert.equal(await field(page, 'fontSize').inputValue(), '26');
  await page.locator('.step[data-step-for="lineHeight"][data-dir="-1"]').click();
  await screenshot(page, '15-current-values');
  assert.equal(await field(page, 'lineHeight').inputValue(), '1.4');
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  assert.match(await source(page), /style="font-size: 26px; line-height: 1\.4;"/);
  await until(async () => assert.equal(await field(page, 'fontSize').getAttribute('placeholder'), '26'));
  await pick(page, '#plain', '標準の段落');
  await until(async () => assert.equal(await field(page, 'fontWeightNow').innerText(), '標準'));
  assert.equal(await field(page, 'fontSize').getAttribute('placeholder'), '16');
  await clickReset(page);
});

test('24 プレビューのホバー枠・選択枠と保存内容への非混入', async (page) => {
  await openFile(page);
  const raw = await source(page);
  const srcdoc = await renderSource(page);
  const marks = async () => (await frame(page)).evaluate(() => Array.from(document.querySelectorAll('hpe-mark'), (m) => ({ solid: m.style.outline.includes('solid'), shown: m.style.display === 'block' })));
  await preview(page).locator('h1').hover();
  await until(async () => assert.ok((await marks()).some((m) => !m.solid && m.shown), 'hover outline shown'));
  await pick(page, 'h1', '業務改善');
  await until(async () => assert.equal(await (await frame(page)).evaluate(() => {
    const sel = Array.from(document.querySelectorAll('hpe-mark')).find((m) => m.style.outline.includes('solid'));
    const h1 = document.querySelector('h1').getBoundingClientRect();
    if (!sel || sel.style.display !== 'block') return false;
    const r = sel.getBoundingClientRect();
    return Math.abs(r.left - h1.left) < 1 && Math.abs(r.top - h1.top) < 1 && Math.abs(r.width - h1.width) < 1;
  }), true));
  await preview(page).locator('section:first-child p').first().hover();
  await screenshot(page, '16-selection-outline');
  // The overlay is outside <body>, leaves the element untouched and never reaches srcdoc or the source.
  const info = await (await frame(page)).evaluate(() => ({
    inBody: !!document.body.querySelector('hpe-mark'),
    h1Style: document.querySelector('h1').getAttribute('style'),
  }));
  assert.deepEqual(info, { inBody: false, h1Style: null });
  assert.equal(await renderSource(page), srcdoc);
  assert.equal(await source(page), raw);
  assert.doesNotMatch(await source(page), /hpe-mark/);
  // Selecting something not editable clears the selection outline.
  await clickParagraphBlank(preview(page).locator('p', { hasText: '装飾付きの' }));
  await status(page, 'status', /直接編集できません/);
  await until(async () => assert.equal(await (await frame(page)).evaluate(() =>
    Array.from(document.querySelectorAll('hpe-mark')).every((m) => !m.style.outline.includes('solid') || m.style.display === 'none')), true));
});

test('25 親要素の選択・同じ開始タグの識別・未確定入力の保護', async (page) => {
  const tag = "<DIV class=card title='大 > 小 &amp; 中'>";
  const raw = html('<!-- ' + tag + ' -->' +
    '<section id="sample"><style>.card{padding:24px}.card p{margin:0}</style>' +
    tag + '<p>同じ文章</p></DIV>' + tag + '<p>同じ文章</p></DIV></section>');
  await paste(page, raw);
  const box = preview(page).locator('.card').nth(1);
  await pick(page, '.card:nth-of-type(2) p', '同じ文章');
  const path = field(page, 'selectionPath');
  assert.equal(await path.isVisible(),false);
  await openSelectionPath(page);
  const parent = path.getByRole('button', { name: 'ブロック' });
  assert.deepEqual(await path.getByRole('button').allTextContents(), ['セクション', 'ブロック']);
  assert.equal(await path.locator('[aria-current]').innerText(), '段落');
  await screenshot(page, '17-parent-selection');
  // An unconfirmed text draft cannot be discarded by switching selection:
  // it lives in the modal editor until confirmed or cancelled.
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const dialog = field(page, 'directTextDialog');
  await dialog.waitFor({ state: 'visible' });
  await field(page, 'directTextValue').fill('未反映の文章');
  assert.equal(await source(page), raw);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => selected?.old ?? null), '同じ文章');
  await history(page, 0, 0);
  await openSelectionPath(page);
  await parent.focus();
  await parent.press('Enter');
  await status(page, 'selKindText', /ブロック/);
  assert.equal(await path.locator('[aria-current]').innerText(), 'ブロック');
  assert.equal(await field(page, 'stylePanel').isVisible(), true);
  assert.equal(await field(page, 'textDesign').isVisible(), false);
  assert.equal(await field(page, 'boxLayout').isVisible(), true);
  assert.equal(await path.isVisible(),false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'selectionPathToggle');
  await click(page, 'showElementCode');
  const code = field(page, 'code');
  const selectedCode = () => code.evaluate(el => [el.selectionStart, el.value.slice(el.selectionStart, el.selectionEnd)]);
  assert.deepEqual(await selectedCode(), [raw.lastIndexOf(tag), tag]);
  await until(async () => assert.equal(await box.evaluate(el => {
    const r = el.getBoundingClientRect();
    const mark = Array.from(document.querySelectorAll('hpe-mark')).find(m => m.style.outline.includes('solid'));
    return mark?.style.display === 'block' && Math.abs(mark.getBoundingClientRect().top - r.top) < 1;
  }), true));
  await preview(page).locator('.card').first().click({ position: { x: 5, y: 5 } });
  await until(async () => assert.match(await field(page, 'status').innerText(), /ブロックを選択しました/));
  await click(page, 'showElementCode');
  assert.deepEqual(await selectedCode(), [raw.indexOf(tag, raw.indexOf('-->')), tag]);
  await openSelectionPath(page); await path.getByRole('button', { name: 'セクション' }).click();
  await status(page, 'selKindText', /セクション/);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

test('26 長い埋め込み画像の開始タグ・BOM/CRLF・保存の同一性', async (page) => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const data = 'data:image/gif;base64,' + Buffer.concat([gif, Buffer.alloc(72 * 1024)]).toString('base64');
  const tag = '<IMG id=art\r\n alt="画像 &amp; 図" src="' + data + '" />';
  const raw = '\uFEFF' + html('<style>#art{width:40px;height:40px}</style>\n<figure>' + tag + '</figure>').replace(/\r?\n/g, '\r\n');
  await loadPayload(page, 'image.html', Buffer.from(raw));
  const image = preview(page).locator('#art');
  await until(async () => assert.equal(await image.evaluate(el => el.naturalWidth), 1));
  await image.click();
  await status(page, 'selKindText', /画像/);
  assert.equal(await field(page, 'stylePanel').isVisible(), false);
  await click(page, 'showElementCode');
  assert.equal(await field(page, 'code').evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), tag.replace(/\r\n/g, '\n'));
  assert.deepEqual(await download(page, 'image_編集済.html'), Buffer.from(raw));
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

test('27 開始タグを照合できない要素と資料JS実行時の選択制限', async (page) => {
  const raw = html('<style>.box{padding:24px}</style>' +
    '<div id="bad" class="box" CLASS="重複"><p>要素の中の文章</p></div>' +
    '<div id="ok" class="box"><p>選べる文章</p></div><table><tr><td>セル</td></tr></table>');
  await paste(page, raw);
  await preview(page).locator('#bad').click({ position: { x: 5, y: 5 } });
  await status(page, 'status', /開始タグを安全に特定できません/);
  assert.equal(await field(page, 'showElementCode').isVisible(), false);
  assert.equal(await preview(page).locator('tbody').evaluate(el => Array.from(el.attributes).some(a => a.name.startsWith('data-hpe-'))), false);
  await trusted(page);
  await preview(page).locator('#ok').click({ position: { x: 5, y: 5 } });
  await status(page, 'status', /直接編集できません/);
  await pick(page, '#ok p', '選べる文章');
  assert.equal(await field(page, 'selectionPath').isVisible(), false);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

test('28 箱のデザインと寸法・保存バイト・表示位置と履歴', async (page) => {
  const tag = "<DIV id=target title='元 > 箱' style = 'color: &#35;336699; padding: 3px'>";
  const raw = '\uFEFF' + html('<style>body{margin:0}#start{height:480px}#end{height:1800px}#scroller{height:290px;width:360px;overflow:auto}.area{height:900px;width:700px}#target{box-sizing:border-box;width:300px;height:100px;margin-top:6px;box-shadow:0 0 0 1px #ddd}#anim{display:block;width:8px;height:8px;animation:revolve 30s linear infinite}@keyframes revolve{to{transform:rotate(360deg)}}</style>' +
    '<div id=start></div><section id=scroller><div class=area>' + tag + '<p id=title>元の文章</p><span id=anim></span></DIV>' +
    '<div id=sibling style="color: #112233">隣の箱</div></div></section><div id=end></div>').replace(/\n/g, '\r\n');
  await loadPayload(page, 'box.html', Buffer.from(raw));
  await pick(page, '#title', '元の文章');
  assert.equal(await field(page, 'boxLayout').isVisible(), false);
  await openSelectionPath(page); await field(page, 'selectionPath').getByRole('button', { name: 'ブロック' }).last().click();
  await status(page, 'selKindText', /ブロック/);
  await until(async () => assert.equal(await field(page, 'boxWidth').getAttribute('placeholder'), '300'));
  assert.equal(await field(page, 'boxWidth').inputValue(), '');
  await page.locator('.step[data-step-for="boxWidth"][data-dir="-1"]').click();
  assert.equal(await field(page, 'boxWidth').inputValue(), '290');
  const values = {
    bgColor: '#cceeff', opacity: '80', borderRadius: '8', boxWidth: '260', boxHeight: '132.3',
  };
  await fillDesign(page, values);
  await click(page, 'save');
  await status(page, 'status', /未反映の入力/);
  await Promise.all([answer(page, false, /まだ反映していない/), preview(page).locator('#target p').click()]);
  assert.equal(await field(page, 'boxWidth').inputValue(), '260');
  assert.equal(await source(page), raw);
  const f = await frame(page);
  await f.evaluate(() => {
    window.qaBoxAnimation = document.querySelector('#anim').getAnimations()[0];
    window.scrollTo(0, 300);
    document.querySelector('#scroller').scrollTo(50, 32);
  });
  const position = async () => (await frame(page)).evaluate(() => {
    const el = document.querySelector('#scroller');
    return [window.scrollY, el.scrollLeft, el.scrollTop];
  });
  await until(async () => assert.deepEqual(await position(), [300, 50, 32]));
  const srcdoc = await renderSource(page);
  const first = 'background-color: #cceeff; opacity: 0.8; border-radius: 8px; width: 260px; height: 132.3px;';
  const tag1 = tag.replace("padding: 3px'", "padding: 3px; " + first + "'");
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  assert.doesNotMatch(await field(page, 'status').innerText(), /未反映の入力/);
  assert.equal(await source(page), raw.replace(tag, tag1));
  assert.equal(await renderSource(page), srcdoc);
  assert.equal(await f.evaluate(() => document.querySelector('#anim').getAnimations()[0] === window.qaBoxAnimation), true);
  assert.deepEqual(await position(), [300, 50, 32]);
  await until(async () => assert.equal(await field(page, 'boxWidth').getAttribute('placeholder'), '260'));
  const presented = await preview(page).locator('#target').evaluate(el => {
    const c = getComputedStyle(el);
    return [c.backgroundColor, c.opacity, c.borderRadius, c.width, parseFloat(c.height),
      c.paddingTop, c.paddingRight, c.paddingBottom, c.paddingLeft, c.marginTop, c.marginRight, c.marginBottom, c.marginLeft];
  });
  assert.ok(Math.abs(presented[4] - 132.3) < 0.02);
  presented[4] = 132.3;
  assert.deepEqual(presented, ['rgb(204, 238, 255)', '0.8', '8px', '260px', 132.3, '3px', '3px', '3px', '3px', '6px', '0px', '0px', '0px']);
  await history(page, 1, 0);
  await screenshot(page, '18-box-design');
  await fillDesign(page, { boxWidth: '270' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  const tag2 = tag1.replace("132.3px;'", "132.3px; width: 270px;'");
  const edited = raw.replace(tag, tag2);
  await history(page, 2, 0);
  assert.equal(await source(page), edited);
  for (const [action, expected, counts] of [
    ['undo', raw.replace(tag, tag1), [1, 1]], ['undo', raw, [0, 2]],
    ['redo', raw.replace(tag, tag1), [1, 1]], ['redo', edited, [2, 0]],
  ]) {
    await click(page, action);
    await ready(page);
    await history(page, ...counts);
    assert.equal(await source(page), expected);
    await until(async () => assert.deepEqual(await position(), [300, 50, 32]));
  }
  assert.deepEqual(await download(page, 'box_編集済.html'), Buffer.from(edited));
  await pick(page, '#title', '元の文章');
  await openSelectionPath(page); await field(page, 'selectionPath').getByRole('button', { name: 'ブロック' }).last().click();
  await status(page, 'selKindText', /ブロック/);
  await fillDesign(page, { boxHeight: '140' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  await click(page, 'showElementCode');
  assert.equal(await field(page, 'code').evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), tag2.replace("270px;'", "270px; height: 140px;'"));
});

test('29 箱の無効値・複雑なCSS・Flexと優先指定による表示差', async (page) => {
  const raw = html('<style>.flex{display:flex;width:160px}#target{background-color:green!important;min-width:0;width:100px;padding:6px}</style>' +
    '<section class=flex><div id=target><p>箱の中</p></div></section><div id=complex style="padding: calc(2px + 2px)"><p>複雑</p></div>');
  await paste(page, raw);
  const target = preview(page).locator('#target');
  await target.click({ position: { x: 3, y: 3 } });
  await status(page, 'selKindText', /ブロック/);
  for (const [id, value] of [['boxWidth', '10001'], ['boxHeight', '-1']]) {
    await fillDesign(page, { [id]: value });
    await click(page, 'styleApply');
    await status(page, 'styleStatus', /範囲外/);
    assert.equal(await source(page), raw);
    await click(page, 'styleClear');
  }
  await pick(page, '#complex p', '複雑');
  await openSelectionPath(page); await field(page, 'selectionPath').getByRole('button', { name: 'ブロック', exact: true }).last().click();
  await status(page, 'selKindText', /ブロック/);
  await fillDesign(page, { boxWidth: '200' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /複雑なインラインCSS/);
  assert.equal(await source(page), raw);
  await click(page, 'styleClear');
  await history(page, 0, 0);
  await target.click({ position: { x: 3, y: 3 } });
  await until(async () => assert.equal(await field(page, 'bgColor').getAttribute('placeholder'), '#008000'));
  await fillDesign(page, { boxWidth: '300' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /レイアウトにより表示が指定と異なります/);
  await until(async () => assert.equal(await field(page, 'styleStatus').getAttribute('data-tone'), 'warn'));
  assert.equal(await target.evaluate(el => getComputedStyle(el).width), '148px');
  assert.equal(await source(page), raw.replace('<div id=target>', '<div id=target style="width: 300px;">'));
  await fillDesign(page, { bgColor: '#faaaff' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /既存CSSやレイアウトにより表示が指定と異なります/);
  assert.equal(await target.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(0, 128, 0)');
  assert.match(await source(page), /width: 300px; background-color: #faaaff;/);
  await history(page, 2, 0);
});

test('30 箱の反映前照合・引用符なしと値なしのstyle属性', async (page) => {
  const raw = html('<div id=target style=opacity:.6><p>編集対象</p></div><div id=empty style><p>空の指定</p></div>');
  await paste(page, raw);
  const boxFromText = async (id, label) => {
    await pick(page, '#' + id + ' p', label);
    await openSelectionPath(page); await field(page, 'selectionPath').getByRole('button', { name: 'ブロック' }).click();
    await status(page, 'selKindText', /ブロック/);
  };
  await boxFromText('target', '編集対象');
  await (await frame(page)).evaluate(() => { document.getElementById('target').style.opacity = '0.2'; });
  await fillDesign(page, { boxWidth: '160' });
  await click(page, 'styleApply');
  await status(page, 'status', /表示要素が変化したため/);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  await boxFromText('target', '編集対象');
  await fillDesign(page, { boxWidth: '160' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  const first = raw.replace('style=opacity:.6', 'style="opacity:.6; width: 160px;"');
  assert.equal(await source(page), first);
  await boxFromText('empty', '空の指定');
  await fillDesign(page, { boxHeight: '40' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  assert.equal(await source(page), first.replace('id=empty style>', 'id=empty style="height: 40px;">'));
  await history(page, 2, 0);
});

async function imageData(page, mime, width, height) {
  return page.evaluate(({ mime, width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').fillRect(0, 0, width, height);
    return canvas.toDataURL(mime);
  }, { mime, width, height });
}

async function chooseImage(page, data, name) {
  await field(page, 'imageFile').setInputFiles({
    name, mimeType: 'application/octet-stream', buffer: Buffer.from(data.split(',')[1], 'base64'),
  });
}

test('31 画像の差し替え・比率を維持した幅と高さ・保存と履歴', async (page) => {
  const originalImage = await imageData(page, 'image/png', 20, 20);
  const replacement = await imageData(page, 'image/png', 30, 20);
  const tag = "<IMG id=mainImage alt='見本' src = '" + originalImage + "' width=100 height=100 style='opacity:.8' />";
  const raw = '\uFEFF' + html('<style>body{margin:0}.tall{height:1800px}</style><div style="height:350px"></div><figure>' +
    tag + '</figure><div class=tall><img alt="隣" src="' + originalImage + '"></div>').replace(/\n/g, '\r\n');
  await loadPayload(page, 'images.html', Buffer.from(raw));
  const target = preview(page).locator('#mainImage');
  await target.evaluate(el=>el.decode());
  await clickPreviewPoint(page, '#mainImage', Number(await field(page,'zoomLevel').inputValue()));
  await status(page, 'inspectorHeading', /^画像$/);
  assert.equal(await field(page, 'imagePick').isVisible(), true);
  assert.equal(await field(page, 'fontSize').isVisible(), false);
  await chooseImage(page, replacement, 'replacement.png');
  await field(page, 'imageSize').fill('150');
  await click(page, 'save');
  await status(page, 'status', /未反映の入力/);
  const position = () => frame(page).then(f => f.evaluate(() => window.scrollY));
  await (await frame(page)).evaluate(() => window.scrollTo(0, 230));
  const originalSrcdoc = await renderSource(page);
  await click(page, 'imageApply');
  await status(page, 'imageStatus', /画像を反映しました/);
  assert.equal(await renderSource(page), originalSrcdoc);
  assert.equal(await position(), 230);
  const tag1 = tag.replace(originalImage, replacement).replace("opacity:.8'", "opacity:.8; width: 150px; height: auto; aspect-ratio: auto;'");
  const first = raw.replace(tag, tag1);
  assert.equal(await source(page), first);
  assert.deepEqual(await target.evaluate(el => [el.naturalWidth, el.naturalHeight, el.width, el.height]), [30, 20, 150, 100]);
  await field(page, 'imageAxis').selectOption('height');
  await field(page, 'imageSize').fill('60');
  await click(page, 'imageApply');
  await status(page, 'imageStatus', /画像を反映しました/);
  const second = first.replace("aspect-ratio: auto;'", "aspect-ratio: auto; height: 60px; width: auto; aspect-ratio: auto;'");
  assert.deepEqual(await target.evaluate(el => [el.width, el.height]), [90, 60]);
  await history(page, 2, 0);
  for (const [action, expected] of [['undo', first], ['undo', raw], ['redo', first], ['redo', second]]) {
    await click(page, action);
    await ready(page);
    assert.equal(await source(page), expected);
    await until(async () => assert.equal(await position(), 230));
  }
  assert.deepEqual(await download(page, 'images_編集済.html'), Buffer.from(second));
});

test('32 画像形式・デコード' + (smoke ? '' : '・埋め込み後の容量上限'), async (page) => {
  const png = await imageData(page, 'image/png', 20, 10);
  const raw = html('<img id="photo" src="' + png + '" style="width:80px">');
  await paste(page, raw);
  const target = preview(page).locator('#photo');
  await clickPreviewPoint(page, '#photo');
  await status(page, 'selKindText', /画像/);
  const badFiles = [
    [Buffer.from('<svg/>'), /PNG・JPEG・WebP/],
    [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), /デコードできません/],
  ];
  if (!smoke) badFiles.push([Buffer.alloc(Math.ceil(HTML_LIMIT * 3 / 4)), /30MiB/]);
  for (const [buffer, warning] of badFiles) {
    await field(page, 'imageFile').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer });
    await click(page, 'imageApply');
    await status(page, 'imageStatus', warning);
    assert.equal(await source(page), raw);
    assert.equal(await target.getAttribute('src'), png);
    assert.equal(await field(page, 'undo').isDisabled(), true);
    assert.equal(await field(page, 'imageClear').isEnabled(), true);
  }
  let previous = png;
  for (const [mime, ext] of [['image/jpeg', 'jpg'], ['image/webp', 'webp']]) {
    const data = await imageData(page, mime, 40, 10);
    assert.ok(data.startsWith('data:' + mime));
    await chooseImage(page, data, 'photo.' + ext);
    await click(page, 'imageApply');
    await status(page, 'imageStatus', /画像を反映しました/);
    assert.equal(await source(page), raw.replace(png, data));
    assert.notEqual(data, previous);
    previous = data;
  }
  await history(page, 2, 0);
  if (smoke) return;

  const nearLimit = raw + '<!--' + 'a'.repeat(HTML_LIMIT - Buffer.byteLength(raw) - 12) + '-->';
  await Promise.all([answer(page, true, /破棄/), openFile(page, {name:'limit.html',mimeType:'text/html',buffer:Buffer.from(nearLimit)})]);
  await clickPreviewPoint(page, '#photo');
  await status(page, 'selKindText', /画像/);
  await chooseImage(page, await imageData(page, 'image/jpeg', 500, 500), 'large.jpg');
  await click(page, 'imageApply');
  await status(page, 'imageStatus', /30MiB/);
  assert.equal(await source(page), nearLimit);
  assert.equal(await field(page, 'undo').isDisabled(), true);
});

test('33 画像ファイルの読み込み中に選択を変えても反映しない', async (page) => {
  const data = await imageData(page, 'image/png', 20, 10);
  const other = await imageData(page, 'image/png', 10, 10);
  const raw = html('<img id="photo" src="' + data + '" style="width:80px"><p id="text">別の文章</p>');
  await paste(page, raw);
  await preview(page).locator('#photo').click();
  await status(page, 'selKindText', /画像/);
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      await new Promise(resolve => { window.qaFinishImage = resolve; });
      return read.call(this);
    };
  });
  await chooseImage(page, other, 'photo.png');
  await click(page, 'imageApply');
  await status(page, 'imageStatus', /確認中/);
  await Promise.all([answer(page, true, /まだ反映していない/), preview(page).locator('#text').click()]);
  await page.evaluate(() => window.qaFinishImage());
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), '別の文章'));
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

const tableAction = (page, name) => page.locator('[data-table-action="' + name + '"]');
async function clickTableStructure(page, action) {
  await openDetails(page, 'tablePickerPanel');
  await tableAction(page, action).click();
}
const tableSelection = (page, name) => field(page, 'selectionPath').getByRole('button', { name, exact: true });
async function tableApplied(page) {
  try {
    await status(page, 'status', /表を反映しました/);
  } catch (error) {
    error.message += '\n表の状態: ' + await field(page, 'tableStatus').textContent();
    throw error;
  }
}

test('34 表の行・列を変更し保存とUndo/Redoを照合', async (page, tmp) => {
  const head = '<tr><th id="header" style="text-align:right" scope="col">同じ</th><th>同じ</th></tr>';
  const first = '<tr id="row" data-row="a"><td id="first" class="donor" data-value="a" onclick="return false" style="padding-left:4px; border:1px solid">同じ</td><td>同じ</td></tr>';
  const second = '<tr><td id="second">同じ</td><td>同じ</td></tr>';
  const foot = '<tr><td id="foot">同じ</td><td>同じ</td></tr>';
  const newHead = '<tr><th style="text-align: right;"></th><th></th></tr>';
  const newBody = '<tr><td style="padding-left: 4px;"></td><td></td></tr>';
  const raw = '\uFEFF' + html([
    '<style>th,td{min-width:70px;height:25px}#scroller{height:240px;width:400px;overflow:auto}#area{width:800px;min-height:850px}#top{height:200px}body{min-height:1500px}</style>',
    '<div id="scroller"><div id="area"><div id="top"></div><table id="target"><caption>確認</caption><!-- <tr><td>同じ</td></tr> -->',
    '<thead>' + head + '</thead>', first, second, '<tfoot>' + foot + '</tfoot></table></div></div>',
    '<table id="other"><tbody><tr><td>同じ</td></tr></tbody></table><script>window.demo=1;</script>',
  ].join('\n')).replace(/\n/g, '\r\n');
  await loadPayload(page, 'table.html', Buffer.from(raw));
  await field(page, 'zoomLevel').selectOption('1.25');
  await pick(page, '#header', '同じ');
  await openSelectionPath(page); await tableSelection(page, '行').click();
  await status(page, 'selKindText', /^行（tr）$/);
  await status(page, 'tablePosition', /見出し・1行目/);
  assert.equal(await tableAction(page, 'column-before').isVisible(), false);
  await clickTableStructure(page, 'row-before');
  await tableApplied(page);
  const withHead = raw.replace(head, newHead + head);
  assert.equal(await source(page), withHead);
  await history(page, 1, 0);

  await pick(page, '#first', '同じ');
  await clickTableStructure(page, 'row-after');
  await tableApplied(page);
  const withRow = withHead.replace(first, first + newBody);
  assert.equal(await source(page), withRow);
  await history(page, 2, 0);
  assert.deepEqual(await preview(page).locator('#target').evaluate(el => Array.from(el.children, child => child.localName)),
    ['caption', 'thead', 'tbody', 'tfoot']);

  await pick(page, '#first', '同じ');
  const pos = async () => (await frame(page)).evaluate(() => {
    const el = document.getElementById('scroller');
    return [scrollX, scrollY, el.scrollLeft, el.scrollTop];
  });
  await (await frame(page)).evaluate(() => {
    scrollTo(0, 40);
    document.getElementById('scroller').scrollTo(6, 120);
  });
  await until(async () => assert.deepEqual(await pos(), [0, 40, 6, 120]));
  const lastCell = /(<\/t[dh]>)(?=<t[dh][ >])/;
  const rows = [newHead, head, first, newBody, second, foot];
  const newCells = ['<th style="text-align: right;"></th>', '<th style="text-align: right;"></th>',
    '<td style="padding-left: 4px;"></td>', '<td style="padding-left: 4px;"></td>', '<td></td>', '<td></td>'];
  let withColumn = withRow;
  for (const [i, row] of rows.entries()) {
    // Replace the whole occurrence, including its row tags, to keep duplicate values distinguishable.
    withColumn = withColumn.replace(row, row.replace(lastCell, '$1' + newCells[i]));
  }
  await clickTableStructure(page, 'column-after');
  await tableApplied(page);
  assert.equal(await source(page), withColumn);
  assert.deepEqual(await pos(), [0, 40, 6, 120]);
  assert.equal(await field(page, 'zoomLevel').inputValue(), '1.25');
  await history(page, 3, 0);
  const saved = await download(page, 'table_編集済.html');
  assert.deepEqual(saved, Buffer.from(withColumn));
  const savedPath = path.join(tmp, 'table_編集済.html');
  await fs.writeFile(savedPath, saved);
  const standalone = await page.context().newPage();
  try {
    await standalone.goto(pathToFileURL(savedPath).href);
    assert.equal(await standalone.locator('#target tbody tr').count(), 3);
    assert.deepEqual(await standalone.locator('#target tr').evaluateAll(list => list.map(row => row.cells.length)), [3, 3, 3, 3, 3, 3]);
  } finally {
    await standalone.close();
  }
  assert.equal(await preview(page).locator('#target tbody').evaluate(el =>
    Array.from(el.attributes).some(a => a.name.startsWith('data-hpe-'))), false);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), withRow);
  assert.deepEqual(await pos(), [0, 40, 6, 120]);
  await history(page, 2, 1);
  await click(page, 'redo');
  await ready(page);
  assert.equal(await source(page), withColumn);
  assert.deepEqual(await pos(), [0, 40, 6, 120]);
  await history(page, 3, 0);

  await preview(page).locator('#first + td').click();
  await status(page, 'tablePosition', /3行目・2列目/);
  await Promise.all([answer(page, false, /2列目の6セル/), clickTableStructure(page, 'column-delete')]);
  await history(page, 3, 0);
  await Promise.all([answer(page, true, /2列目の6セル/), clickTableStructure(page, 'column-delete')]);
  await tableApplied(page);
  assert.equal(await source(page), withRow);
  await history(page, 4, 0);
  await pick(page, '#first', '同じ');
  await clickTableStructure(page, 'column-before');
  await tableApplied(page);
  assert.deepEqual(await preview(page).locator('#target tr').evaluateAll(list => list.map(r => r.cells.length)), [3, 3, 3, 3, 3, 3]);
  assert.equal(await preview(page).locator('#first').evaluate(el => el.previousElementSibling.outerHTML.includes('padding-left: 4px;')), true);
  await click(page, 'undo');
  await ready(page);
  await preview(page).locator('#target tbody tr').nth(1).locator('td').first().click();
  await status(page, 'tablePosition', /4行目・1列目/);
  await Promise.all([answer(page, true, /4行目の2セル/), clickTableStructure(page, 'row-delete')]);
  await tableApplied(page);
  assert.equal(await source(page), withHead);
  await history(page, 5, 0);
});

test('35 空欄セルを位置で選択し日本語と特殊文字を反映', async (page) => {
  const raw = html('<style>td{min-width:60px}tr:first-child td{height:24px}</style><p>別の文章</p>' +
    '<table id="target"><tr><td id="existing">既存の文章</td><td></td></tr><tr><td></td><td></td></tr></table>');
  await paste(page, raw);
  await pick(page, '#existing', '既存の文章');
  await openSelectionPath(page); await tableSelection(page, '表').click();
  await status(page, 'tablePosition', /2行 × 2列/);
  await openDetails(page, 'tablePickerPanel');
  await field(page, 'tableRowNumber').fill('2');
  await field(page, 'tableColumnNumber').fill('2');
  await click(page, 'tablePick');
  await status(page, 'tablePosition', /2行目・2列目/);
  await field(page, 'tableValue').dispatchEvent('compositionstart');
  await field(page, 'tableValue').fill('日本語 <>&');
  assert.equal(await field(page, 'tableApply').isDisabled(), true);
  assert.equal(await tableAction(page, 'row-after').isDisabled(), true);
  await click(page, 'save');
  await status(page, 'status', /未反映/);
  await field(page, 'tableValue').dispatchEvent('compositionend');
  await click(page, 'tableApply');
  await tableApplied(page);
  const expected = raw.replace('<tr><td></td><td></td></tr>', '<tr><td></td><td>日本語 &lt;&gt;&amp;</td></tr>');
  assert.equal(await source(page), expected);
  assert.equal(await preview(page).locator('#target tr').last().locator('td').last().textContent(), '日本語 <>&');
  await history(page, 1, 0);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), raw);
  await click(page, 'redo');
  await ready(page);
  assert.equal(await source(page), expected);
  await pick(page, '#existing', '既存の文章');
  const before = await renderSource(page);
  await manualText(page, '従来の部分更新');
  assert.equal(await renderSource(page), before);
  assert.equal(await source(page), expected.replace('既存の文章', '従来の部分更新'));
  await history(page, 2, 0);
});

test('36 曖昧な表・実行時生成・変化したプレビューを拒否', async (page) => {
  const raw = html('<style>td{min-width:40px;height:24px}</style>' +
    '<table><tr><td id="uneven">不揃い</td><td>二</td></tr><tr><td>一</td></tr></table>' +
    '<table><tr><td id="merged" colspan="2">結合</td></tr></table>' +
    '<table><tr><td><table><tr><td id="nested">入れ子</td></tr></table></td></tr></table>' +
    '<table><tr><td id="omitted">省略<td>二</td></tr></table>' +
    '<table><colgroup><col><col></colgroup><tbody><tr><td id="columns">列定義</td><td>二</td></tr></tbody></table>' +
    '<p id="dynamic"></p><script>document.getElementById("dynamic").innerHTML="<table><tr><td id=generated>生成</td></tr></table>";</script>');
  await paste(page, raw);
  for (const [id, label, reason] of [
    ['uneven', '不揃い', /列数が揃っていない/], ['merged', '結合', /結合指定/], ['nested', '入れ子', /入れ子/],
  ]) {
    await pick(page, '#' + id, label);
    await status(page, 'tablePosition', reason);
    assert.equal(await field(page, 'tableFields').evaluate(el => el.disabled), true);
  }
  await pick(page, '#omitted', '省略');
  await clickTableStructure(page, 'row-after');
  await status(page, 'tableStatus', /タグ境界を安全に特定できません/);
  await pick(page, '#columns', '列定義');
  await status(page, 'tablePosition', /列定義がある/);
  assert.equal(await tableAction(page, 'column-before').isDisabled(), true);
  assert.equal(await tableAction(page, 'row-after').isEnabled(), true);
  assert.equal(await tableAction(page, 'row-delete').isDisabled(), true);
  await (await frame(page)).evaluate(() => document.querySelector('#columns').nextElementSibling.textContent = '表示だけ変更');
  await clickTableStructure(page, 'row-after');
  await status(page, 'tableStatus', /表示中の表と元ソースが一致しない/);
  await history(page, 0, 0);
  assert.equal(await source(page), raw);
  await (await frame(page)).evaluate(() => document.querySelector('#columns').nextElementSibling.textContent = '二');
  await field(page, 'preview').evaluate(iframe => {
    Object.defineProperty(iframe, 'srcdoc', {
      configurable: true,
      set(value) {
        delete this.srcdoc;
        this.srcdoc = value.replace('>列定義</td>', '>再描画時だけ不一致</td>');
      },
    });
  });
  await clickTableStructure(page, 'row-after');
  await status(page, 'tableStatus', /変更後の表を確認できない/);
  await until(async () => assert.equal(await preview(page).locator('#columns').textContent(), '列定義'));
  assert.equal(await preview(page).locator('#columns').locator('xpath=ancestor::table').locator('tr').count(), 1);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  await clickTableStructure(page, 'row-after');
  await tableApplied(page);
  assert.match(await source(page), /列定義<\/td><td>二<\/td><\/tr><tr><td><\/td><td><\/td><\/tr><\/tbody>/);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), raw);
  await trusted(page);
  await preview(page).locator('#generated').click();
  await status(page, 'status', /表編集は資料のJSを停止/);
  assert.equal(await field(page, 'tablePanel').isVisible(), false);
  assert.equal(await source(page), raw);
  await history(page, 0, 1);
});

test('37 一般要素の枠線・既存の片側枠線・対象外ソースと履歴', async (page) => {
  const tag = "<div id=target style='padding: 4px; border-left: 3px dotted #123456'>";
  const raw = '\uFEFF' + html('<style>#target{min-height:80px}#end{height:1800px}.spin{animation:spin 30s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style>' +
    tag + '<p id=title>見出し</p><span class=spin></span></div><p id=sibling>見出し</p><div id=end></div>').replace(/\n/g, '\r\n');
  await loadPayload(page, 'borders.html', Buffer.from(raw));
  await pick(page, '#title', '見出し');
  await openSelectionPath(page); await field(page, 'selectionPath').getByRole('button', { name: 'ブロック' }).last().click();
  await status(page, 'selKindText', /ブロック/);
  assert.equal(await field(page, 'boxWidth').isVisible(),true);
  assert.equal(await field(page, 'boxLayout').locator('summary').count(),0);
  await status(page, 'borderCurrent', /一部・異なる・未対応の枠線（維持）/);
  const toggle=field(page,'borderToggle');
  assert.equal(await toggle.evaluate(el=>el.indeterminate),true);
  assert.equal(await field(page,'borderSettings').isVisible(),false);
  assert.equal(await field(page,'styleApply').isDisabled(),true);
  assert.equal(await source(page),raw);
  await toggle.check();
  assert.equal(await field(page,'borderSettings').isVisible(),true);
  await click(page,'styleClear');
  assert.equal(await toggle.evaluate(el=>el.indeterminate),true);
  assert.equal(await source(page),raw);
  const srcdoc = await renderSource(page);
  const f = await frame(page);
  await f.evaluate(() => {window.qaBorderAnimation = document.querySelector('.spin').getAnimations()[0]});
  await toggle.check();
  await field(page, 'borderKind').selectOption('double');
  await field(page, 'borderWidth').fill('2');
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /二重線は3px以上/);
  assert.equal(await source(page), raw);
  assert.equal(await field(page, 'undo').isDisabled(), true);
  assert.equal(await field(page, 'redo').isDisabled(), true);
  await field(page, 'borderWidth').fill('4');
  await field(page, 'borderColor').fill('#112233');
  await click(page, 'save');
  await status(page, 'status', /未反映の入力/);
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  const allBorder=(width,kind,color)=>['top','right','bottom','left'].map(side=>`border-${side}-width: ${width}px; border-${side}-style: ${kind}; border-${side}-color: ${color};`).join(' ');
  const tag1 = tag.replace("#123456'", "#123456; "+allBorder(4,'double','#112233')+"'");
  const edited = raw.replace(tag, tag1);
  assert.equal(await source(page), edited);
  assert.equal(await renderSource(page), srcdoc);
  assert.equal(await f.evaluate(() => document.querySelector('.spin').getAnimations()[0] === window.qaBorderAnimation), true);
  const styles = () => preview(page).locator('#target').evaluate(el => {const c=getComputedStyle(el);return [c.borderBottomWidth,c.borderBottomStyle,c.borderBottomColor,c.borderLeftWidth,c.borderLeftStyle,c.borderLeftColor]});
  assert.deepEqual(await styles(), ['4px','double','rgb(17, 34, 51)','4px','double','rgb(17, 34, 51)']);
  assert.equal(await toggle.isChecked(),true);
  assert.equal(await field(page,'borderKind').inputValue(),'double');
  assert.equal(await field(page,'borderWidth').inputValue(),'4');
  assert.equal(await field(page,'borderColor').inputValue(),'#112233');
  assert.equal(await field(page,'styleApply').isDisabled(),true);
  await screenshot(page, '19-box-borders');
  await history(page, 1, 0);
  await toggle.uncheck();
  assert.equal(await field(page,'borderSettings').isVisible(),false);
  await toggle.check();
  assert.equal(await field(page,'styleApply').isDisabled(),true);
  await toggle.uncheck();
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  const removed = edited.replace(tag1, tag1.replace(";'","; border-top-style: none; border-right-style: none; border-bottom-style: none; border-left-style: none;'"));
  assert.equal(await source(page), removed);
  assert.deepEqual((await styles()).filter((_,i)=>i===1||i===4), ['none','none']);
  await history(page, 2, 0);
  await click(page, 'undo'); await ready(page);
  assert.equal(await source(page), edited);
  await click(page, 'redo'); await ready(page);
  assert.equal(await source(page), removed);
  assert.deepEqual(await download(page, 'borders_編集済.html'), Buffer.from(removed));

  await pick(page, '#title', '見出し');
  assert.equal(await toggle.isChecked(),false);
  await toggle.check();
  await field(page, 'borderKind').selectOption('dotted');
  await field(page, 'borderWidth').fill('2');
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  const allStyles = () => preview(page).locator('#title').evaluate(el => {
    const c = getComputedStyle(el);
    return [c.borderTopStyle, c.borderRightStyle, c.borderBottomStyle, c.borderLeftStyle];
  });
  assert.deepEqual(await allStyles(), ['dotted', 'dotted', 'dotted', 'dotted']);
  await field(page, 'borderKind').selectOption('dashed');
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  assert.deepEqual(await allStyles(), ['dashed', 'dashed', 'dashed', 'dashed']);
  // An unrelated background edit must not change a partial or unsupported border.
  page.once('dialog', dialog=>dialog.accept());
  await paste(page,html('<p id="partial" style="border-left:3px dotted #123456">片側の枠線</p><p id="unsupported" style="border:4px ridge #123456">未対応の枠線</p>'));
  const borderValues=id=>preview(page).locator(id).evaluate(el=>{
    const c=getComputedStyle(el);
    return ['Top','Right','Bottom','Left'].flatMap(side=>[c['border'+side+'Style'],c['border'+side+'Width'],c['border'+side+'Color']]);
  });
  for(const [id,value] of [['#partial','片側の枠線'],['#unsupported','未対応の枠線']]){
    await pick(page,id,value);
    await until(async()=>assert.equal(await toggle.evaluate(el=>el.indeterminate),true));
    const before=await borderValues(id);
    await field(page,'bgColor').fill('#f0f0f0');
    await click(page,'styleApply');
    await status(page,'styleStatus',/デザインを反映しました/);
    assert.deepEqual(await borderValues(id),before);
    assert.equal(await toggle.evaluate(el=>el.indeterminate),true);
    // Choose off without committing an intermediate uniform border.
    await toggle.check();await toggle.uncheck();
    await click(page,'styleApply');
    await status(page,'styleStatus',/デザインを反映しました/);
    assert.deepEqual((await borderValues(id)).filter((_,i)=>i%3===0),['none','none','none','none']);
  }
});
test('38 見出しの枠線とCSS優先指定による表示差', async (page) => {
  const raw = html('<style>#title{border-bottom:2px dashed #123456 !important}</style><h2 id=title>見出し</h2><p>本文</p>');
  await paste(page, raw);
  await pick(page, '#title', '見出し');
  await field(page,'borderToggle').check();
  await field(page, 'borderWidth').fill('3');
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /表示が異なる場合/);
  const declarations=['top','right','bottom','left'].map(side=>`border-${side}-width: 3px; border-${side}-style: solid; border-${side}-color: #334155;`).join(' ');
  assert.equal(await source(page),raw.replace('<h2 id=title>', '<h2 id=title style="'+declarations+'">'));
  assert.equal(await preview(page).locator('#title').evaluate(el=>getComputedStyle(el).borderBottomStyle), 'dashed');
  await history(page, 1, 0);
  await click(page, 'undo');await ready(page);
  assert.equal(await source(page),raw);
});

test('39 セル罫線・隣接セル維持・履歴と保存', async (page) => {
  const raw = '\uFEFF' + html('<style>table{border-collapse:collapse}td{padding:10px;border:1px solid #999}</style><table id="t"><tr><td id="a">A</td><td id="b">B</td></tr></table>').replace(/\n/g,'\r\n');
  await loadPayload(page,'cell-border.html',Buffer.from(raw));
  await pick(page,'#a','A');
  await openTableBorder(page);
  await field(page,'tableBorder-right').selectOption('set');
  await field(page,'tableBorderWidth').fill('3');
  await field(page,'tableBorderColor').fill('#112233');
  await click(page,'save');await status(page,'status',/未反映/);
  assert.equal(await tableAction(page,'row-after').isDisabled(),true);
  await click(page,'tableBorderApply');await status(page,'status',/罫線を反映しました/);
  const expected=raw.replace('<td id="a">','<td id="a" style="border-right-width: 3px; border-right-style: solid; border-right-color: #112233;">');
  assert.equal(await source(page),expected);
  assert.equal(await preview(page).locator('#b').getAttribute('style'),null);
  await history(page,1,0);
  await click(page,'undo');await ready(page);assert.equal(await source(page),raw);
  await click(page,'redo');await ready(page);assert.equal(await source(page),expected);
  assert.deepEqual(await download(page,'cell-border_編集済.html'),Buffer.from(expected));
});

test('40 表全体・外枠と内側の境界・一括Undo', async (page) => {
  const raw=html('<style>table{border-collapse:collapse}td{padding:12px}</style><table id="t"><tr><td id="a">A</td><td id="b">B</td></tr><tr><td id="c">C</td><td id="d">D</td></tr></table><table id="other"><tr><td>E</td></tr></table>');
  await paste(page,raw);
  await pick(page,'#a','A');await openSelectionPath(page); await tableSelection(page,'表').click();
  await status(page,'selKindText',/^表（table）$/);
  await openTableBorder(page);
  await click(page,'tableBorderOuter');
  await click(page,'tableBorderApply');await status(page,'status',/罫線を反映しました/);
  const expected=await source(page);
  assert.notEqual(expected,raw);
  const styles=()=>preview(page).locator('#t td').evaluateAll(cells=>cells.map(el=>{const c=getComputedStyle(el);return [c.borderTopStyle,c.borderRightStyle,c.borderBottomStyle,c.borderLeftStyle]}));
  assert.deepEqual(await styles(),[['solid','none','none','solid'],['solid','solid','none','none'],['none','none','solid','solid'],['none','solid','solid','none']]);
  assert.equal(await preview(page).locator('#other').getAttribute('style'),null);
  await history(page,1,0);
  await pick(page,'#a','A');await openSelectionPath(page); await tableSelection(page,'表').click();
  await status(page,'selKindText',/^表（table）$/);
  if(!(await field(page,'tableBorderAll').isVisible()))await openTableBorder(page);
  await click(page,'tableBorderAll');await click(page,'tableBorderApply');await status(page,'status',/罫線を反映しました/);
  assert.deepEqual(await styles(),Array.from({length:4},()=>Array(4).fill('solid')));
  await screenshot(page, '20-table-collapse');
  await history(page,2,0);await click(page,'undo');await ready(page);assert.equal(await source(page),expected);
  await click(page,'undo');await ready(page);assert.equal(await source(page),raw);
});

test('41 区切り線の追加・削除・元ソース保持', async (page) => {
  const raw='\uFEFF'+html('<div id="box"><p id="a">A</p><p id="b">B</p></div><p>別の文章</p>').replace(/\n/g,'\r\n');
  await loadPayload(page,'line.html',Buffer.from(raw));await pick(page,'#a','A');
  await click(page,'lineBefore');await status(page,'status',/区切り線を反映しました/);
  const first=raw.replace('<p id="a">','<hr><p id="a">');
  assert.equal(await source(page),first);
  await pick(page,'#a','A');await click(page,'lineAfter');await status(page,'status',/区切り線を反映しました/);
  const second=first.replace('</p><p id="b">','</p><hr><p id="b">');
  assert.equal(await source(page),second);
  await preview(page).locator('#box hr').last().click();await status(page,'selKindText',/区切り線/);
  await screenshot(page, '21-divider');
  await Promise.all([answer(page,true,/区切り線を削除/),click(page,'lineDelete')]);
  await status(page,'status',/区切り線を反映しました/);
  assert.equal(await source(page),first);await history(page,3,0);
  await click(page,'undo');await ready(page);assert.equal(await source(page),second);
  await click(page,'redo');await ready(page);assert.equal(await source(page),first);
  assert.deepEqual(await download(page,'line_編集済.html'),Buffer.from(first));
});

test('42 罫線・区切り線の拒否と正本保護', async (page) => {
  const raw=html('<style>td{padding:10px}</style><table><tr><td id="a" colspan="2">結合</td></tr></table><p id="b">B</p><script>window.demo=1</script>');
  await paste(page,raw);
  await pick(page,'#a','結合');assert.equal(await field(page,'tableBorderPanel').isVisible(),false);
  await pick(page,'#b','B');
  await (await frame(page)).evaluate(()=>document.querySelector('#b').textContent='表示だけ変更');
  await click(page,'lineBefore');await status(page,'lineStatus',/表示中の資料と元ソースが一致しないため中止/);
  assert.equal(await source(page),raw);await history(page,0,0);
  await trusted(page);await pick(page,'#b','B');assert.equal(await field(page,'linePanel').isVisible(),false);
});

test('43 改行で囲まれた区切り線の削除・曖昧な挿入の拒否', async (page) => {
  const divider = '<hr id="existing" style="border: 2px dotted teal">';
  const raw = '\uFEFF' + html('<div>\n  <p>上</p>\n  ' + divider + '\n  <p>下</p>\n</div>' +
    '<div id="ambiguous">直後が曖昧</div></div><p id="omitted">閉じタグ省略').replace(/\n/g, '\r\n');
  await loadPayload(page, 'spaced-divider.html', Buffer.from(raw));
  await preview(page).locator('#existing').click();
  await status(page, 'selKindText', /区切り線/);
  await Promise.all([answer(page, true, /区切り線を削除/), click(page, 'lineDelete')]);
  await status(page, 'status', /区切り線を反映しました/);
  const expected = raw.replace(divider, '');
  assert.equal(await source(page), expected);
  assert.deepEqual(await download(page, 'spaced-divider_編集済.html'), Buffer.from(expected));
  await history(page, 1, 0);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), raw);
  await pick(page, '#ambiguous', '直後が曖昧');
  await click(page, 'lineAfter');
  await status(page, 'lineStatus', /候補が複数/);
  await pick(page, '#omitted', '閉じタグ省略');
  await click(page, 'lineAfter');
  await status(page, 'lineStatus', /終了タグを確認/);
  assert.equal(await source(page), raw);
  await history(page, 0, 1);
});

test('44 分離罫線・内側の個別指定・一括変更の失敗から復元', async (page) => {
  const a = '<td id="a"><strong>装飾</strong>付き</td>';
  const b = '<td id="b"></td>';
  const raw = html('<style>body{margin:0}#start{height:350px}#end{height:1600px}' +
    'table{border-collapse:separate;border-spacing:10px 14px;margin:20px;background:#f1f5f9}' +
    'td{width:100px;height:58px;padding:10px;background:white}</style><div id="start"></div>' +
    '<table><tr>' + a + b + '</tr><tr><td>C</td><td>D</td></tr></table><div id="end"></div>');
  await paste(page, raw);
  const chooseCell = async () => {
    await preview(page).locator('#b').click();
    await status(page, 'tablePosition', /1行目・2列目/);
    if (!(await field(page, 'tableBorderAll').isVisible())) await openTableBorder(page);
  };
  await chooseCell();
  await field(page, 'tableValue').fill('未反映の入力');
  assert.equal(await field(page, 'tableBorderAll').isDisabled(), true);
  await click(page, 'tableClear');
  await field(page, 'tableBorder-left').selectOption('set');
  await field(page, 'tableBorderKind').selectOption('dotted');
  await field(page, 'tableBorderWidth').fill('4');
  await click(page, 'tableBorderApply');
  await status(page, 'status', /罫線を反映しました/);
  const withCell = raw.replace(b, b.replace('>', ' style="border-left-width: 4px; border-left-style: dotted; border-left-color: #334155;">'));
  assert.equal(await source(page), withCell);
  assert.equal(await preview(page).locator('#a strong').textContent(), '装飾');

  await chooseCell();
  await openSelectionPath(page); await tableSelection(page, '表').click();
  await status(page, 'inspectorHeading', /^表$/);
  await openTableBorder(page);
  await field(page, 'tableBorder-horizontal').selectOption('set');
  await field(page, 'tableBorderKind').selectOption('dashed');
  await field(page, 'tableBorderWidth').fill('4');
  await field(page, 'tableBorderColor').fill('#176dac');
  await (await frame(page)).evaluate(() => scrollTo(0, 250));
  await until(async () => assert.equal(await (await frame(page)).evaluate(() => scrollY), 250));
  await field(page, 'preview').evaluate(iframe => {
    Object.defineProperty(iframe, 'srcdoc', {
      configurable: true,
      set(value) {
        delete this.srcdoc;
        this.srcdoc = value.replace('>D</td>', '>候補の不一致</td>');
      },
    });
  });
  await click(page, 'tableBorderApply');
  await status(page, 'tableStatus', /変更後の表を確認できない/);
  await until(async () => assert.equal(await preview(page).locator('td').last().textContent(), 'D'));
  assert.equal(await source(page), withCell);
  assert.equal(await preview(page).locator('#a').getAttribute('style'), null);
  assert.equal(await field(page, 'tableBorder-horizontal').inputValue(), 'set');
  await click(page, 'tableBorderApply');
  await status(page, 'status', /罫線を反映しました/);
  const withHorizontal = await source(page);
  const borderStyles = () => preview(page).locator('td').evaluateAll(cells => cells.map(el => {
    const c = getComputedStyle(el);
    return [c.borderTopStyle, c.borderRightStyle, c.borderBottomStyle, c.borderLeftStyle];
  }));
  assert.deepEqual(await borderStyles(), [
    ['none', 'none', 'dashed', 'none'], ['none', 'none', 'dashed', 'dotted'],
    ['dashed', 'none', 'none', 'none'], ['dashed', 'none', 'none', 'none'],
  ]);
  assert.deepEqual(await preview(page).locator('table').evaluate(el => {
    const c = getComputedStyle(el);
    return [c.borderCollapse, c.borderSpacing];
  }), ['separate', '10px 14px']);
  await screenshot(page, '22-table-separate');
  await history(page, 2, 0);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), withCell);
  await until(async () => assert.equal(await (await frame(page)).evaluate(() => scrollY), 250));
  await click(page, 'redo');
  await ready(page);
  assert.equal(await source(page), withHorizontal);
  await until(async () => assert.equal(await (await frame(page)).evaluate(() => scrollY), 250));

  await chooseCell();
  await openSelectionPath(page); await tableSelection(page, '表').click();
  await status(page, 'inspectorHeading', /^表$/);
  await openTableBorder(page);
  await field(page, 'tableBorder-vertical').selectOption('set');
  await click(page, 'tableBorderApply');
  await status(page, 'status', /罫線を反映しました/);
  assert.deepEqual(await borderStyles(), [
    ['none', 'solid', 'dashed', 'none'], ['none', 'none', 'dashed', 'solid'],
    ['dashed', 'solid', 'none', 'none'], ['dashed', 'none', 'none', 'solid'],
  ]);
  await chooseCell();
  await openSelectionPath(page); await tableSelection(page, '表').click();
  await status(page, 'inspectorHeading', /^表$/);
  await openTableBorder(page);
  await click(page, 'tableBorderNone');
  await click(page, 'tableBorderApply');
  await status(page, 'status', /罫線を反映しました/);
  assert.deepEqual(await borderStyles(), Array.from({ length: 4 }, () => Array(4).fill('none')));
  await history(page, 4, 0);
});

test('45 折り畳み罫線で隣接セル・行の線が残る場合', async (page) => {
  const a = '<td id="a" style="border-right:3px dashed #176dac"><strong>A</strong> 装飾</td>';
  const b = '<td id="b" style="border-left:6px solid #b42318">B</td>';
  const raw = html('<style>table{border-collapse:collapse;margin:24px}td{width:145px;height:64px;padding:12px}' +
    'tr{border-bottom:5px solid #15803d}</style><table><tr>' + a + b + '</tr><tr><td>C</td><td>D</td></tr></table>');
  await paste(page, raw);
  await preview(page).locator('#a').click({ position: { x: 120, y: 15 } });
  await status(page, 'tablePosition', /1行目・1列目/);
  await openTableBorder(page);
  await field(page, 'tableBorder-right').selectOption('none');
  await click(page, 'tableBorderApply');
  await status(page, 'status', /隣接セルや既存CSSにより表示が異なる場合/);
  assert.equal(await source(page), raw.replace(a, a.replace('dashed #176dac"', 'dashed #176dac; border-right-style: none;"')));
  assert.equal(await preview(page).locator('#b').getAttribute('style'), 'border-left:6px solid #b42318');
  assert.equal(await preview(page).locator('#a strong').textContent(), 'A');
  await screenshot(page, '23-table-collapsed-conflict');
  await history(page, 1, 0);
});

test('46 装飾前後の文章を独立編集・装飾と保存バイトの保持', async (page) => {
  const tag='<p id="mixed" style="color:#123456">装飾付きの <strong>文章</strong> です。</p>';
  const raw='\uFEFF'+html('<style>.spin{width:15px;height:15px;animation:spin 30s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style>'+tag+'<p id="other">装飾付きの</p><div class="spin"></div>').replace(/\n/g,'\r\n');
  await loadPayload(page,'mixed.html',Buffer.from(raw));
  const f=await frame(page);
  await f.evaluate(()=>window.qaMixedAnimation=document.querySelector('.spin').getAnimations()[0]);
  const srcdoc=await renderSource(page);
  await pickFragment(page,'#mixed',0,'装飾付きの ');
  await screenshot(page, '24-mixed-text-selection');
  assert.equal(await field(page,'stylePanel').isVisible(),false);
  assert.equal(await field(page,'fragmentHint').isVisible(),true);
  await click(page,'showCode');
  assert.equal(await field(page,'code').evaluate(el=>el.value.slice(el.selectionStart,el.selectionEnd)),'装飾付きの ');
  assert.ok(await field(page, 'code').evaluate(el => el.scrollLeft > 0), 'The selected text on the long source line is brought into view');
  await screenshot(page, '25-mixed-text-source');
  await manualText(page,'修正済み & <例> ');
  const first=raw.replace('>装飾付きの <strong>','>修正済み &amp; &lt;例&gt; <strong>');
  assert.equal(await source(page),first);
  await pick(page,'#mixed strong','文章');
  assert.equal(await field(page,'stylePanel').isVisible(),true);
  await manualText(page,'資料');
  const second=first.replace('<strong>文章</strong>','<strong>資料</strong>');
  await pickFragment(page,'#mixed',2,' です。');
  await manualText(page,' になりました。');
  const third=second.replace('</strong> です。','</strong> になりました。');
  assert.equal(await source(page),third);
  assert.equal(await renderSource(page),srcdoc);
  assert.equal(await f.evaluate(()=>document.querySelector('.spin').getAnimations()[0]===window.qaMixedAnimation),true);
  assert.equal(await preview(page).locator('#mixed strong').textContent(),'資料');
  assert.equal(await preview(page).locator('#other').textContent(),'装飾付きの');
  await history(page,3,0);
  await click(page,'undo');await ready(page);assert.equal(await source(page),second);
  await click(page,'redo');await ready(page);assert.equal(await source(page),third);
  assert.deepEqual(await download(page,'mixed_編集済.html'),Buffer.from(third));
  assert.doesNotMatch(await source(page),/data-hpe-|hpe-mark|HPE_FRAGMENT_/);
});

test('47 同じ文章・コメント・文字参照と入れ子装飾の識別', async (page) => {
  const raw=html('<p id="dup">同じ &amp; <!-- コメント --><strong><em>内側</em></strong>同じ &amp; </p><p>同じ &amp; </p>');
  await paste(page,raw);
  await pickFragment(page, '#dup', 0, '同じ & ');
  await click(page, 'showCode');
  assert.equal(await field(page, 'code').evaluate(el => el.selectionStart), raw.indexOf('同じ &amp; '));
  await pickFragment(page,'#dup',3,'同じ & ');
  await click(page,'showCode');
  const range=await field(page,'code').evaluate(el=>({start:el.selectionStart,text:el.value.slice(el.selectionStart,el.selectionEnd)}));
  assert.equal(range.text,'同じ &amp; ');
  assert.equal(range.start,raw.indexOf('同じ &amp; ',raw.indexOf('</strong>')));
  await manualText(page,'後ろだけ 😀 ');
  const expected=raw.replace('</strong>同じ &amp; ','</strong>後ろだけ 😀 ');
  assert.equal(await source(page),expected);
  await pickFragment(page,'#dup',0,'同じ & ');
  // The unconfirmed draft stays in the modal editor; it cannot be discarded
  // by clicking another fragment, and cancelling keeps source and history.
  await field(page,'preview').focus();
  await page.keyboard.press('Enter');
  const dialog=field(page,'directTextDialog');
  await dialog.waitFor({state:'visible'});
  await field(page,'directTextValue').fill('未反映');
  assert.equal(await source(page),expected);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await source(page),expected);
  await history(page,1,0);
  assert.equal(await page.evaluate(()=>selected?.old ?? null),'同じ & ');
  await pick(page,'#dup em','内側');
  await manualText(page,'内側修正');
  assert.equal(await source(page),expected.replace('<em>内側</em>','<em>内側修正</em>'));
});

test('48 複数行の範囲表示・IMEと確定時のみ反映', async (page) => {
  const long='繰り返しの文章を複数行に折り返して表示します。繰り返しの文章を複数行に折り返して表示します。';
  const raw=html('<style>#wrap{width:150px;font:20px/1.7 sans-serif;overflow-wrap:anywhere}</style><p id="wrap">'+long+'<strong>強調</strong> 最後</p>');
  await paste(page,raw);
  await pickFragment(page,'#wrap',0,long,1);
  await until(async()=>assert.ok(await (await frame(page)).evaluate(()=>Array.from(document.querySelectorAll('hpe-mark')).filter(m=>m.style.display==='block'&&m.style.outline.includes('solid')).length>=2)));
  await field(page,'preview').focus();
  await page.keyboard.press('Enter');
  const dialog=field(page,'directTextDialog');
  await dialog.waitFor({state:'visible'});
  assert.equal(await field(page,'directTextValue').evaluate(el=>el===document.activeElement),true);
  await page.keyboard.press('ControlOrMeta+A');
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.imeSetComposition', { text: 'へんかんちゅう', selectionStart: 7, selectionEnd: 7 });
    assert.equal(await field(page, 'directTextValue').inputValue(), 'へんかんちゅう');
    await delay(550);
    assert.equal(await source(page), raw);
    assert.equal(await field(page, 'directTextApply').isDisabled(), true);
    await cdp.send('Input.insertText', { text: '確定した日本語の文章' });
    await delay(550);
    assert.equal(await source(page), raw);
  } finally {
    await cdp.detach();
  }
  await page.keyboard.press('Control+Enter');
  await dialog.waitFor({state:'hidden'});
  await status(page,'status',/^反映しました。/);
  const edited=raw.replace(long,'確定した日本語の文章');
  assert.equal(await source(page),edited);
  await history(page,1,0);
  await pickFragment(page,'#wrap',2,' 最後');
  await manualText(page,' 最後の文');
  assert.equal(await source(page),edited.replace('</strong> 最後','</strong> 最後の文'));
  await history(page,2,0);
});

test('49 部分文章の安全な拒否・親要素切替・JS実行時の制限', async (page) => {
  const raw=html('<div id="box" style="padding:20px">前の文字 <strong>強調</strong> 後の文字</div><p id="mixed">前 <em>中</em> 後</p><script>window.demo=1</script>');
  await paste(page,raw);
  await pickFragment(page,'#box',0,'前の文字 ');
  await openSelectionPath(page); await field(page,'selectionPath').getByRole('button',{name:'ブロック'}).click();
  await status(page,'selKindText',/ブロック/);
  assert.equal(await field(page,'stylePanel').isVisible(),true);
  await pickFragment(page,'#mixed',0,'前 ');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await field(page,'directTextValue').fill('');
  await page.keyboard.press('Control+Enter');
  await status(page,'directTextError',/空の文章/);
  assert.equal(await field(page,'directTextDialog').isVisible(),true);
  assert.equal(await field(page,'directTextValue').inputValue(),'');
  assert.equal(await source(page),raw);
  await field(page,'directTextValue').fill('修正');
  await (await frame(page)).evaluate(()=>document.querySelector('#mixed em').textContent='プレビューだけ変更');
  await page.keyboard.press('Control+Enter');
  await status(page,'directTextError',/表示要素が変化したため/);
  assert.equal(await field(page,'directTextValue').inputValue(),'修正');
  assert.equal(await source(page),raw);
  await until(async()=>assert.equal(await preview(page).locator('#mixed em').textContent(),'中'));
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await history(page,0,0);
  await trusted(page);
  await clickFragment(page,'#mixed',0);
  await status(page,'status',/直接編集できません/);
  await pick(page,'#mixed em','中');
  assert.equal(await field(page,'stylePanel').isVisible(),true);
  assert.equal(await source(page),raw);
});

test('50 拡大縮小時のクリックと枠の一致・スクロール・表セルへの切替', async (page) => {
  const long = 'クリックした行を確かめるための文章がここで折り返されます。';
  const cell = '<td id="cell">' + long + '<strong>強調</strong> 後ろの文字</td>';
  const raw = html('<style>'+qaFontCss+'body{margin:0}#top{height:280px}#bottom{height:2400px}' +
    '#scroll{width:380px;height:250px;overflow:auto}#scroll>div:first-child{height:100px}' +
    '#scroll>div:last-child{height:540px}#cell{font:21px/1.4 QA;width:240px;padding:12px}</style>' +
    '<div id="top"></div><div id="scroll"><div></div><table><tr>' + cell +
    '<td>隣のセル</td></tr></table><div></div></div><div id="bottom"></div>');
  await paste(page, raw);
  const position = async () => (await frame(page)).evaluate(() => [scrollY, document.querySelector('#scroll').scrollTop]);
  const rectangles = async (index, markKind) => (await frame(page)).evaluate(({ index, markKind }) => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('#cell').childNodes[index]);
    const rectArray = r => [r.x, r.y, r.width, r.height].map(n => Math.round(n * 64) / 64);
    const textRects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0).map(rectArray);
    const outlines = Array.from(document.querySelectorAll('hpe-mark')).filter(m =>
      m.style.display === 'block' && m.style.outlineStyle === markKind).map(m => rectArray(m.getBoundingClientRect()));
    return { textRects, outlines };
  }, { index, markKind });
  const checkMarks = (index, kind) => until(async () => {
    const { textRects, outlines } = await rectangles(index, kind);
    assert.deepEqual(outlines, textRects);
  });
  for (const [scale, index, line, value] of [[0.75, 0, 1, long], [1.25, 2, 0, ' 後ろの文字']]) {
    await field(page, 'zoomLevel').selectOption(String(scale));
    await (await frame(page)).evaluate(() => {
      scrollTo(0, 180);
      document.querySelector('#scroll').scrollTop = 65;
    });
    await until(async () => assert.deepEqual(await position(), [180, 65]));
    const { textRects } = await rectangles(index, 'dashed');
    if (index === 0) assert.ok(textRects.length > 1);
    assert.equal(await field(page, 'preview').evaluate(el => el.style.transform), 'scale(' + scale + ')');
    const { target, position: hit } = await fragmentPosition(page, '#cell', index, line);
    await target.hover({ position: hit });
    const box = await field(page, 'preview').boundingBox();
    const [x, y, width, height] = textRects[line];
    const pointer = [box.x + (x + width / 2) * scale, box.y + (y + height / 2) * scale];
    await page.mouse.move(...pointer);
    await checkMarks(index, 'dashed');
    await page.mouse.click(...pointer);
    await status(page, 'selKindText', /文章の一部分/);
    await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), value));
    assert.equal(await field(page, 'selectionPath').locator('[aria-current]').innerText(), '文章の一部分');
    await checkMarks(index, 'solid');
    if (index === 0) await screenshot(page, '26-mixed-text-wrapped-zoom');
  }
  await manualText(page, ' 後ろだけを変更');
  const edited = raw.replace('</strong> 後ろの文字', '</strong> 後ろだけを変更');
  assert.equal(await source(page), edited);
  await until(async () => assert.deepEqual(await position(), [180, 65]));
  await openSelectionPath(page); await tableSelection(page, '表のセル').click();
  await status(page, 'tablePosition', /1行目・1列目/);
  assert.equal(await field(page, 'tableBorderPanel').isVisible(), true);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), raw);
  await until(async () => assert.deepEqual(await position(), [180, 65]));
  await click(page, 'redo');
  await ready(page);
  assert.equal(await source(page), edited);
  await until(async () => assert.deepEqual(await position(), [180, 65]));
  assert.equal(await field(page, 'zoomLevel').inputValue(), '1.25');
});

test('51 改行文字参照を含む文章の選択・元ソース移動・保存バイト', async (page) => {
  const previous = '  A&#13;B &gt;  ';
  const tag = '<p id="mixed" style="white-space:pre-wrap">' + previous + '<strong>強調</strong> &#13;後ろ</p>';
  const raw = '\uFEFF' + html('<style>#mixed{color:#123456}</style>\n<!-- 原文 -->\n' + tag +
    '\n<script>window.demo = "維持";</script>').replace(/\n/g, '\r\n');
  await loadPayload(page, 'mixed-cr.html', Buffer.from(raw));
  await clickFragment(page, '#mixed', 0);
  await status(page, 'status', /文章を選択しました/);
  await status(page, 'selKindText', /文章の一部分/);
  assert.equal(await page.evaluate(() => selected?.old ?? null), '  A\rB >  ');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  assert.equal(await field(page,'directTextValue').inputValue(),'  A\nB >  ');
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await click(page, 'showCode');
  assert.equal(await field(page, 'code').evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), previous);
  await manualText(page, '  A\nB < 修正  ');
  const expected = raw.replace(previous, '  A\nB &lt; 修正  ');
  assert.equal(await source(page), expected);
  assert.deepEqual(await download(page, 'mixed-cr_編集済.html'), Buffer.from(expected));

  await pickFragment(page, '#mixed', 2, ' \r後ろ');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await field(page,'directTextValue').fill('前と別の修正');
  await (await frame(page)).evaluate(() => {
    const node = document.querySelector('#mixed').lastChild;
    node.replaceWith(node.cloneNode());
  });
  await page.keyboard.press('Control+Enter');
  await status(page,'directTextError',/表示要素が変化したため/);
  assert.equal(await field(page,'directTextValue').inputValue(),'前と別の修正');
  assert.equal(await source(page), expected);
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await history(page, 1, 0);
});

// 0.1 final UI: shared fixture and helpers for cases 52-56.
const uiDeck = html('<style>body{margin:0;font:18px system-ui,sans-serif}.slide{max-width:640px;padding:24px;margin:0 auto}.box{padding:20px;background:#eef3fb}table{border-collapse:collapse;margin-top:16px}td{border:1px solid #94a3b8;padding:8px 14px;min-width:80px;height:24px}</style>' +
  '<section class="slide"><h1 id="title">業務改善報告</h1><p id="lead">窓口業務の<strong>待ち時間</strong>を半減しました。</p><div class="box" id="box"><p id="inner">予約制を導入</p></div>' +
  '<table id="tbl"><tbody><tr><td id="c1">平均待ち時間</td><td id="c2"></td></tr><tr><td id="c3">来庁者数</td><td id="c4">増加</td></tr></tbody></table></section>');
// The control is inside the viewport and is the topmost element at its centre (not covered by a pinned bar).
async function reachable(page, id) {
  const proxy=inspectorProxyId(id);
  if(proxy&&await field(page,proxy).getAttribute('data-target')!==id)return false;
  return page.locator('#' + (proxy||id)).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return r.top >= 0 && r.bottom <= innerHeight && (hit === el || el.contains(hit));
  });
}
const pinnedBars = (page) => page.evaluate(() => {
  const commands=document.getElementById('inspectorCommands');
  return commands.hasAttribute('data-pending')&&commands.offsetParent!==null&&getComputedStyle(document.getElementById('inspectorTop')).position==='sticky'?1:0;
});

test('53 未反映の操作行の固定表示・重なり・状態バー', async (page) => {
  for (const [width, height] of [[1366, 768], [1093, 614]]) {
    await page.setViewportSize({ width, height });
    if (width !== 1366) page.once('dialog', (dialog) => dialog.accept());
    await paste(page, uiDeck);
    await pick(page, '#title', '業務改善報告');
    assert.equal(await pinnedBars(page), 0);
    await openDetails(page,'codePanel');
    await field(page,'code').fill((await field(page,'code').inputValue())+'<!--draft-->');
    assert.equal(await pinnedBars(page),0);
    assert.equal(await field(page,'inspectorApply').isDisabled(),true);
    assert.equal(await field(page,'inspectorClear').isDisabled(),true);
    await click(page,'codeDiscard');
    await field(page,'codePanel').locator('summary').press('Enter');
    await field(page, 'fontSize').fill('40');
    assert.equal(await pinnedBars(page), 1);
    assert.equal(await field(page,'inspectorActionLabel').innerText(),'文字書式');
    assert.equal(await reachable(page, 'styleApply'), true, 'styleApply ' + width);
    assert.equal(await reachable(page, 'fontSize'), true, 'fontSize ' + width);
    await field(page, 'fontSize').fill('999');
    await click(page, 'styleApply');
    await until(async () => assert.equal(await reachable(page, 'styleStatus'), true));
    await field(page, 'fontSize').fill('40');
    await click(page, 'styleApply');
    await status(page, 'styleStatus', /デザインを反映しました/);
    assert.equal(await pinnedBars(page), 0);
    // Box: the layout fields make the card long.
    await preview(page).locator('#box').click({ position: { x: 4, y: 4 } });
    await status(page, 'status', /ブロックを選択しました/);
    await field(page, 'boxHeight').fill('80');
    assert.equal(await reachable(page, 'styleApply'), true, 'box ' + width);
    await click(page, 'styleClear');
    // A cell with text edits on the document; the modal editor stays reachable.
    await pick(page, '#c1', '平均待ち時間');
    await field(page,'preview').focus();await page.keyboard.press('Enter');
    await field(page,'directTextDialog').waitFor({state:'visible'});
    assert.equal(await reachable(page, 'directTextValue'), true, 'cell direct value ' + width);
    await field(page,'directTextValue').fill('変更前の確認');
    assert.equal(await field(page,'directTextDialog').isVisible(),true);
    await page.keyboard.press('Escape');
    await field(page,'directTextDialog').waitFor({state:'hidden'});
    assert.equal(await pinnedBars(page), 0);
    // An empty cell: the cell input is at the top of the table card.
    await preview(page).locator('#c2').click();
    await status(page, 'status', /表のセルを選択しました/);
    await field(page, 'tableValue').fill('—');
    assert.equal(await pinnedBars(page), 1);
    assert.equal(await reachable(page, 'tableApply'), true, 'tableApply ' + width);
    await click(page, 'tableClear');
    // Borders of the cell.
    if (!(await field(page, 'tableBorderAll').isVisible())) await openTableBorder(page);
    await click(page, 'tableBorderAll');
    assert.equal(await pinnedBars(page), 1);
    assert.equal(await reachable(page, 'tableBorderApply'), true, 'tableBorderApply ' + width);
    await click(page, 'tableBorderClear');
    assert.equal(await pinnedBars(page), 0);
  }
  // Narrow layout: the page scrolls and the status bar is pinned to the bottom.
  await page.setViewportSize({ width: 760, height: 900 });
  page.once('dialog', (dialog) => dialog.accept());
  await paste(page, uiDeck);
  await pick(page, '#title', '業務改善報告');
  await field(page, 'fontSize').fill('40');
  await field(page, 'fontSize').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  assert.equal(await reachable(page, 'styleApply'), true, 'narrow styleApply');
  const footerTop = await page.locator('footer').evaluate((el) => el.getBoundingClientRect().top);
  const barBottom = await page.locator('#inspectorCommands').evaluate((el) => el.getBoundingClientRect().bottom);
  assert.ok(barBottom <= footerTop + 1, 'pinned bar overlaps the status bar');
  // Tab order is unchanged: from the font size field the next stops stay inside the design card.
  await field(page, 'fontSize').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.closest('#stylePanel') !== null), true);
});

test('52 キー操作・保存の抑止・入力欄の標準動作・直接編集の確定', async (page) => {
  const raw = uiDeck;
  let downloads = 0;
  page.on('download', () => downloads++);
  await paste(page, raw);
  await pick(page, '#title', '業務改善報告');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await field(page,'directTextValue').fill('業務改善報告（案）');
  // Ctrl+S during direct editing: the browser save is suppressed and the draft is kept.
  await page.keyboard.press('Control+s');
  await status(page,'directTextError',/確定またはキャンセル/);
  await delay(300);
  assert.equal(downloads, 0);
  assert.equal(await field(page,'directTextValue').inputValue(),'業務改善報告（案）');
  await page.keyboard.press('Control+Enter');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await status(page, 'status', /^反映しました。/);
  // Ctrl+S saves the edited document under the usual name.
  await field(page, 'diff').focus();
  const event = page.waitForEvent('download');
  await page.keyboard.press('Control+s');
  assert.equal((await event).suggestedFilename(), 'pasted_編集済.html');
  await status(page, 'status', /「pasted_編集済\.html」として保存を開始しました/);
  // Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z outside text fields move through the history.
  await field(page, 'diff').focus();
  await page.keyboard.press('Control+z');
  await ready(page);
  await history(page, 0, 1);
  assert.equal(await source(page), raw);
  await page.keyboard.press('Control+y');
  await ready(page);
  await history(page, 1, 0);
  await page.keyboard.press('Control+z');
  await ready(page);
  await history(page, 0, 1);
  await page.keyboard.press('Control+Shift+z');
  await ready(page);
  await history(page, 1, 0);
  const edited = await source(page);
  // Inside a text field the browser keeps its own undo; the document history does not move.
  await pick(page, '#lead strong', '待ち時間');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await page.keyboard.press('End');
  await page.keyboard.type('X');
  await page.keyboard.press('Control+z');
  await delay(200);
  await history(page, 1, 0);
  assert.equal(await source(page), edited);
  assert.equal(await field(page,'directTextValue').inputValue(),'待ち時間');
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  // While a dialog is open nothing is saved.
  await click(page, 'paste');
  assert.equal(await field(page, 'pasteDialog').isVisible(), true);
  const before = downloads;
  await page.keyboard.press('Control+s');
  await delay(300);
  assert.equal(downloads, before);
  await page.keyboard.press('Escape');
});

test('54 未選択・編集不可・サンプル表示の案内', async (page) => {
  // The sample is a real editable document. Reopening via Help must protect unsaved work.
  assert.equal(await field(page, 'sampleBadge').isVisible(), true);
  assert.equal(await field(page, 'emptyTitle').innerText(), 'サンプル資料を表示しています');
  assert.equal(await field(page, 'emptyOpen').isVisible(), true);
  assert.equal(await field(page, 'emptyPaste').isVisible(), true);
  assert.equal(await field(page, 'stylePanel').isVisible(), false);
  assert.equal(await page.locator('[data-card=text]').isVisible(), false);
  await click(page, 'emptyPaste');
  assert.equal(await field(page, 'pasteDialog').isVisible(), true);
  await page.keyboard.press('Escape');
  await field(page,'pasteDialog').waitFor({state:'hidden'});
  await settledLoad(page);
  const sampleSource=await source(page);
  const pickPracticeText=async(selector,expected)=>{
    await settledLoad(page);
    await clickPreviewPoint(page,selector,Number(await field(page,'zoomLevel').inputValue()),true);
    await until(async()=>assert.equal(await page.evaluate(()=>selected?.old??null),expected,
      selector+' selection: '+await field(page,'status').innerText()));
  };
  await staticPage(page,1,5);
  await pickPracticeText('#practiceWelcome','ここを編集してみましょう。');
  await fillDesign(page,{fontSize:'26'});
  await click(page,'helpOpen');
  await Promise.all([answer(page,false,/破棄/),click(page,'helpSample')]);
  assert.equal(await source(page),sampleSource);
  await click(page,'helpClose');
  await field(page,'helpDialog').waitFor({state:'hidden'});
  await until(async()=>assert.equal(await field(page,'helpOpen').evaluate(el=>el===document.activeElement),true));
  assert.equal(await field(page,'fontSize').inputValue(),'26');
  await click(page,'styleClear');
  await pickPracticeText('#practiceWelcome','ここを編集してみましょう。');
  await manualText(page,'練習しました。');
  assert.match(await source(page),/練習しました。/);
  await history(page,1,0);
  await click(page,'undo');await until(async()=>assert.equal(await source(page),sampleSource));
  await click(page,'redo');await until(async()=>assert.match(await source(page),/練習しました。/));
  await click(page,'helpOpen');
  await Promise.all([answer(page,false,/破棄/),click(page,'helpSample')]);
  assert.equal(await field(page,'helpDialog').isVisible(),true);
  assert.match(await source(page),/練習しました。/);
  await Promise.all([answer(page,true,/破棄/),click(page,'helpSample')]);
  await field(page,'helpDialog').waitFor({state:'hidden'});
  await settledLoad(page);
  await until(async()=>assert.equal(await source(page),sampleSource));
  await history(page,0,0);await staticPage(page,1,5);
  await click(page,'pageNext');await staticPage(page,2,5);
  await pickPracticeText('#practiceText','窓口の受付時間をお知らせします。');
  await fillDesign(page,{fontSize:'26'});
  await click(page,'styleApply');await history(page,1,0);
  assert.equal(await preview(page).locator('#practiceText').evaluate(el=>getComputedStyle(el).fontSize),'26px');
  await click(page,'pageNext');await staticPage(page,3,5);
  const image=preview(page).locator('#practiceImage');
  await image.evaluate(el=>el.decode());
  await settledLoad(page);
  await clickPreviewPoint(page,'#practiceImage',Number(await field(page,'zoomLevel').inputValue()));
  await status(page,'inspectorHeading',/^画像$/);
  const replacement=await imageData(page,'image/png',30,20);
  await chooseImage(page,replacement,'practice.png');
  await field(page,'imageSize').fill('200');
  await click(page,'imageApply');await status(page,'imageStatus',/画像を反映しました/);
  assert.equal(await image.getAttribute('src'),replacement);
  await history(page,2,0);
  await click(page,'pageNext');await staticPage(page,4,5);
  await pickPracticeText('#practiceBox','移動できる文章');
  await openTextBoxLayout(page);
  await field(page,'textBoxWidth').fill('320');
  await click(page,'textBoxApply');await history(page,3,0);
  assert.equal(await preview(page).locator('#practiceBox').evaluate(el=>el.getBoundingClientRect().width),320);
  await pickPracticeText('#practiceSpaceAnchor','この段落を選び、［段落の後に空白］で高さ30px程度の空白を追加してみましょう。');
  await until(async()=>assert.equal(await field(page,'spaceFlowPick').isEnabled(),true));
  await click(page,'pageNext');await staticPage(page,5,5);
  assert.equal(await preview(page).locator('#practiceSave').isVisible(),true);
  const editedSample=await source(page);
  const downloaded=await download(page,'sample_編集済.html');
  assert.equal(downloaded.toString('utf8'),editedSample);
  assert.doesNotMatch(editedSample,/id="startupNotice"|hpe-mark/);
  await click(page,'helpOpen');
  await Promise.all([answer(page,true,/破棄/),click(page,'helpSample')]);
  await settledLoad(page);await staticPage(page,1,5);
  assert.equal(await source(page),sampleSource);
  await history(page,0,0);
  const raw = uiDeck.replace('</section>', '<button id="b">詳細</button></section>');
  await paste(page, raw);
  assert.equal(await field(page, 'sampleBadge').isVisible(), false);
  assert.equal(await field(page, 'emptyTitle').innerText(), 'プレビューで直したい文字・画像・表をクリック');
  assert.equal(await field(page, 'emptyOpen').isVisible(), false);
  // R4: one code button beside the selection chip.
  await pick(page, '#title', '業務改善報告');
  assert.equal(await field(page, 'showCode').isVisible(), true);
  assert.equal(await field(page, 'showElementCode').isVisible(), false);
  assert.equal(await page.locator('.inspHead #showCode').count(), 1);
  await preview(page).locator('#box').click({ position: { x: 4, y: 4 } });
  await status(page, 'status', /ブロックを選択しました/);
  assert.equal(await field(page, 'showCode').isVisible(), false);
  assert.equal(await field(page, 'showElementCode').isVisible(), true);
  // A part that cannot be edited: reason and next steps appear in the panel.
  await preview(page).locator('#b').click();
  await status(page, 'status', /直接編集できません/);
  assert.equal(await field(page, 'emptyTitle').innerText(), 'この部分は直接編集できません');
  assert.match(await field(page, 'emptyReason').innerText(), /HTMLソースで編集/);
  assert.equal(await field(page, 'emptyStopJs').isVisible(), false);
  await click(page, 'emptyOpenCode');
  assert.equal(await field(page, 'codePanel').getAttribute('open'), '');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'code');
  // With the document's JS running, a table cannot be edited: offer to stop JS.
  await trusted(page);
  await preview(page).locator('#c2').click();
  await status(page, 'status', /表編集は資料のJSを停止/);
  assert.equal(await field(page, 'emptyStopJs').isVisible(), true);
  await click(page, 'emptyStopJs');
  await ready(page);
  await status(page, 'mode', /通常編集/);
  assert.equal(await field(page, 'emptyTitle').innerText(), 'プレビューで直したい文字・画像・表をクリック');
  // R8: the image card uses its own button; the file input stays available.
  assert.equal(await field(page, 'imageFile').count(), 1);
  assert.equal(await field(page, 'imagePick').count(), 1);
});

test('55 読み込み時の自動幅合わせ・手動倍率・部分更新後の倍率維持', async (page) => {
  const transform = () => field(page, 'preview').evaluate((el) => el.style.transform);
  const scale = async () => { const m = (await transform()).match(/scale\(([\d.]+)\)/); return m ? Number(m[1]) : 1; };
  const wide = html('<style>body{margin:0}.slide{width:1600px;height:600px;background:#eef}</style><div class="slide"><p>広い資料</p></div>');
  const narrow = html('<style>body{margin:0;font:18px sans-serif}#box{width:400px;padding:16px;background:#eef}</style><div id="box"><p id="t">狭い資料</p></div>');
  const growing = html('<style>body{margin:0}</style><p>画像で広がる資料</p><img alt="" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221800%22 height=%2240%22/%3E">');
  // Wide document: shrunk once to fit.
  await loadPayload(page, 'wide.html', wide);
  await until(async () => assert.ok((await scale()) < 1));
  await until(async () => assert.ok(await (await frame(page)).evaluate(() => document.scrollingElement.scrollWidth - innerWidth <= 1)));
  const fitted = await scale();
  // Narrow document after a wide one: back to 100%.
  await loadPayload(page, 'narrow.html', narrow);
  await delay(300);
  assert.equal(await transform(), '');
  // Narrow -> wide.
  await loadPayload(page, 'wide.html', wide);
  await until(async () => assert.equal(await scale(), fitted));
  // A manual 50% is not inherited: the next document is judged from 100%.
  await field(page, 'zoomLevel').selectOption('0.5');
  await loadPayload(page, 'narrow.html', narrow);
  await delay(300);
  assert.equal(await transform(), '');
  await field(page, 'zoomLevel').selectOption('0.5');
  await loadPayload(page, 'wide.html', wide);
  await until(async () => assert.equal(await scale(), fitted));
  // A document that becomes wider after loading follows while it is still untouched.
  await loadPayload(page, 'growing.html', growing);
  await until(async () => assert.ok((await scale()) < 1));
  // A partial update that keeps the preview session does not resume auto-fit.
  await loadPayload(page, 'narrow.html', narrow);
  await delay(300);
  assert.equal(await transform(), '');
  await preview(page).locator('#box').click({ position: { x: 4, y: 4 } });
  await status(page, 'status', /ブロックを選択しました/);
  await field(page, 'boxWidth').fill('2400');
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /反映しました/);
  await until(async () => assert.ok(await (await frame(page)).evaluate(() => document.scrollingElement.scrollWidth > innerWidth)));
  await delay(400);
  assert.equal(await transform(), '', 'zoom is kept after a partial update');
  // Undo re-renders the preview; the zoom is kept as before.
  await click(page, 'undo');
  await ready(page);
  assert.equal(await transform(), '');
});

test('56 選択対象別の編集パネル・詳細の折りたたみ・未反映入力とエラー', async (page) => {
  const raw = uiDeck;
  await paste(page, raw);
  await pick(page, '#title', '業務改善報告');
  assert.equal(await field(page, 'inspectorHeading').innerText(), '文章');
  assert.equal(await field(page,'stylePanel').evaluate(el=>el.localName),'section');
  assert.equal(await field(page,'stylePanelLabel').evaluate(el=>el.localName),'h3');
  assert.match(await field(page, 'styleFontFamily').innerText(), /system-ui/);
  for(const id of ['textAssistToggle','textAssistCard','value','live','apply'])
    assert.equal(await field(page,id).count(),0,id+' must not exist');
  assert.equal(await field(page,'selectionPath').isVisible(),false);
  assert.equal(await field(page,'inspectorDelete').isVisible(),true);
  assert.equal(await field(page,'inspectorDelete').getAttribute('aria-label'),'文章を削除');
  assert.equal(await field(page,'textDelete').isVisible(),false);
  assert.equal(await field(page,'inspectorCommands').isVisible(),true);
  assert.equal(await field(page,'inspectorApply').isDisabled(),true);
  assert.equal(await field(page,'inspectorClear').isDisabled(),true);
  assert.equal(await field(page,'inspectorDelete').getAttribute('data-target'),'textDelete');
  assert.equal(await field(page,'inspectorDelete').isDisabled(),false);
  assert.equal(await field(page,'inspectorApply').getAttribute('data-target'),'styleApply');
  assert.equal(await field(page,'inspectorClear').getAttribute('data-target'),'styleClear');
  assert.equal(await field(page,'styleApply').isVisible(),false);
  for (const id of ['fontSize', 'fontColor', 'fontWeightSeg', 'fontStyleSeg', 'underlineSeg', 'textAlignSeg', 'lineHeight', 'lineBefore', 'lineAfter']) {
    assert.equal(await field(page, id).isVisible(), true, id);
  }
  assert.equal(await field(page,'rangeFontFamily').isVisible(),false);
  for(const id of ['bgColor','opacitySlider','borderRadius','borderToggle']){
    assert.equal(await field(page,id).isVisible(),true,id);
  }
  assert.equal(await field(page,'backgroundHead').innerText(),'背景');
  assert.equal(await field(page,'borderHead').innerText(),'枠線');
  assert.equal(await page.locator('#backgroundLayout #bgColor').count(),1);
  assert.equal(await page.locator('#backgroundLayout #opacitySlider').count(),1);
  assert.equal(await page.locator('#borderLayout #borderRadius').count(),1);
  assert.equal(await page.locator('#borderLayout #borderToggle').count(),1);
  assert.equal(await page.locator('#backgroundLayout summary,#borderLayout summary').count(),0);
  assert.equal(await field(page,'opacitySlider').getAttribute('aria-label'),'全体の不透明度（%）');
  assert.equal(await field(page,'borderSettings').isVisible(),false);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  await field(page, 'lineHeight').fill('1.6');
  await field(page, 'opacitySlider').fill('90');
  assert.equal(await field(page,'inspectorApply').isDisabled(),false);
  assert.equal(await field(page,'inspectorClear').isDisabled(),false);
  assert.equal(await field(page,'inspectorDelete').isDisabled(),true);
  assert.equal(await field(page, 'inspectorPending').isVisible(), true);
  assert.equal(await field(page,'backgroundLayout').isVisible(),true);
  assert.equal(await field(page,'borderLayout').isVisible(),true);
  assert.equal(await field(page, 'lineHeight').inputValue(), '1.6');
  assert.equal(await field(page, 'opacitySlider').inputValue(), '90');
  await Promise.all([answer(page, false, /反映していない入力/), preview(page).locator('#c2').click()]);
  assert.equal(await field(page, 'inspectorHeading').innerText(), '文章');
  assert.equal(await field(page, 'lineHeight').inputValue(), '1.6');
  await click(page, 'panelClose');
  await click(page, 'panelTab');
  assert.equal(await field(page, 'lineHeight').inputValue(), '1.6');
  await field(page,'inspectorClear').press('Enter');
  assert.equal(await field(page, 'inspectorPending').isVisible(), false);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'inspectorHeading');
  assert.equal(await field(page,'inspectorApply').isDisabled(),true);
  assert.equal(await field(page,'inspectorClear').isDisabled(),true);
  await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  for(const [id,target] of [['inspectorApply','styleApply'],['inspectorClear','styleClear'],['inspectorDelete','textDelete']]){
    assert.equal(await field(page,id).getAttribute('data-target'),target);
    assert.equal(await field(page,id).isDisabled(),true);
  }
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>document.activeElement.id),'stage');
  assert.equal(await field(page,'inspectorDelete').isDisabled(),false);
  // R7: the out-of-range field is marked and named; nothing changes.
  await field(page, 'fontSize').fill('999');
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /^文字サイズが範囲外です。1〜300の範囲で入力してください。/);
  assert.equal(await field(page, 'fontSize').getAttribute('aria-invalid'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'fontSize');
  assert.equal(await source(page), raw);
  assert.equal(await field(page, 'undo').isDisabled(), true);
  await field(page, 'fontSize').fill('40');
  assert.equal(await field(page, 'fontSize').getAttribute('aria-invalid'), null);
  await field(page,'inspectorApply').press('Enter');
  await status(page, 'styleStatus', /デザインを反映しました/);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'inspectorHeading');
  // Relevant dimensions come first for a box; typography and line height are absent.
  await preview(page).locator('#box').click({ position: { x: 4, y: 4 } });
  await status(page, 'status', /ブロックを選択しました/);
  assert.equal(await field(page, 'inspectorHeading').innerText(), 'ブロック');
  assert.equal(await field(page,'stylePanelLabel').isVisible(),false);
  assert.equal(await field(page,'boxLayoutHead').innerText(),'サイズ');
  assert.equal(await field(page,'boxLayout').locator('summary').count(),0);
  assert.equal(await field(page, 'boxWidth').isVisible(), true);
  assert.equal(await field(page, 'boxHeight').isVisible(), true);
  assert.equal(await field(page,'fontSize').isVisible(),false);
  for(const id of ['bgColor','opacitySlider','borderRadius','borderToggle']){
    assert.equal(await field(page,id).isVisible(),true,id);
  }
  await pick(page, '#title', '業務改善報告');
  assert.equal(await field(page, 'lineHeight').isVisible(), true);
  await preview(page).locator('#c2').click();
  await status(page, 'inspectorHeading', /^表のセル$/);
  assert.equal(await field(page, 'tableValue').isVisible(), true);
  assert.equal(await field(page, 'tableWidth').isVisible(), false);
  assert.equal(await tableAction(page, 'row-after').isVisible(), false);
  await openDetails(page, 'tablePickerPanel');
  assert.equal(await tableAction(page, 'row-after').isVisible(), true);
  await openSelectionPath(page);
  await field(page,'selectionPath').locator('button').last().press('Tab');
  await until(async()=>assert.equal(await field(page,'selectionPath').isVisible(),false));
  await openSelectionPath(page);
  await page.keyboard.press('Escape');
  assert.equal(await field(page,'selectionPath').isVisible(),false);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'selectionPathToggle');
  await openSelectionPath(page); await tableSelection(page, '表').click();
  await status(page, 'inspectorHeading', /^表$/);
  assert.equal(await field(page, 'tableWidth').isVisible(), true);
  assert.equal(await field(page, 'tableValue').isVisible(), false);
  assert.equal(await field(page, 'tableBorderAll').isVisible(), false);
  assert.equal(await field(page, 'tableRowNumber').isVisible(), false);
  const tableDetails=field(page,'tableBorderPanel').locator('summary');
  await tableDetails.press('Enter');
  assert.equal(await field(page,'tableBorderPanel').getAttribute('open'),'');
  await tableDetails.press('Space');
  assert.equal(await field(page,'tableBorderPanel').getAttribute('open'),null);
  await openTableBorder(page);
  const beforeBorder = await source(page);
  await click(page, 'tableBorderAll');
  await field(page, 'tableBorderWidth').fill('20');
  await field(page, 'tableBorderPanel').locator('summary').press('Enter');
  assert.equal(await field(page,'tableBorderPanel').getAttribute('open'),'');
  assert.equal(await field(page,'tableBorderWidth').isVisible(),true);
  assert.equal(await field(page, 'tableBorderWidth').inputValue(), '20');
  assert.equal(await field(page, 'inspectorPending').isVisible(), true);
  await click(page, 'tableBorderApply');
  await status(page, 'tableStatus', /太さが範囲外です。1〜12の範囲で入力してください。/);
  assert.equal(await field(page, 'tableBorderWidth').getAttribute('aria-invalid'), 'true');
  assert.equal(await source(page), beforeBorder);
});

async function chooseBlock(page, label = '段落', tag = 'p') {
  await openSelectionPath(page); await tableSelection(page, label).last().click();
  await status(page, 'selKindText', new RegExp('^' + label + '（' + tag + '）$'));
  assert.equal(await field(page, 'value').count(), 0);
  assert.equal(await field(page, 'stylePanel').isVisible(), true);
  assert.equal(await field(page, 'boxLayout').isVisible(), false);
}

test('57 段落全体の選択・文字と枠線・保存バイト・履歴', async (page) => {
  const first = '窓口業務の';
  const long = first + '手続きにかかる時間を見直し、資料の説明を読みやすくします。'.repeat(3);
  const tag = "<P id=lead\r\n class='lead' data-note='A &amp; B'>";
  const raw = '\uFEFF' + html('<style>.lead{width:345px;color:#334155;font-size:20px;animation:pulse 30s linear infinite}' +
    '@keyframes pulse{from{opacity:.85}to{opacity:1}}</style>\n' +
    '<section><!--保全-->' + tag + long + '<strong data-note="keep">待ち時間を半減</strong>します。&#x21;</P></section>' +
    '<script>window.docStarted=true</script>').replace(/\r?\n/g, '\r\n');
  await page.setViewportSize({ width: 1366, height: 850 });
  await loadPayload(page, 'paragraph.html', raw);
  await pickFragment(page, '#lead', 0, long, 1);
  assert.deepEqual(await field(page, 'selectionPath').locator('button').allTextContents(), ['セクション', '段落']);
  await status(page, 'fragmentHint', /［親要素を選択］の［段落］/);
  const marks = () => preview(page).locator('hpe-mark').evaluateAll(nodes =>
    nodes.filter(node => node.style.display === 'block' && node.style.outlineStyle === 'solid').length);
  await until(async () => assert.ok(await marks() >= 2));
  await screenshot(page, '27-f1-fragment-path');

  const selectParagraph = () => chooseBlock(page);
  await selectParagraph();
  await until(async () => assert.equal(await marks(), 1));
  await status(page, 'blockHint', /装飾部分に個別の書式がある場合、その部分は変わりません/);
  assert.equal(await field(page, 'fontSize').getAttribute('placeholder'), '20');
  assert.equal(await field(page, 'fontColor').getAttribute('placeholder'), '#334155');
  assert.equal(await field(page, 'lineHeight').isVisible(), true);
  assert.equal(await field(page, 'fontWeightSeg').isVisible(), true);
  await click(page, 'showElementCode');
  const revealedTag = () => field(page, 'code').evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd));
  assert.equal(await revealedTag(), tag.replace(/\r\n/g, '\n'));
  await field(page, 'codePanel').locator('summary').click();

  await fillDesign(page, { fontSize: '28', fontColor: '#254080', textAlign: 'center' });
  await field(page,'borderToggle').check();
  assert.equal(await pinnedBars(page), 1);
  assert.equal(await reachable(page, 'styleApply'), true);
  await Promise.all([answer(page, false, /反映していない入力/), preview(page).locator('#lead strong').click()]);
  await status(page, 'selKindText', /段落（p）/);
  assert.equal(await field(page, 'fontSize').inputValue(), '28');
  assert.equal(await source(page), raw);
  await field(page, 'zoomLevel').selectOption('0.75');
  const srcdoc = await renderSource(page);
  const paragraph = preview(page).locator('#lead');
  const clock = () => paragraph.evaluate(el => el.getAnimations()[0].currentTime);
  await paragraph.evaluate(el => { el.getAnimations()[0].currentTime = 6000; });
  const before = await clock();
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  const declarations=['top','right','bottom','left'].map(side=>`border-${side}-width: 1px; border-${side}-style: solid; border-${side}-color: #334155;`).join(' ');
  const finalTag=tag.slice(0,-1)+' style="font-size: 28px; color: #254080; text-align: center; '+declarations+'">';
  const expected = raw.replace(tag, finalTag);
  assert.equal(await source(page), expected);
  assert.equal(await renderSource(page), srcdoc);
  assert.ok(await clock() >= before);
  assert.equal(await field(page, 'zoomLevel').inputValue(), '0.75');
  assert.equal(await field(page, 'fontSize').getAttribute('placeholder'), '28');
  assert.equal(await field(page, 'fontColor').getAttribute('placeholder'), '#254080');
  await status(page, 'textAlignNow', /中央/);
  assert.deepEqual(await paragraph.evaluate(el => {
    const c = getComputedStyle(el);
    return [c.fontSize, c.color, c.textAlign, c.borderBottomStyle];
  }), ['28px', 'rgb(37, 64, 128)', 'center', 'solid']);
  await click(page, 'showElementCode');
  assert.equal(await revealedTag(), finalTag.replace(/\r\n/g, '\n'));
  await field(page, 'codePanel').locator('summary').click();
  await screenshot(page, '28-f1-paragraph-style');

  await history(page, 1, 0);
  await click(page, 'undo'); await ready(page);
  assert.equal(await source(page), raw);
  await history(page, 0, 1);
  await click(page, 'redo'); await ready(page);
  assert.equal(await source(page), expected);
  const saved = await download(page, 'paragraph_編集済.html');
  assert.deepEqual(saved, Buffer.from(expected));
  await Promise.all([answer(page, true, /原本との差分や未反映の入力/), loadPayload(page, 'paragraph_編集済.html', saved)]);
  await field(page, 'zoomLevel').selectOption('1');
  await pick(page, '#lead strong', '待ち時間を半減');
  await status(page, 'selKindText', /強調（strong）/);
  await selectParagraph();
  assert.equal(await field(page, 'fontSize').getAttribute('placeholder'), '28');
  assert.equal(await source(page), expected);
  await history(page, 0, 0);
});

test('58 段落と部分文章の連続編集・既存styleの表記・子要素のCSS', async (page) => {
  const css = '<style>.fixed{font-size:17px;color:#ad2060}</style>';
  const emphasize = '<em class="fixed" data-note="A &amp; B" onclick="return false">強調</em>';
  const fixtures = [
    ['<p id=quoted style=\'letter-spacing:1px\' title="残す">', '<p id=quoted style=\'letter-spacing:1px; font-size: 32px; color: #123456;\' title="残す">'],
    ['<p id=unquoted style=letter-spacing:1px title="残す">', '<p id=unquoted style="letter-spacing:1px; font-size: 32px; color: #123456;" title="残す">'],
    ['<p id=bare style title="残す">', '<p id=bare style="font-size: 32px; color: #123456;" title="残す">'],
  ];
  const raw = html(css + fixtures.map(([tag]) => tag + '前&amp;' + emphasize + '後</p>').join(''));
  await paste(page, raw);
  let expected = raw;
  for (const [[tag, nextTag], id] of fixtures.map((pair, i) => [pair, ['quoted', 'unquoted', 'bare'][i]])) {
    const selector = '#' + id;
    const changeText = async () => {
      await pickFragment(page, selector, 0, '前&');
      await status(page, 'fragmentHint', /この部分の文字だけを変えます。.*［親要素を選択］の［段落］/);
      await manualText(page, '先&');
      expected = expected.replace((id === 'unquoted' ? tag : nextTag) + '前&amp;', (id === 'unquoted' ? tag : nextTag) + '先&amp;');
      assert.equal(await source(page), expected);
    };
    if (id === 'unquoted') await changeText();
    await pick(page, selector + ' em', '強調');
    await chooseBlock(page);
    await status(page, 'blockHint', /個別の書式/);
    await fillDesign(page, { fontSize: '32', fontColor: '#123456' });
    await click(page, 'styleApply');
    await status(page, 'styleStatus', /デザインを反映しました/);
    expected = expected.replace(tag, nextTag);
    assert.equal(await source(page), expected);
    assert.deepEqual(await preview(page).locator(selector + ' em').evaluate(el => {
      const c = getComputedStyle(el);
      return [c.fontSize, c.color, el.hasAttribute('onclick')];
    }), ['17px', 'rgb(173, 32, 96)', false]);
    if (id !== 'unquoted') await changeText();
  }
  await pick(page, '#bare em', '強調');
  await chooseBlock(page);
  await fillDesign(page, { fontWeight: 'bold', fontStyle: 'italic', underline: 'underline',
    lineHeight: '1.5', bgColor: '#ffeedd', opacity: '80', borderRadius: '6' });
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  expected = expected.replace(fixtures[2][1], fixtures[2][1].replace('color: #123456;',
    'color: #123456; background-color: #ffeedd; font-weight: bold; font-style: italic; ' +
    'text-decoration-line: underline; line-height: 1.5; opacity: 0.8; border-radius: 6px;'));
  assert.deepEqual(await preview(page).locator('#bare').evaluate(el => {
    const c = getComputedStyle(el);
    return [c.fontWeight, c.fontStyle, c.textDecorationLine, c.lineHeight, c.backgroundColor, c.opacity, c.borderRadius];
  }), ['700', 'italic', 'underline', '48px', 'rgb(255, 238, 221)', '0.8', '6px']);
  await history(page, 7, 0);
  assert.deepEqual(await download(page, 'pasted_編集済.html'), Buffer.from(expected));
});

test('59 段落の厳密照合・拒否後の原本と履歴・直接クリックと資料JS', async (page) => {
  const raw = html('<script>document.documentElement.dataset.jsRan="yes"</script>' +
    '<p id="mixed" style="color: teal">前 <strong><em>中</em></strong> 後</p>');
  await paste(page, raw);
  const documentRoot = preview(page).locator('html');
  const paragraph = preview(page).locator('#mixed');
  assert.equal(await field(page, 'preview').getAttribute('sandbox'), 'allow-scripts');
  assert.match(await preview(page).locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'), /default-src 'none'.*script-src 'nonce-.*connect-src 'none'/);
  assert.equal(await documentRoot.getAttribute('data-js-ran'), null);
  await clickParagraphBlank(paragraph);
  await status(page, 'selKindText', /^未選択$/);
  assert.equal(await preview(page).locator('hpe-mark[style*="dashed"][style*="display: block"]').count(), 0);
  await pickFragment(page, '#mixed', 0, '前 ');
  // The outer window must reject a valid session from the wrong sender,
  // and the actual preview must not select a block without a parent request.
  await page.evaluate(() => {
    const iframe = document.querySelector('#preview');
    const key = /nonce-([a-f0-9]+)/.exec(iframe.srcdoc)[1];
    window.postMessage({ key, kind: 'unselected' }, '*');
  });
  await paragraph.evaluate(el => {
    const attr = el.getAttributeNames().find(name => name.startsWith('data-hpe-'));
    parent.postMessage({ key: 'wrong-session', kind: 'unselected' }, '*');
    parent.postMessage({ key: attr.slice('data-hpe-'.length), kind: 'selected',
      id: el.getAttribute(attr), selection: 'block', value: null }, '*');
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))));
  await status(page, 'selKindText', /文章の一部分/);
  await chooseBlock(page);
  // Create a redo entry so a failed update must preserve both history counters.
  await field(page, 'fontSize').fill('26'); await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  await click(page, 'undo'); await ready(page);
  await history(page, 0, 1);

  const changes = [
    el => el.replaceChild(el.firstChild.cloneNode(), el.firstChild), // Identical markup, different reference.
    el => el.append(el.firstChild), // Same child references in a different order.
    el => {
      const em = el.querySelector('em'), italic = document.createElement('i');
      italic.textContent = em.textContent;
      em.replaceWith(italic); // Change deep structure while keeping the text.
    },
    el => { el.querySelector('em').firstChild.data = '表示側だけの文'; },
    el => el.querySelector('em').setAttribute('title', '表示側だけの属性'),
    el => el.setAttribute('style', 'color: red'),
    el => el.after(el.cloneNode(true)), // Ambiguous generated ID.
    el => el.replaceWith(el.cloneNode(true)), // Unique candidate, different registered element.
  ];
  for (const change of changes) {
    await pick(page, '#mixed em', '中');
    await chooseBlock(page);
    await paragraph.evaluate(change);
    await field(page, 'fontSize').fill('30');
    await click(page, 'styleApply');
    await status(page, 'status', /^表示要素が変化したため更新を中止しました。$/);
    assert.equal(await source(page), raw);
    await history(page, 0, 1);
    assert.equal(await paragraph.count(), 1);
  }
  await trusted(page);
  assert.equal(await documentRoot.getAttribute('data-js-ran'), 'yes');
  await clickFragment(page, '#mixed', 0);
  await status(page, 'selKindText', /^未選択$/);
  await pick(page, '#mixed em', '中');
  assert.equal(await field(page, 'selectionPath').isVisible(), false);
  assert.equal(await field(page, 'blockHint').isVisible(), false);
  assert.equal(await source(page), raw);
  await history(page, 0, 1);
});

test('60 段落の前後に区切り線・挿入バイト・曖昧な位置と対象外の構造', async (page) => {
  const paragraph = '<p id="mixed">前 <strong>中</strong> 後</p>';
  const raw = '\uFEFF' + html('<section>\n' + paragraph + '\n</section>' +
    '<blockquote id="ambiguous">前 <em>強調</em> 後</blockquote></blockquote>' +
    '<ul><li id="item">項目 <em>強調</em></li></ul>' +
    '<p id="omitted">前 <em>強調</em> 後').replace(/\n/g, '\r\n');
  await loadPayload(page, 'block-line.html', raw);
  const selectParagraph = async () => {
    await pickFragment(page, '#mixed', 0, '前 ');
    await chooseBlock(page);
  };
  const before = raw.replace(paragraph, '<hr>' + paragraph);
  const after = before.replace(paragraph, paragraph + '<hr>');
  for (const [id, expected] of [['lineBefore', before], ['lineAfter', after]]) {
    await selectParagraph();
    await click(page, id);
    await status(page, 'status', /区切り線を反映しました/);
    assert.equal(await source(page), expected);
  }
  await history(page, 2, 0);
  await click(page, 'undo'); await ready(page);
  assert.equal(await source(page), before);
  await click(page, 'redo'); await ready(page);
  assert.equal(await source(page), after);
  await pick(page, '#ambiguous em', '強調');
  await chooseBlock(page, '引用', 'blockquote');
  await click(page, 'lineAfter');
  await status(page, 'lineStatus', /候補が複数/);
  await pick(page, '#omitted em', '強調');
  await chooseBlock(page);
  await click(page, 'lineAfter');
  await status(page, 'lineStatus', /終了タグを確認/);
  await pick(page, '#item em', '強調');
  await chooseBlock(page, '箇条書き', 'li');
  assert.equal(await field(page, 'linePanel').isVisible(), false);
  assert.deepEqual(await download(page, 'block-line_編集済.html'), Buffer.from(after));
  await history(page, 2, 0);
});

test('61 F1対象タグ・対象外の既存操作・開始タグの拒否', async (page) => {
  const eligible = [
    ...[1, 2, 3, 4, 5, 6].map(n => ['h' + n, '見出し', '', '']),
    ['li', '箇条書き', '<ul>', '</ul>'], ['dt', '用語', '<dl>', '</dl>'],
    ['dd', '説明', '<dl>', '</dl>'], ['blockquote', '引用', '', ''],
    ['figcaption', '図の説明', '<figure>', '</figure>'],
    ['caption', '表の題', '<table>', '<tr><td>セル</td></tr></table>'],
  ];
  const boldOnly = '<p id="decorated" data-keep="A &amp; B"><strong>重要なお知らせ</strong></p>';
  const raw = html('<section>' + boldOnly + '<p id="leaf">文章だけ</p>' +
    '<div id="box">箱の文字 <strong>強調</strong> 後</div>' +
    '<p><span id="inline">前 <em class="keep">強調</em> 後</span></p>' +
    '<table><tr><td id="cell">前 <em>強調</em> 後</td></tr></table>' +
    '<p id="bad" class="first" CLASS="second">前 <em>強調</em> 後</p></section>' +
    eligible.map(([tag, , before, after]) => before + '<' + tag + ' id="' + tag + '">前 <em>強調</em></' + tag + '>' + after).join(''));
  await paste(page, raw);
  for (const [tag, label] of eligible) {
    await pick(page, '#' + tag + ' > em', '強調');
    await chooseBlock(page, label, tag);
    if (tag === 'caption') assert.equal(await field(page, 'tablePanel').isVisible(), false);
  }
  await pickFragment(page, '#bad', 0, '前 ');
  await status(page, 'fragmentHint', /^この部分の文字だけを変えます。$/);
  await openSelectionPath(page); await tableSelection(page, '段落').click();
  await status(page, 'status', /開始タグを安全に特定できません/);
  await history(page, 0, 0);
  await pick(page, '#leaf', '文章だけ');
  assert.equal(await field(page, 'value').count(), 0);
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  assert.equal(await field(page,'directTextValue').inputValue(),'文章だけ');
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await pickFragment(page, '#box', 0, '箱の文字 ');
  await status(page, 'fragmentHint', /^この部分の文字だけを変えます。$/);
  await openSelectionPath(page); await tableSelection(page, 'ブロック').click();
  await status(page, 'selKindText', /ブロック（div）/);
  assert.equal(await field(page, 'boxLayout').isVisible(), true);
  await pickFragment(page, '#inline', 0, '前 ');
  assert.deepEqual(await field(page, 'selectionPath').locator('button').allTextContents(), ['セクション', '段落']);
  await status(page, 'fragmentHint', /^この部分の文字だけを変えます。全体の書式は、［親要素を選択］の［段落］から変更できます。$/);
  await pickFragment(page, '#cell', 0, '前 ');
  await status(page, 'fragmentHint', /^この部分の文字だけを変えます。$/);
  await openSelectionPath(page); await tableSelection(page, '表のセル').click();
  await status(page, 'selKindText', /表のセル（td）/);
  assert.equal(await field(page, 'tablePanel').isVisible(), true);
  await pick(page, '#decorated strong', '重要なお知らせ');
  assert.deepEqual(await field(page, 'selectionPath').locator('button').allTextContents(), ['セクション', '段落']);
  assert.equal(await field(page, 'stylePanel').isVisible(), true);
  await field(page, 'fontSize').fill('31'); await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  const expected = raw.replace('<strong>重要なお知らせ', '<strong style="font-size: 31px;">重要なお知らせ');
  assert.deepEqual(await download(page, 'pasted_編集済.html'), Buffer.from(expected));
  await history(page, 1, 0);
});

test('62 表の寸法入力・ソース保全・履歴・保存', async (page) => {
  const raw = '\uFEFF' + html('<style>td{border:1px solid;padding:4px}</style><table id="target" style="width: 180px; height: 80px;"><tr><td id="cell">確認</td><td>同じ</td></tr></table>\n<table id="other"><tr><td>確認</td></tr></table><script>window.demo=1;</script>').replace(/\n/g, '\r\n');
  const expected = raw.replace('width: 180px; height: 80px;', 'width: 180px; height: 80px; width: 300px; height: 140px;');
  await loadPayload(page, 'table-size.html', Buffer.from(raw));
  await field(page, 'zoomLevel').selectOption('1');
  await pick(page, '#cell', '確認');
  assert.equal(await field(page, 'tableSizePanel').isVisible(), false);
  await openSelectionPath(page); await tableSelection(page, '表').click();
  await status(page, 'tableSizeCurrent', /CSS計算値：180 × 80 px/);
  await field(page, 'tableWidth').fill('300');
  await field(page, 'tableHeight').fill('140');
  await status(page, 'editState', /未反映/);
  assert.equal(await field(page, 'tableBorderAll').isDisabled(), true);
  assert.equal(await field(page, 'code').getAttribute('readonly'), '');
  assert.equal(await source(page), raw);
  await click(page, 'tableSizeApply');
  await status(page, 'status', /表のサイズを反映しました/);
  assert.equal(await source(page), expected);
  await history(page, 1, 0);
  assert.deepEqual(await download(page, 'table-size_編集済.html'), Buffer.from(expected));
  await click(page, 'undo'); await history(page, 0, 1); assert.equal(await source(page), raw);
  await ready(page);
  await click(page, 'redo'); await history(page, 1, 0); assert.equal(await source(page), expected);
  await ready(page);
  await pick(page, '#cell', '確認');
  await openSelectionPath(page); await tableSelection(page, '表').click();
  await status(page, 'tableSizeCurrent', /CSS計算値：300 × 140 px/);
  await field(page, 'tableWidth').fill('300');
  await click(page, 'tableSizeApply');
  await status(page, 'tableStatus', /変更はありません/);
  assert.equal(await source(page), expected);
  await history(page, 1, 0);
});

test('63 表の寸法入力・固定単位確認・制約・拒否・取消', async (page) => {
  const raw = html('<style>#target{width:240px!important}td{min-width:100px;padding:4px}</style><table id="target" style="width: 100%;"><tr><td id="cell">確認</td><td>同じ</td></tr></table><table id="unsupported"><tr><td id="merged" colspan="2">結合</td></tr></table>');
  await paste(page, raw);
  await field(page, 'zoomLevel').selectOption('1');
  await pick(page, '#cell', '確認'); await openSelectionPath(page); await tableSelection(page, '表').click();
  await status(page, 'tableSizeCurrent', /CSS計算値：240 ×/);
  await field(page, 'tableWidth').fill('0');
  await click(page, 'tableSizeApply');
  await status(page, 'tableStatus', /範囲外/);
  assert.equal(await source(page), raw);
  await field(page, 'tableWidth').fill('10');
  page.once('dialog', d => d.dismiss());
  await click(page, 'tableSizeApply');
  assert.equal(await source(page), raw);
  await click(page, 'tableSizeClear');
  await history(page, 0, 0);
  await field(page, 'tableWidth').fill('10');
  page.once('dialog', d => d.accept());
  await click(page, 'tableSizeApply');
  await status(page, 'status', /表示が指定と異なります/);
  assert.equal(await source(page), raw.replace('width: 100%;', 'width: 100%; width: 10px;'));
  await history(page, 1, 0);
  await pick(page, '#merged', '結合'); await openSelectionPath(page); await tableSelection(page, '表').click();
  await status(page, 'tablePosition', /結合指定/);
  assert.equal(await field(page, 'tableSizePanel').isVisible(), false);
  await history(page, 1, 0);
});

test('64 表サイズの未反映ラベルとCSS変形警告', async (page) => {
  const raw = html('<style>#target{transform:scale(.5);transform-origin:top left}</style><table id="target" style="width: 180px; height: 80px;"><tr><td id="cell">確認</td></tr></table>');
  await paste(page, raw);
  await field(page, 'zoomLevel').selectOption('1');
  await pick(page, '#cell', '確認'); await openSelectionPath(page); await tableSelection(page, '表').click();
  const label=field(page,'tableSizePanel').locator('.actLabel');
  assert.equal(await label.evaluate(el=>getComputedStyle(el).visibility),'hidden');
  await field(page,'tableWidth').fill('300');
  assert.equal(await label.evaluate(el=>getComputedStyle(el).visibility),'visible');
  await click(page,'tableSizeClear');
  assert.equal(await label.evaluate(el=>getComputedStyle(el).visibility),'hidden');
  await field(page,'tableWidth').fill('300');
  await click(page,'tableSizeApply');
  await status(page,'status',/CSSの変形・拡縮により表示外寸がレイアウト寸法と異なります/);
  assert.equal(await source(page),raw.replace('height: 80px;','height: 80px; width: 300px;'));
  await history(page,1,0);
});

test('65 表の正常なボックス寸法差を変形警告にしない', async (page) => {
  const raw=html('<style>table{box-sizing:content-box;border:4px solid;padding:6px;border-collapse:separate}</style><table style="width: 180px; height: 80px;"><tr><td id="cell">確認</td></tr></table>');
  await paste(page,raw); await field(page,'zoomLevel').selectOption('0.5');
  const cell=preview(page).locator('#cell');
  await cell.scrollIntoViewIfNeeded();
  const rect=await cell.evaluate(el=>{const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}});
  const box=await field(page,'preview').boundingBox();
  await page.mouse.click(box.x+rect.x*0.5,box.y+rect.y*0.5);
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.old ?? null),'確認'));
  await openSelectionPath(page); await tableSelection(page,'表').click();
  await field(page,'tableWidth').fill('300'); await click(page,'tableSizeApply');
  await status(page,'status',/表のサイズを反映しました/);
  assert.doesNotMatch(await field(page,'status').innerText(),/CSSの変形・拡縮により/);
  assert.equal(await source(page),raw.replace('height: 80px;','height: 80px; width: 300px;'));
  await history(page,1,0);
});

const resizeTable = (style = 'width: 180px; height: 80px;') =>
  '<table id="resizeTarget" style="' + style + '"><tr><td id="resizeCell">表の値</td><td>B</td></tr></table>';
const resizeHandle = (page, axis) => preview(page).locator('hpe-table-resize [data-axis="' + axis + '"]');
const resizeGhost = (page) => preview(page).locator('hpe-table-resize [data-ghost]');
const resizeLabel = (page) => preview(page).locator('hpe-table-resize [data-dimensions]');

async function framePoint(page, selector, zoom, scroll = false) {
  const target = preview(page).locator(selector);
  if (scroll) await target.scrollIntoViewIfNeeded();
  const point = await target.evaluate(el => {
    const { left, top, width, height } = el.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  });
  const box = await field(page, 'preview').boundingBox();
  return { x: box.x + point.x * zoom, y: box.y + point.y * zoom };
}

async function clickPreviewPoint(page, selector, zoom = 1, textPoint = false) {
  const target = preview(page).locator(selector);
  await target.scrollIntoViewIfNeeded();
  // Verify both sides of the iframe boundary and wait for stable geometry.
  // Only pre-click checks are retried; the real click is sent exactly once.
  const snapshot=async()=>{
    const inner=await target.evaluate((el,textPoint)=>{
      const r=el.getBoundingClientRect();
      let point=r;
      if(textPoint){
        // Long block boxes can extend far beyond the rendered text or viewport.
        // Use a visible text rectangle rather than the center of the block.
        const node=el.firstChild;
        if(node?.nodeType!==3)throw Error('Expected a text node');
        const range=document.createRange();range.selectNodeContents(node);
        point=Array.from(range.getClientRects()).find(b=>b.width>0&&b.height>0&&
          b.right>0&&b.left<innerWidth&&b.bottom>0&&b.top<innerHeight);
        if(!point)throw Error('No visible text rectangle');
      }
      const x=textPoint?(Math.max(0,point.left)+Math.min(innerWidth,point.right))/2:r.left+r.width/2;
      const y=textPoint?(Math.max(0,point.top)+Math.min(innerHeight,point.bottom))/2:r.top+r.height/2;
      const hit=document.elementFromPoint(x,y);
      return {rect:[r.left,r.top,r.width,r.height],x,y,hit:hit===el||el.contains(hit),
        hovered:el.matches(':hover'),hitTarget:hit?hit.localName+(hit.id?'#'+hit.id:''):null};
    },textPoint);
    const outer=await field(page,'preview').evaluate((el,{inner,zoom})=>{
      const r=el.getBoundingClientRect(),x=r.left+inner.x*zoom,y=r.top+inner.y*zoom;
      const hit=document.elementFromPoint(x,y);
      return {rect:[r.left,r.top,r.width,r.height],x,y,hit:hit===el,scale:el.clientWidth?r.width/el.clientWidth:0,
        hitTarget:hit?hit.localName+(hit.id?'#'+hit.id:''):null};
    },{inner,zoom});
    return {inner,outer};
  };
  await until(async()=>{
    const before=await snapshot();
    assert.ok(before.inner.hit&&before.outer.hit&&Math.abs(before.outer.scale-zoom)<.01,
      'Preview target is not reachable: '+selector+' '+JSON.stringify(before));
    await page.mouse.move(before.outer.x,before.outer.y);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const after=await snapshot();
    assert.deepEqual(after.inner.rect,before.inner.rect,'Document target moved: '+selector);
    assert.deepEqual([after.inner.x,after.inner.y],[before.inner.x,before.inner.y],'Click point moved: '+selector);
    assert.deepEqual(after.outer.rect,before.outer.rect,'Preview moved: '+selector);
    assert.ok(after.inner.hit&&after.outer.hit&&after.inner.hovered&&Math.abs(after.outer.scale-zoom)<.01,
      'Pointer did not reach '+selector+': '+JSON.stringify(after));
  });
  await page.mouse.down();
  await page.mouse.up();
}

async function selectResizeTable(page, zoom = 1, cell = '#resizeCell', expected = '表の値') {
  await field(page, 'zoomLevel').selectOption(String(zoom));
  await clickPreviewPoint(page, cell, zoom);
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), expected));
  await openSelectionPath(page); await tableSelection(page, '表').last().click();
  await status(page, 'selKindText', /表（table）/);
}

async function beginResize(page, axis, zoom = 1, overlay = 'hpe-table-resize', target = null) {
  const selector = overlay + ' [data-axis="' + axis + '"]';
  const handle = preview(page).locator(selector);
  const handleSize = axis === 'move' ? 22 : 14;
  // The old handle may still be visible while the iframe receives its new
  // permit after a zoom/layout or selection change. Wait for the expected
  // screen size, two rendering frames, and actual pointer hover before pressing.
  const point = await until(async () => {
    await handle.waitFor({ state: 'visible', timeout: 500 });
    const size = () => handle.evaluate(el => {
      const r = el.getBoundingClientRect();
      return [r.width, r.height];
    });
    const checkSize = async () => {
      const [width, height] = await size();
      assert.ok(Math.abs(width * zoom - handleSize) < .05 && Math.abs(height * zoom - handleSize) < .05,
        'Handle has not reached the requested zoom');
    };
    await checkSize();
    await handle.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await checkSize();
    const point = await framePoint(page, selector, zoom);
    if (target) {
      const { left, top, right, bottom } = await target.evaluate(el => el.getBoundingClientRect().toJSON());
      const frameBox = await field(page, 'preview').boundingBox();
      const x = (point.x - frameBox.x) / zoom, y = (point.y - frameBox.y) / zoom;
      const allowance = overlay === 'hpe-text-move' ? handleSize / zoom : 0;
      assert.ok(x > left - allowance && x < right + allowance && y > top - allowance && y < bottom + allowance,
        'The move handle belongs to the selected element');
    }
    await page.mouse.move(point.x, point.y);
    assert.ok(await handle.evaluate(el => el.matches(':hover')), 'Pointer did not reach the handle');
    return point;
  });
  await page.mouse.down();
  return point;
}

async function moveResize(page, point, dx, dy, zoom = 1) {
  await page.mouse.move(point.x + dx * zoom, point.y + dy * zoom);
  await resizeGhost(page).waitFor({ state: 'visible' });
}

test('66 表の3方向ハンドル・仮枠・軸ごとの反映・連続操作と履歴', async (page) => {
  const raw = html(resizeTable() + '<p id="after">本文</p>');
  await paste(page, raw);
  await clickPreviewPoint(page, '#resizeCell');
  await status(page, 'selKindText', /表のセル/);
  assert.equal(await resizeHandle(page, 'both').isVisible(), false);
  await openSelectionPath(page); await tableSelection(page, '表').click();
  let current = raw;
  for (const [axis, dx, dy, label, patch] of [
    ['width', 40, 24, '220 × 80 px', ' width: 220px;'],
    ['height', 32, 28, '220 × 108 px', ' height: 108px;'],
    ['both', 20, 12, '240 × 120 px', ' width: 240px; height: 120px;'],
    ['both', 16, 0, '256 × 120 px', ' width: 256px;'],
  ]) {
    const point = await beginResize(page, axis);
    await moveResize(page, point, dx, dy);
    assert.equal(await resizeLabel(page).textContent(), label);
    assert.equal(await source(page), current);
    assert.equal(await preview(page).locator('#resizeTarget').getAttribute('style'), /style="([^"]+)"/.exec(current)[1]);
    await page.mouse.up();
    await status(page, 'status', /表のサイズを反映しました/);
    current = current.replace(/style="([^"]+)"/, (_, style) => 'style="' + style + patch + '"');
    assert.equal(await source(page), current);
    assert.equal(await resizeHandle(page, 'both').isVisible(), false);
    await selectResizeTable(page);
  }
  await history(page, 4, 0);
  const point = await beginResize(page, 'both');
  await page.mouse.up();
  await resizeHandle(page, 'both').waitFor({ state: 'visible' });
  await history(page, 4, 0);
  const second = await beginResize(page, 'both');
  assert.deepEqual(second, point);
  await moveResize(page, second, 16, 12);
  await page.mouse.move(second.x, second.y);
  await page.mouse.up();
  await resizeHandle(page, 'both').waitFor({ state: 'visible' });
  assert.equal(await resizeGhost(page).isVisible(), false);
  await history(page, 4, 0);
  assert.equal(await source(page), current);
});

test('67 6倍率の枠との一致・一定のハンドル寸法・ポインター差分', async (page) => {
  const raw = html(resizeTable());
  for (const zoom of [.25, .5, .75, 1, 1.5, 2]) {
    if (zoom !== .25) page.once('dialog', dialog => dialog.accept());
    await paste(page, raw);
    await selectResizeTable(page, zoom);
    const doc = await frame(page);
    for (const axis of ['width', 'height', 'both']) {
      await resizeHandle(page, axis).waitFor({ state: 'visible' });
      const rects = await doc.evaluate(axis => {
        const rect = element => {
          const { left, top, width, height } = element.getBoundingClientRect();
          return { left, top, width, height };
        };
        return {
          table: rect(document.querySelector('#resizeTarget')),
          box: rect(document.querySelector('hpe-mark[style*="solid"]')),
          handle: rect(document.querySelector('hpe-table-resize').shadowRoot.querySelector('[data-axis="' + axis + '"]')),
        };
      }, axis);
      const { table, box, handle } = rects;
      assert.deepEqual(box, table);
      assert.ok(Math.abs(handle.width * zoom - 14) < .05);
      assert.ok(Math.abs(handle.height * zoom - 14) < .05);
      assert.ok(Math.abs(handle.left + handle.width / 2 - (table.left + table.width * (axis === 'height' ? .5 : 1))) < .05);
      assert.ok(Math.abs(handle.top + handle.height / 2 - (table.top + table.height * (axis === 'width' ? .5 : 1))) < .05);
    }
    const point = await beginResize(page, 'both', zoom);
    await moveResize(page, point, 40, 20, zoom);
    assert.equal(await resizeLabel(page).textContent(), '220 × 100 px');
    await page.mouse.up();
    await status(page, 'status', /表のサイズを反映しました/);
    assert.equal(await source(page), raw.replace('height: 80px;', 'height: 80px; width: 220px; height: 100px;'));
    await history(page, 1, 0);
  }
});

test('68 変形が相殺された表・個別変形・CSS zoom・対象外の表と資料JS', async (page) => {
  const settings = [
    ['#wrap{transform:scale(2);transform-origin:top left}#resizeTarget{transform:scale(.5);transform-origin:top left}', true],
    ['#resizeTarget{translate:12px 0}', false],
    ['#wrap{rotate:1deg}', false],
    ['#wrap{scale:1.1}', false],
    ['#wrap{zoom:.8}', false],
  ];
  for (const [css, cancelsOut] of settings) {
    await paste(page, html('<style>' + css + '</style><div id="wrap">' + resizeTable() + '</div>'));
    await selectResizeTable(page);
    // Wait for the parent permit to arrive before asserting the handles stay hidden.
    await preview(page).locator('hpe-table-resize').waitFor({ state: 'attached' });
    assert.equal(await resizeHandle(page, 'both').isVisible(), false);
    assert.equal(await field(page,'inspectorApply').getAttribute('data-target'),'tableSizeApply');
    assert.equal(await field(page,'inspectorApply').isVisible(),true);
    if (cancelsOut) {
      await status(page, 'tableSizeCurrent', /表示外寸：180 × 80 px/);
      assert.doesNotMatch(await field(page, 'tableSizeCurrent').innerText(), /変形/);
    }
  }
  for (const table of [
    '<table><tr><td id="merged" colspan="2">結合</td></tr></table>',
    '<table><tr><td><table><tr><td id="merged">結合</td></tr></table></td></tr></table>',
  ]) {
    await paste(page, html(table));
    await selectResizeTable(page, 1, '#merged', '結合');
    assert.equal(await field(page, 'tableSizePanel').isVisible(), false);
    assert.equal(await resizeHandle(page, 'both').isVisible(), false);
  }
  await paste(page, html(resizeTable() + '<script>document.body.insertAdjacentHTML("beforeend","<table><tr><td id=dynamic>動的</td></tr></table>");</script>'));
  await selectResizeTable(page);
  page.once('dialog', dialog => dialog.accept());
  await click(page, 'trusted');
  await ready(page);
  await preview(page).locator('#dynamic').click();
  await status(page, 'status', /表編集は資料のJSを停止/);
  assert.equal(await resizeHandle(page, 'both').isVisible(), false);
});

test('69 資料と入れ子のスクロール・クリップされたハンドル・移動中の取消', async (page) => {
  const raw = html('<div style="height:1230px"></div><div id="container" style="width:155px;height:130px;overflow:auto"><div style="height:90px"></div>' +
    resizeTable() + '<div style="height:180px;width:380px"></div></div><div style="height:1100px"></div>');
  await paste(page, raw);
  await selectResizeTable(page);
  const doc = await frame(page);
  await doc.evaluate(() => {
    window.scrollTo(0, 1180);
    document.querySelector('#container').scrollTo(44, 85);
  });
  await resizeHandle(page, 'both').waitFor({ state: 'visible' });
  let point = await beginResize(page, 'both');
  await moveResize(page, point, -28, 16);
  await doc.evaluate(() => { document.querySelector('#container').scrollTop += 10; });
  await resizeGhost(page).waitFor({ state: 'hidden' });
  await page.mouse.up();
  await history(page, 0, 0);
  point = await beginResize(page, 'both');
  await moveResize(page, point, -28, 16);
  await doc.evaluate(() => window.scrollBy(0, 10));
  await resizeGhost(page).waitFor({ state: 'hidden' });
  await page.mouse.up();
  await history(page, 0, 0);
  assert.equal(await source(page), raw);
  await doc.evaluate(() => { document.querySelector('#container').scrollLeft = 0; });
  await resizeHandle(page, 'width').waitFor({ state: 'hidden' });
  await resizeHandle(page, 'both').waitFor({ state: 'hidden' });
  await resizeHandle(page, 'height').waitFor({ state: 'visible' });
  await doc.evaluate(() => window.scrollTo(0, 0));
  await resizeHandle(page, 'height').waitFor({ state: 'hidden' });
});

async function exerciseResizeCancellation(page, cancel, zoom = 1) {
  const point = await beginResize(page, 'both', zoom);
  await moveResize(page, point, 32, 24, zoom);
  await cancel();
  await resizeGhost(page).waitFor({ state: 'hidden' });
  await page.mouse.up();
}

test('70 Esc・pointercancel・lostpointercapture・blur・ウィンドウとプレビューのリサイズ', async (page) => {
  const raw = html(resizeTable());
  await paste(page, raw);
  await selectResizeTable(page);
  const doc = await frame(page);
  await doc.evaluate(() => document.addEventListener('pointerdown', e => { window.qaPointerId = e.pointerId; }, true));
  await exerciseResizeCancellation(page, () => page.keyboard.press('Escape'));
  await exerciseResizeCancellation(page, () => doc.evaluate(() => {
    const shadow = document.querySelector('hpe-table-resize').shadowRoot;
    shadow.querySelector('[data-axis="both"]').dispatchEvent(new PointerEvent('pointercancel', { pointerId: window.qaPointerId }));
  }));
  await exerciseResizeCancellation(page, () => doc.evaluate(() => {
    const handle = document.querySelector('hpe-table-resize').shadowRoot.querySelector('[data-axis="both"]');
    if (!handle.hasPointerCapture(window.qaPointerId)) throw Error('No capture to release');
    handle.releasePointerCapture(window.qaPointerId);
  }).then(() => page.mouse.move(480, 340)));
  await exerciseResizeCancellation(page, () => page.evaluate(() => document.querySelector('#open').focus()));
  await exerciseResizeCancellation(page, () => page.setViewportSize({ width: 1360, height: 1050 }));
  await exerciseResizeCancellation(page, () => field(page, 'stage').evaluate(el => { el.style.height = '300px'; el.style.flex = 'none'; }));
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

test('71 倍率・選択・資料切替・JS切替・未反映入力と再描画の競合', async (page) => {
  const raw = html('<div>' + resizeTable() + '</div>');
  await paste(page, raw);
  await selectResizeTable(page);
  await exerciseResizeCancellation(page, () => field(page, 'zoomLevel').selectOption('1.5'));
  await exerciseResizeCancellation(page, () => field(page, 'tableWidth').fill('430'), 1.5);
  await resizeHandle(page, 'both').waitFor({ state: 'hidden' });
  assert.equal(await field(page, 'tableWidth').inputValue(), '430');
  await click(page, 'tableSizeClear');
  // The selection path is closed during the drag, so getByRole cannot see its buttons; use a CSS locator.
  await exerciseResizeCancellation(page, () => field(page, 'selectionPath').locator('button', { hasText: /^ブロック$/ }).evaluate(el => el.click()), 1.5);
  await status(page, 'selKindText', /ブロック/);
  await selectResizeTable(page);
  page.once('dialog', dialog => dialog.accept());
  await exerciseResizeCancellation(page, () => field(page, 'trusted').evaluate(el => el.click()));
  await ready(page);
  assert.equal(await resizeHandle(page, 'both').isVisible(), false);
  assert.equal(await source(page), raw);
  await click(page, 'safe');
  await ready(page);
  await selectResizeTable(page);
  const replacement = html('<p>切替後</p>');
  await exerciseResizeCancellation(page, () => field(page, 'file').setInputFiles({
    name: 'switch-during-drag.html', mimeType: 'text/html', buffer: Buffer.from(replacement),
  }));
  await ready(page);
  await until(async () => assert.equal(await source(page), replacement));
  await history(page, 0, 0);
});

test('72 保存・Undo/Redoとの競合、BOM/CRLF・他のバイト・別名保存と再読込', async (page, tmp) => {
  const raw = '\uFEFF' + html('<style>@keyframes qa{to{opacity:.7}}#animation{animation:qa 1s infinite}</style>\n' +
    resizeTable() + '\n<p id="animation">演出</p><table><tr><td>別の表</td></tr></table><script>window.demo = 1;</script>').replace(/\n/g, '\r\n');
  const expected = raw.replace('height: 80px;', 'height: 80px; width: 212px; height: 104px;');
  await loadPayload(page, 'table-drag.html', Buffer.from(raw));
  await selectResizeTable(page);
  assert.equal(await field(page, 'preview').getAttribute('sandbox'), 'allow-scripts');
  assert.match(await preview(page).locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'), /script-src 'nonce-[^']+';.*connect-src 'none'/);
  await exerciseResizeCancellation(page, () => page.keyboard.press('Control+s'));
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  let downloading = page.waitForEvent('download');
  await exerciseResizeCancellation(page, () => field(page, 'save').evaluate(el => el.click()));
  const originalFile = path.join(tmp, 'drag-save-before.html');
  await (await downloading).saveAs(originalFile);
  assert.deepEqual(await fs.readFile(originalFile), Buffer.from(raw));
  const point = await beginResize(page, 'both');
  await moveResize(page, point, 32, 24);
  await page.mouse.up();
  await status(page, 'status', /表のサイズを反映しました/);
  assert.equal(await source(page), expected);
  await selectResizeTable(page);
  await exerciseResizeCancellation(page, () => field(page, 'undo').evaluate(el => el.click()));
  await ready(page);
  assert.equal(await source(page), raw);
  await history(page, 0, 1);
  await selectResizeTable(page);
  await exerciseResizeCancellation(page, () => field(page, 'redo').evaluate(el => el.click()));
  await ready(page);
  assert.equal(await source(page), expected);
  await history(page, 1, 0);
  const bytes = await download(page, 'table-drag_編集済.html');
  assert.deepEqual(bytes, Buffer.from(expected));
  page.once('dialog', dialog => dialog.accept());
  await loadPayload(page, 'table-drag_編集済.html', bytes);
  assert.equal(await source(page), expected);
  await selectResizeTable(page);
  await status(page, 'tableSizeCurrent', /CSS計算値：212 × 104 px/);
  assert.equal(await preview(page).locator('#animation').evaluate(el => getComputedStyle(el).animationName), 'qa');
});

test('73 固定px確認の取消と承認・CSS制約・入力範囲', async (page) => {
  const raw = html('<style>body{padding-top:64px}#resizeTarget{max-width:240px;min-height:64px}td{min-width:40px}</style>' +
    resizeTable('width: 60%; height: 80px;'));
  await paste(page, raw);
  await selectResizeTable(page);
  let point = await beginResize(page, 'width');
  await moveResize(page, point, 40, 0);
  const dismissed = page.waitForEvent('dialog').then(async dialog => {
    assert.match(dialog.message(), /固定px/);
    await dialog.dismiss();
  });
  await page.mouse.up();
  await dismissed;
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  point = await beginResize(page, 'both');
  await moveResize(page, point, 40, -100);
  assert.match(await resizeLabel(page).textContent(), / × 1 px/);
  page.once('dialog', dialog => dialog.accept());
  await page.mouse.up();
  await status(page, 'status', /表示が指定と異なります/);
  assert.equal(await source(page), raw.replace('height: 80px;', 'height: 80px; width: 280px; height: 1px;'));
  await history(page, 1, 0);
});

test('74 古いセッション・許可・操作と不正な軸、型、範囲、送信元を拒否', async (page) => {
  const raw = html(resizeTable());
  await paste(page, raw);
  await selectResizeTable(page);
  await page.evaluate(() => {
    window.addEventListener('message', e => {
      if (e.data?.kind === 'resize-start') window.qaResizeStart = e.data;
    });
  });
  await exerciseResizeCancellation(page, () => page.keyboard.press('Escape'));
  const old = await page.evaluate(() => window.qaResizeStart);
  assert.ok(old, 'Missing operation from the previous drag');
  let point = await beginResize(page, 'width');
  await moveResize(page, point, 32, 24);
  await until(async () => assert.notEqual(await page.evaluate(() => window.qaResizeStart.permit), old.permit));
  await page.evaluate(old => {
    const data = { ...window.qaResizeStart, kind: 'resize-end', width: 420, height: null };
    const source = document.querySelector('#preview').contentWindow;
    const send = (message, from = source) => window.dispatchEvent(new MessageEvent('message', { data: message, source: from }));
    send(data, window);
    for (const changes of [
      { key: 'old-session' }, { permit: old.permit }, { operation: old.operation }, { id: '0' },
      { operation: '1' }, { axis: 'both' }, { height: 73 }, { width: '420' },
      { width: NaN }, { width: 0 }, { width: 10001 }, { width: null },
    ]) send({ ...data, ...changes });
  }, old);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  assert.equal(await resizeGhost(page).isVisible(), true);
  await page.mouse.up();
  await status(page, 'status', /表のサイズを反映しました/);
  const expected = raw.replace('height: 80px;', 'height: 80px; width: 212px;');
  assert.equal(await source(page), expected);
  await selectResizeTable(page);
  point = await beginResize(page, 'height');
  await moveResize(page, point, 0, 20);
  await page.evaluate(old => {
    const current = window.qaResizeStart;
    const end = { ...current, key: old.key, kind: 'resize-end', width: null, height: 300 };
    window.dispatchEvent(new MessageEvent('message', { data: end, source: document.querySelector('#preview').contentWindow }));
  }, old);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(await source(page), expected);
  await history(page, 1, 0);
});

test('75 プレビュー外への取消・上限と変更前の表照合', async (page) => {
  const raw = html(resizeTable() + '<p>次の本文</p>');
  await paste(page, raw);
  await selectResizeTable(page);
  let point = await beginResize(page, 'width');
  const box = await field(page, 'preview').boundingBox();
  await moveResize(page, point, 32, 0);
  await page.mouse.move(box.x + box.width + 50, point.y, { steps: 8 });
  await resizeGhost(page).waitFor({ state: 'hidden' });
  await page.mouse.up();
  assert.equal(await source(page), raw);
  await history(page, 0, 0);

  const oversized = html('<style>body{width:10300px}#resizeTarget{table-layout:fixed}td:first-child{width:100px}</style>' +
    resizeTable('width: 9990px; height: 80px;'));
  await paste(page, oversized);
  await selectResizeTable(page, .25);
  const doc = await frame(page);
  // Use the trailing space to bring the right edge of the wide table into view.
  await doc.evaluate(() => window.scrollTo(document.documentElement.scrollWidth, 0));
  point = await beginResize(page, 'width', .25);
  await moveResize(page, point, 40, 0, .25);
  assert.match(await resizeLabel(page).textContent(), /^10000 × 80 px$/);
  await page.mouse.up();
  await status(page, 'status', /表のサイズを反映しました/);
  assert.equal(await source(page), oversized.replace('height: 80px;', 'height: 80px; width: 10000px;'));
  await history(page, 1, 0);

  page.once('dialog', dialog => dialog.accept());
  await paste(page, raw);
  await selectResizeTable(page);
  point = await beginResize(page, 'width');
  await moveResize(page, point, 32, 0);
  await preview(page).locator('#resizeTarget').evaluate(el => el.setAttribute('data-qa-drift', 'true'));
  await page.mouse.up();
  await status(page, 'tableStatus', /表示中の表と元ソースが一致しない/);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

// Issue #11 (Bento-inspired UI redesign): layout chrome, menu, segmented choices, B-1 labels and narrow layouts.
const boxOf = (page, id) => field(page, id).evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; });
const frameBox = (page) => page.evaluate(() => { const f = document.getElementById('preview'); return { w: f.offsetWidth, transform: f.style.transform }; });

test('76 パネル・コード欄の開閉・未反映の保持・プレビュー幅と倍率', async (page) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const raw = uiDeck;
  await paste(page, raw);
  await pick(page, '#title', '業務改善報告');
  const open = await boxOf(page, 'stage'), panelWidth = (await boxOf(page, 'inspector')).w;
  assert.equal(await field(page, 'panelToggle').getAttribute('aria-pressed'), 'true');
  assert.equal(await field(page, 'panelTab').isVisible(), false);
  // Close from the toolbar: the preview takes the panel's width.
  await click(page, 'panelToggle');
  assert.equal(await page.evaluate(() => 'panelClosed' in document.body.dataset), true);
  assert.equal(await field(page, 'inspector').isVisible(), false);
  assert.equal(await field(page, 'panelToggle').getAttribute('aria-pressed'), 'false');
  await until(async () => {
    const rail = await boxOf(page, 'inspectorFoldRail');
    assert.equal(rail.w,36);
    assert.ok(Math.abs((await boxOf(page, 'stage')).w-open.w-panelWidth+rail.w)<=1,'stage did not reclaim the panel width');
  });
  assert.equal(await field(page, 'panelTab').isVisible(), true);
  // Reopen from the edge tab: focus goes to the panel's close button.
  await click(page, 'panelTab');
  assert.equal(await field(page, 'inspector').isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'panelClose');
  await until(async () => assert.equal((await boxOf(page, 'stage')).w, open.w));
  // An unapplied value survives closing the panel and is signalled outside it.
  await field(page, 'fontSize').fill('40');
  await click(page, 'panelClose');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'panelTab');
  assert.equal(await page.locator('#panelToggle .pendDot').isVisible(), true);
  assert.equal(await page.locator('#panelTab .pendDot').isVisible(), true);
  assert.equal(await source(page), raw);
  await click(page, 'panelToggle');
  assert.equal(await field(page, 'fontSize').inputValue(), '40');
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  assert.match(await source(page), /id="title" style="font-size: 40px;?"/);
  await click(page, 'panelToggle');
  assert.equal(await page.locator('#panelToggle .pendDot').isVisible(), false);
  await click(page, 'panelToggle');
  // Code drawer: the toolbar button and the drawer heading stay in step.
  assert.equal(await field(page, 'codeToggle').getAttribute('aria-pressed'), 'false');
  await click(page, 'codeToggle');
  assert.equal(await field(page, 'codePanel').getAttribute('open'), '');
  assert.equal(await field(page, 'code').isVisible(), true);
  await until(async () => assert.equal(await field(page, 'codeToggle').getAttribute('aria-pressed'), 'true'));
  await field(page, 'codePanel').locator('summary').click();
  await until(async () => assert.equal(await field(page, 'codeToggle').getAttribute('aria-pressed'), 'false'));
  // Zoom is kept across panel toggles and the frame follows the new stage width.
  await page.selectOption('#zoomLevel', '0.5');
  await click(page, 'panelToggle');
  await until(async () => {
    const stage = await boxOf(page, 'stage'), f = await frameBox(page);
    assert.equal(await field(page, 'zoomLevel').inputValue(), '0.5');
    assert.equal(f.transform, 'scale(0.5)');
    assert.equal(f.w, Math.floor(stage.w / 0.5));
  });
  await click(page, 'panelToggle');
  await until(async () => assert.equal((await frameBox(page)).w, Math.floor((await boxOf(page, 'stage')).w / 0.5)));
});

test('77 その他メニュー・キーボード・原本に戻す', async (page) => {
  const raw = uiDeck;
  await paste(page, raw);
  assert.equal(await field(page, 'moreMenu').isVisible(), false);
  assert.equal(await field(page, 'reset').isVisible(), false);
  await field(page, 'moreButton').focus();
  await page.keyboard.press('Enter');
  assert.equal(await field(page, 'moreMenu').isVisible(), true);
  assert.equal(await field(page, 'moreButton').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'reset');
  await page.keyboard.press('Escape');
  assert.equal(await field(page, 'moreMenu').isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'moreButton');
  // A click elsewhere closes it; Tab out of it closes it too.
  await click(page, 'moreButton');
  await field(page, 'fileName').click();
  assert.equal(await field(page, 'moreMenu').isVisible(), false);
  await click(page, 'moreButton');
  await page.keyboard.press('Tab');
  assert.equal(await field(page, 'moreMenu').isVisible(), false);
  // Reset from the menu, with the existing confirmation.
  await pick(page, '#title', '業務改善報告');
  await manualText(page, '業務改善報告（改）');
  assert.notEqual(await source(page), raw);
  await Promise.all([answer(page, true, /原本に戻しますか/), clickReset(page)]);
  await status(page, 'status', /原本に戻しました/);
  assert.equal(await source(page), raw);
  assert.equal(await field(page, 'moreMenu').isVisible(), false);
});

test('78 書式ボタンの現在値・未反映・取消・履歴', async (page) => {
  const choice = (id, value) => formatChoice(page, id, value);
  const state = (id, value) => choice(id, value).getAttribute('data-state');
  const weight = page.getByRole('group', { name: '太字', exact: true });
  assert.equal(await choice('fontWeight', 'bold').isDisabled(), true);
  const raw = html('<style>'+qaFontCss+'#title{font-weight:700;text-align:center;font-style:italic;text-decoration:underline line-through}</style>' +
    '<h1 id="title">書式の確認</h1><p id="rtl" dir="rtl">右から左へ</p>' +
    '<p id="unknown" style="text-align:-webkit-center">揃えの選択肢にない段落</p>'+
    '<p id="medium" style="font-weight:500">中間の太さ</p>'+
    '<p id="black" style="font-weight:900">非常に太い文字</p>'+
    '<p id="oblique" style="font-style:oblique">斜めの文字</p>');
  await paste(page, raw);
  await pick(page, '#title', '書式の確認');
  for (const [id, value, count] of [
    ['fontWeight', 'bold', 1], ['textAlign', 'center', 4], ['fontStyle', 'italic', 1], ['underline', 'underline', 1],
  ]) {
    assert.equal(await field(page, id + 'Seg').getByRole('button').count(), count);
    assert.equal(await field(page, id).isHidden(), true);
    assert.equal(await state(id, value), 'current');
    assert.equal(await choice(id, value).getAttribute('aria-pressed'), 'true');
  }
  assert.equal(await field(page, 'styleApply').isDisabled(), true);
  assert.equal(await weight.getAttribute('aria-describedby'), 'fontWeightNow');
  const background = button => button.evaluate(el => getComputedStyle(el).backgroundColor);
  const bold=choice('fontWeight','bold'),italic=choice('fontStyle','italic'),under=choice('underline','underline');
  const tooltip=field(page,'formatTooltip');
  assert.equal(await page.locator('#basicDecorations button').count(),7);
  assert.equal(await page.locator('#basicDecorations .lab').count(),0);
  await bold.hover();
  await tooltip.waitFor({state:'visible'});
  assert.match(await tooltip.innerText(),/太字.*太字/);
  await italic.hover();
  await until(async()=>assert.match(await tooltip.innerText(),/斜体.*斜体/));
  await bold.focus();
  await until(async()=>assert.match(await tooltip.innerText(),/太字.*太字/));
  await page.keyboard.press('Escape');
  await tooltip.waitFor({state:'hidden'});
  const activeBackground=await background(bold);
  await bold.press('Space');
  assert.equal(await state('fontWeight','bold'),'pending');
  assert.equal(await bold.getAttribute('aria-pressed'),'false');
  assert.notEqual(await background(bold),activeBackground);
  assert.equal(await bold.evaluate(el=>getComputedStyle(el).borderTopStyle),'dashed');
  assert.equal(await field(page,'fontWeight').inputValue(),'normal');
  assert.equal(await field(page,'fontWeightNow').innerText(),'太字 / 未反映：標準');
  await choice('textAlign','right').click();
  await italic.click();
  await under.click();
  await bold.click();
  assert.equal(await field(page,'fontWeightNow').innerText(),'太字');
  assert.equal(await state('fontWeight','bold'),'current');
  assert.equal(await bold.getAttribute('aria-pressed'),'true');
  assert.equal(await field(page,'fontWeight').inputValue(),'');
  assert.equal(await state('textAlign','right'),'pending');
  for(const [id,button,value] of [['fontStyle',italic,'normal'],['underline',under,'none']]){
    assert.equal(await state(id,formatToggleOn[id]),'pending');
    assert.equal(await button.getAttribute('aria-pressed'),'false');
    assert.equal(await field(page,id).inputValue(),value);
  }
  assert.equal(await source(page),raw);
  assert.equal(await field(page,'undo').isDisabled(),true);
  await click(page,'styleClear');
  assert.equal(await field(page,'styleApply').isDisabled(),true);
  assert.equal(await field(page,'styleClear').isDisabled(),true);
  assert.equal(await state('fontStyle','italic'),'current');
  assert.equal(await state('underline','underline'),'current');
  assert.equal(await italic.getAttribute('aria-pressed'),'true');
  assert.equal(await under.getAttribute('aria-pressed'),'true');
  await choice('textAlign', 'right').press('Enter');
  await choice('textAlign', 'center').click();
  assert.equal(await field(page, 'styleApply').isDisabled(), true);
  await choice('textAlign', 'right').click();
  await click(page, 'styleApply');
  await status(page, 'styleStatus', /デザインを反映しました/);
  const edited = raw.replace('id="title"', 'id="title" style="text-align: right;"');
  assert.equal(await source(page), edited);
  assert.equal(await field(page, 'textAlignNow').innerText(), '右');
  assert.equal(await state('textAlign', 'right'), 'current');
  assert.equal(await background(choice('textAlign', 'right')), 'rgb(255, 255, 255)');
  await history(page, 1, 0);

  await pick(page, '#rtl', '右から左へ');
  assert.equal(await state('textAlign', 'right'), 'current');
  assert.equal(await state('fontWeight', 'bold'), 'current');
  assert.equal(await bold.getAttribute('aria-pressed'),'false');
  await bold.click();
  assert.equal(await bold.getAttribute('aria-pressed'),'true');
  assert.equal(await state('fontWeight','bold'),'pending');
  await bold.click();
  assert.equal(await field(page,'fontWeight').inputValue(),'');
  assert.equal(await bold.getAttribute('aria-pressed'),'false');
  await pick(page, '#unknown', '揃えの選択肢にない段落');
  assert.equal(await field(page, 'textAlignNow').innerText(), '不明');
  assert.equal(await field(page, 'textAlignSeg').getByRole('button', { pressed: true }).count(), 0);
  await choice('textAlign', 'center').click();
  assert.equal(await field(page, 'textAlignNow').innerText(), '不明 / 未反映：中央');
  await Promise.all([answer(page, false, /反映していない入力/), preview(page).locator('#title').click()]);
  assert.equal(await field(page, 'textAlignNow').innerText(), '不明 / 未反映：中央');
  await Promise.all([answer(page, true, /反映していない入力/), preview(page).locator('#title').click()]);
  await until(async () => assert.equal(await field(page, 'textAlignNow').innerText(), '右'));
  assert.equal(await field(page, 'styleApply').isDisabled(), true);

  await click(page, 'undo');
  await ready(page);
  await history(page, 0, 1);
  assert.equal(await source(page), raw);
  await pick(page, '#title', '書式の確認');
  assert.equal(await state('textAlign', 'center'), 'current');
  await click(page, 'redo');
  await ready(page);
  await history(page, 1, 0);
  await pick(page, '#title', '書式の確認');
  assert.equal(await state('textAlign', 'right'), 'current');
  assert.deepEqual(await download(page, 'pasted_編集済.html'), Buffer.from(edited));

  // A nearby CSS value is not the exact current choice: explicit normalization
  // must still be possible without selecting the opposite value first.
  for (const [selector, label, id, value, property, before, after] of [
    ['#medium', '中間の太さ', 'fontWeight', 'normal', 'fontWeight', '500', '400'],
    ['#black', '非常に太い文字', 'fontWeight', 'bold', 'fontWeight', '900', '700'],
    ['#oblique', '斜めの文字', 'fontStyle', 'italic', 'fontStyle', 'oblique', 'italic'],
  ]) {
    await pick(page, selector, label);
    const actual = () => preview(page).locator(selector).evaluate((el, prop) => getComputedStyle(el)[prop], property);
    assert.equal(await actual(), before);
    assert.equal(await field(page, id+'Now').innerText(), '不明');
    const button=choice(id,value);
    assert.equal(await button.getAttribute('aria-pressed'),'mixed');
    const beforeSource=await source(page);
    await button.click();
    assert.equal(await button.getAttribute('aria-pressed'),'true');
    if(value!==formatToggleOn[id])await button.click();
    assert.equal(await button.getAttribute('aria-pressed'),String(value===formatToggleOn[id]));
    assert.equal(await field(page,id).inputValue(),value);
    assert.equal(await state(id,value),'pending');
    assert.equal(await source(page), beforeSource);
    await click(page, 'styleApply');
    await status(page, 'styleStatus', /デザインを反映しました/);
    assert.equal(await actual(), after);
    assert.equal(await state(id,value),'current');
    assert.equal(await button.getAttribute('aria-pressed'),String(value===formatToggleOn[id]));
    assert.equal(await field(page,'styleApply').isDisabled(),true);
  }
});

test('79 B-1 表・セルの札と表の点線・倍率・保存に混入しない', async (page) => {
  const raw = uiDeck;
  await paste(page, raw);
  const marks = async () => (await frame(page)).evaluate(() => {
    const out = { label: null, labelTransform: '', ctx: null };
    for (const m of document.querySelectorAll('hpe-mark')) {
      if (m.style.display === 'none') continue;
      const r = m.getBoundingClientRect();
      if (m.shadowRoot) { out.label = m.shadowRoot.textContent; out.labelTransform = m.style.transform; continue; }
      if (m.style.outline.includes('dashed') && m.style.outlineOffset === '3px') out.ctx = { w: r.width, h: r.height };
    }
    const t = document.getElementById('tbl').getBoundingClientRect();
    out.table = { w: t.width, h: t.height };
    return out;
  });
  await pick(page, '#c1', '平均待ち時間');
  await until(async () => {
    const m = await marks();
    assert.equal(m.label, '表のセル');
    assert.ok(m.ctx, 'no dashed table outline');
    assert.ok(Math.abs(m.ctx.w - m.table.w) < 1 && Math.abs(m.ctx.h - m.table.h) < 1, 'outline is not the table');
  });
  await openSelectionPath(page); await page.locator('#selectionPath button', { hasText: '表' }).click();
  await status(page, 'status', /表を選択しました/);
  await until(async () => { const m = await marks(); assert.equal(m.label, '表'); assert.equal(m.ctx, null); });
  // The label keeps its on-screen size at 50%.
  await page.selectOption('#zoomLevel', '0.5');
  await until(async () => assert.equal((await marks()).labelTransform, 'scale(2)'));
  await page.selectOption('#zoomLevel', '1');
  await until(async () => assert.equal((await marks()).labelTransform, 'scale(1)'));
  // A paragraph has no label and no outline of a parent.
  await pick(page, '#title', '業務改善報告');
  await until(async () => { const m = await marks(); assert.equal(m.label, null); assert.equal(m.ctx, null); });
  // Saved bytes are the source: nothing of the marks leaks in.
  const saved = await download(page, 'pasted_編集済.html');
  assert.equal(saved.toString('utf8'), raw);
  assert.doesNotMatch(saved.toString('utf8'), /hpe-|表のセル/);
});

const inView = (page, id) => field(page, id).evaluate((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 0.5 && r.top >= 0 && r.bottom <= innerHeight + 0.5; });

test('80 1093×614・760×900・390×844での操作到達', async (page) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await paste(page, uiDeck);
  await pick(page, '#title', '業務改善報告');
  for (const id of ['open', 'paste', 'helpOpen', 'diff', 'moreButton', 'safe', 'trusted', 'codeToggle', 'panelToggle', 'pdfSave', 'save', 'slidesToggle', 'undo', 'redo', 'addTextMenuButton', 'addImageMenuButton', 'zoomLevel', 'zoomFit', 'spaceShowToggle', 'fullscreenOpen']) assert.equal(await inView(page, id), true, id + ' at 1280');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'horizontal scroll at 1280');
  const order1280 = await page.evaluate(() => {
    const u = document.getElementById('undo').getBoundingClientRect();
    const r = document.getElementById('redo').getBoundingClientRect();
    const t = document.getElementById('addTextMenuButton').getBoundingClientRect();
    return { inToolbar: !!document.querySelector('.editorToolbar #undo') && !!document.querySelector('.editorToolbar #redo'), sameRow: Math.abs(u.top - t.top) < 2 && Math.abs(r.top - t.top) < 2, ordered: u.right < r.left && r.right < t.left };
  });
  assert.deepEqual(order1280, { inToolbar: true, sameRow: true, ordered: true });
  await page.setViewportSize({ width: 1093, height: 614 });
  for (const id of ['open', 'paste', 'undo', 'redo', 'diff', 'moreButton', 'safe', 'trusted', 'codeToggle', 'panelToggle', 'pdfSave', 'save', 'zoomLevel', 'zoomFit']) assert.equal(await inView(page, id), true, id + ' at 1093');
  assert.equal(Math.round((await boxOf(page, 'inspector')).w), 288);
  // Narrow: the panel is a sheet under the preview, not on top of it.
  await page.setViewportSize({ width: 760, height: 900 });
  await until(async () => {
    const stage = await boxOf(page, 'stage'), aside = await boxOf(page, 'inspector');
    assert.ok(aside.y >= stage.bottom - 1, 'panel overlaps the preview');
    assert.ok(stage.h >= 250, 'preview too small');
  });
  await field(page, 'fontSize').fill('40');
  assert.equal(await reachable(page, 'styleApply'), true);
  const before = (await boxOf(page, 'stage')).h;
  await click(page, 'panelToggle');
  await until(async () => assert.ok((await boxOf(page, 'stage')).h > before + 200));
  assert.equal(await reachable(page, 'panelTab'), true);
  await click(page, 'panelTab');
  await click(page, 'styleClear');
  await page.setViewportSize({ width: 390, height: 844 });
  for (const id of ['open', 'paste', 'undo', 'redo', 'diff', 'moreButton', 'safe', 'trusted', 'codeToggle', 'panelToggle', 'save']) assert.equal(await inView(page, id), true, id + ' at 390');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'horizontal scroll at 390');

  // #113: center the static pager, independently of the right-aligned JS controls.
  await page.setViewportSize({width:1366,height:768});
  await paste(page,staticDeck('<p>2枚目</p>'));
  await staticPage(page,1,3);
  if (!(await field(page,'slideRail').isVisible())) await click(page,'slidesToggle');
  const assertJsLayout = async (centered) => until(async()=>{
    const layout=await page.evaluate(()=>{
      const rect=selector=>document.querySelector(selector).getBoundingClientRect().toJSON();
      return { footer:rect('.previewActions'), pager:rect('.pageChoice'), js:rect('.previewActions .seg') };
    });
    const {footer,pager,js}=layout;
    assert.ok(js.width>0 && pager.width>0);
    assert.ok(js.right<=footer.right && js.right>=footer.right-9,'JS switch is not right aligned');
    assert.ok(pager.right<=js.left || pager.bottom<=js.top,'page controls overlap the JS switch');
    if(centered){
      assert.ok(Math.abs((pager.left+pager.right-footer.left-footer.right)/2)<1,'pager not centered');
      assert.ok(Math.abs((pager.top+pager.bottom-js.top-js.bottom)/2)<1,'controls not on the same row');
    }
    for(const id of ['safe','trusted','pagePrev','pageNext'])assert.equal(await inView(page,id),true,id);
  });
  await assertJsLayout(true);
  await click(page,'panelToggle');
  await assertJsLayout(true);
  await click(page,'panelTab');
  await page.setViewportSize({width:1093,height:614});
  await assertJsLayout(true);
  await page.setViewportSize({width:390,height:844});
  await assertJsLayout(false);
  await page.setViewportSize({width:1366,height:768});
  await click(page,'pageNext');
  await staticPage(page,2,3);
  await trusted(page);
  assert.equal(await page.locator('.pageChoice').isVisible(),false);
  assert.equal(await field(page,'safe').isVisible(),true);
  assert.equal(await field(page,'trusted').getAttribute('aria-pressed'),'true');
  await click(page,'safe');
  await ready(page);
  assert.equal(await field(page,'safe').getAttribute('aria-pressed'),'true');
});

test('81 狭い画面のコード欄と編集パネル・メニューの収まり・Shift+Tabで閉じる', async (page) => {
  const raw = uiDeck;
  await paste(page, raw);
  await trusted(page);
  await pick(page, '#title', '業務改善報告');
  // Fully shown inside the preview column (not scrolled or clipped away).
  const shown = (selector) => page.evaluate((s) => {
    const r = document.querySelector(s).getBoundingClientRect(), c = document.getElementById('previewColumn').getBoundingClientRect();
    return r.height > 0 && r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5;
  }, selector);
  for (const [width, height] of [[390, 844], [760, 900], [390, 664], [800, 614]]) {
    await page.setViewportSize({ width, height });
    if (!(await field(page, 'codePanel').evaluate((el) => el.open))) await click(page, 'codeToggle');
    // The code drawer stays above the bottom sheet; its textarea takes the click; the JS-running band and the
    // zoom controls stay in view with it.
    await until(async () => {
      const column = await boxOf(page, 'previewColumn'), aside = await boxOf(page, 'inspector');
      assert.ok(column.bottom <= aside.y + 1, 'preview column overlaps the panel at ' + width + 'x' + height);
      assert.equal(await reachable(page, 'code'), true, 'code box not reachable at ' + width + 'x' + height);
      assert.equal(await shown('.runBand'), true, 'JS band hidden at ' + width + 'x' + height);
      assert.equal(await reachable(page, 'zoomFit'), true, 'zoom hidden at ' + width + 'x' + height);
      for (const id of ['addTextMenuButton','addImageMenuButton']) {
        assert.equal(await inView(page,id),true,id+' hidden at '+width+'x'+height);
        assert.equal(await field(page,id).isDisabled(),true,id+' enabled with JS running');
      }
      assert.equal(await field(page,'spaceFlowPick').isVisible(),false,'space insertion visible with JS running');
      if(width===800)assert.ok((await boxOf(page,'stage')).h>=100,'preview too short with both panels open');
      assert.equal(await field(page, 'previewColumn').evaluate((el) => el.scrollTop), 0);
    });
    await click(page, 'code');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'code');
    assert.equal(await field(page, 'inspector').isVisible(), true);
    await click(page, 'codeToggle');
    await until(async () => assert.ok((await boxOf(page, 'stage')).h >= 180));
  }
  // The menu and its note fit in a 390px window.
  await page.setViewportSize({ width: 390, height: 844 });
  await click(page, 'moreButton');
  const fits = await page.evaluate(() => [document.getElementById('moreMenu'), document.querySelector('#moreMenu .menuNote')].every((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= document.documentElement.clientWidth; }));
  assert.equal(fits, true, 'menu overflows at 390');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.keyboard.press('Escape');
  // Shift+Tab out of the menu closes it; Esc on the button also closes an open menu.
  await page.setViewportSize({ width: 1366, height: 768 });
  await field(page, 'moreButton').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'reset');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'moreButton');
  assert.equal(await field(page, 'moreMenu').isVisible(), false);
  assert.equal(await field(page, 'moreButton').getAttribute('aria-expanded'), 'false');
  assert.equal(await field(page, 'moreMenu').evaluate((el) => el.style.left), '');
  // Press on the button and release elsewhere: focus is on the button and the menu stays open.
  const b = await boxOf(page, 'moreButton');
  const pressOff = async () => {
    await page.mouse.move(b.x + b.w / 2, b.y + b.h / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.w / 2, b.bottom + 200);
    await page.mouse.up();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'moreButton');
    assert.equal(await field(page, 'moreMenu').isVisible(), true);
  };
  await page.keyboard.press('Enter');
  await pressOff();
  // From there, Tab into the menu and Shift+Tab back out still closes it (the press is over).
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'reset');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await field(page, 'moreMenu').isVisible(), false);
  // Esc with focus on the button closes an open menu.
  await page.keyboard.press('Enter');
  await pressOff();
  await page.keyboard.press('Escape');
  assert.equal(await field(page, 'moreMenu').isVisible(), false);
  assert.equal(await field(page, 'moreButton').getAttribute('aria-expanded'), 'false');
  // A click on the button while focus is in the menu still toggles it closed.
  await click(page, 'moreButton');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'reset');
  await click(page, 'moreButton');
  assert.equal(await field(page, 'moreMenu').isVisible(), false);
  await click(page, 'moreButton');
  assert.equal(await field(page, 'moreMenu').isVisible(), true);
  assert.equal(await source(page), raw);
  // Short narrow bottom sheet (#125): scrolling must reach format inputs and apply controls even when dirty.
  await page.keyboard.press('Escape');
  await click(page, 'safe');
  await ready(page);
  await pick(page, '#title', '業務改善報告');
  await page.setViewportSize({ width: 480, height: 540 });
  await field(page, 'fontSize').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  assert.equal(await reachable(page, 'fontSize'), true, 'fontSize not reachable at 480x540');
  await field(page, 'fontSize').fill('28');
  // Re-check reachability after .inspectorCommands becomes visible (dirty state).
  await field(page, 'fontSize').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  assert.equal(await reachable(page, 'fontSize'), true, 'fontSize not reachable while dirty at 480x540');
  await field(page, 'inspectorApply').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  assert.equal(await reachable(page, 'inspectorApply'), true, 'inspectorApply not reachable at 480x540');
  await click(page, 'inspectorApply');
  await history(page, 1, 0);
  assert.match(await source(page), /font-size:\s*28px/);
});

test('82 CSS埋め込み画像・フォント・文書内参照と保存原本', async (page, tmp) => {
  const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const font = (await fs.readFile(path.join(__dirname, 'fixtures', 'Ahem.ttf'))).toString('base64');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">' +
    '<rect id="tile" width="40" height="40" fill="#145aaa"/>' +
    '<script>document.querySelector("#tile").setAttribute("fill","red")</script>' +
    '<image href="https://example.invalid/svg.png" width="2" height="2"/></svg>';
  const vector = 'data:image/svg+xml,' + encodeURIComponent(svg);
  const raw = '\uFEFF' + html(
    '<style>/* url(ignored.png) */ @namespace svg url(http://www.w3.org/2000/svg); @font-face{font-family:QA;src:url(data:font/ttf;base64,' + font + ')}' +
    '#glyph{font:20px QA;display:inline-block} #picture,#clip,#set{width:40px;height:40px}' +
    '#clip{background:#145aaa} #clip{clip-path:url( "#keep" )}' +
    '#picture{background-image:url("' + vector + '")}#set{background-image:image-set(url("' + gif + '") 1x type("image/gif"))}' +
    '#glyph::after{content:""}</style>' +
    '<h1 id="heading" style="background-image:URL( DATA:' + gif.slice(5) + ' ),url( \'' + gif + '\' )">編集前</h1>' +
    '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0"><clipPath id="keep">' +
    '<rect width="20" height="40"/></clipPath></svg><div id="clip"></div><div id="picture"></div>' +
    '<div id="set"></div><span id="glyph">xxx</span>' +
    '<script>const urls="https://example.invalid/library.svg <noscript>";' +
    'document.body.dataset.presented=String(urls.length>0)</script>'
  ).replaceAll('\n','\r\n');
  await loadPayload(page, 'self-contained.html', raw);
  const doc = preview(page);
  assert.match(await doc.locator('#heading').evaluate(el => getComputedStyle(el).backgroundImage), /data:image\/gif.*data:image\/gif/i);
  assert.equal(await doc.locator('#glyph').evaluate(async el => {
    const fonts = await el.ownerDocument.fonts.load('20px QA', 'xxx');
    return fonts.length === 1 && fonts[0].status === 'loaded' && el.getBoundingClientRect().width === 60;
  }), true);
  assert.equal(await doc.locator('#clip').evaluate(el => {
    const {left, top} = el.getBoundingClientRect();
    return el.ownerDocument.elementFromPoint(left + 5, top + 5) === el &&
      el.ownerDocument.elementFromPoint(left + 35, top + 5) !== el;
  }), true);
  assert.match(await doc.locator('#set').evaluate(el => getComputedStyle(el).backgroundImage), /image-set.*data:image\/gif/);
  const imagePixel = target => target.evaluate(async el => {
    const css = getComputedStyle(el).backgroundImage;
    const url = /^url\("(data:image\/svg\+xml,.*)"\)$/.exec(css)?.[1];
    if (!url) throw Error("Missing SVG background");
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    return Array.from(ctx.getImageData(20, 20, 1, 1).data);
  });
  assert.deepEqual(await imagePixel(doc.locator("#picture")), [20, 90, 170, 255]);
  assert.equal(await field(page,'preview').getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await doc.locator('body').getAttribute('data-presented'), null);
  const csp = doc.locator('meta[http-equiv="Content-Security-Policy"]');
  assert.match(await csp.getAttribute('content'), /script-src 'nonce-.*img-src data:; font-src data:;.*connect-src 'none'/);
  await trusted(page);
  assert.match(await csp.getAttribute('content'), /script-src 'unsafe-inline';.*connect-src 'none'/);
  await until(async () => assert.equal(await doc.locator('body').getAttribute('data-presented'), 'true'));
  await click(page, 'safe');
  await ready(page);
  await until(async () => assert.equal(await doc.locator('body').getAttribute('data-presented'), null));
  await pick(page, '#heading', '編集前');
  await manualText(page, '編集後');
  await until(async () => assert.equal(await doc.locator('#heading').innerText(), '編集後'));
  const saved = await download(page, 'self-contained_編集済.html');
  assert.deepEqual(saved, Buffer.from(raw.replace('編集前', '編集後')));
  const output = path.join(tmp, 'self-contained_編集済.html');
  await fs.writeFile(output, saved);
  const directlyOpened = await page.context().newPage();
  try {
    await directlyOpened.goto(pathToFileURL(output).href);
    assert.equal(await directlyOpened.locator('body').getAttribute('data-presented'), 'true');
    assert.deepEqual(await imagePixel(directlyOpened.locator("#picture")), [20, 90, 170, 255]);
  } finally {
    await directlyOpened.close();
  }
});

test('83 CSS参照の拒否・箇所とファイル／貼り付け／コード反映の共通判定', async (page) => {
  const raw = html('<h1 id="heading">原本</h1>');
  await paste(page, raw);
  await pick(page, '#heading', '原本');
  await manualText(page, '履歴あり');
  await history(page, 1, 0);
  const before = await source(page);
  const embedded = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const privateUrl = 'https://example.invalid/private?token=hidden-test-value';
  const mixed = html('<style>p {background: url(' + embedded + '), url("' + privateUrl + '")}</style><p>本文</p>');
  await click(page, 'paste');
  const rejected = [
    [mixed, /<style> の1個目.*外部・相対URL/],
    [html('<p style="background:url(./asset.png)">本文</p>'), /<p> の1個目 style属性.*外部・相対URL/],
    [html('<style>p{background:url(file:///C:/hidden-test-value.png)}</style>'), /外部・相対URL/],
    [html('<style>p{background:url(blob:invalid)}</style>'), /外部・相対URL/],
    [html('<style>p{background:url(javascript:example)}</style>'), /外部・相対URL/],
    [html('<style>@import "data:text/css,p%7Bcolor:red%7D";</style>'), /@import/],
    [html('<style>p{background:\\75 rl(./asset.png)}</style>'), /参照構文/],
    [html('<style>p{background:u/**/rl(./asset.png)}</style>'), /参照構文/],
    [html('<style>p{background:image-set("asset.png" 1x)}</style>'), /明示的なurl/],
    [html('<style>p{background:image-set(var(--file) 1x)}</style>'), /明示的なurl/],
    [html('<style>p{background:url("data:text/html,' + 'x'.repeat(4096) + '")}</style>'), /画像・フォント/],
    [html('<style>p{clip-path:url(#missing)}</style>'), /IDが一意に見つかりません/],
    [raw.replace('<body>', '<body style="background:url(./asset.png)">'), /<body> の1個目 style属性/],
  ];
  let mixedError;
  for (const [input, pattern] of rejected) {
    await field(page,'pasteSource').fill(input);
    await click(page,'pasteLoad');
    const error = await status(page, 'pasteError', pattern).then(() => field(page,'pasteError').innerText());
    assert.ok(error.length < 180);
    assert.doesNotMatch(error, /example\.invalid|hidden-test-value|data:text\/html|R0lGOD/);
    if(input===mixed)mixedError=error;
  }
  await click(page,'pasteCancel');
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'mixed.html', mixed, false)]);
  await until(async () => assert.equal(await field(page,'status').innerText(), mixedError));
  await openDetails(page, 'codePanel');
  await field(page,'codeLive').uncheck();
  await field(page,'code').fill(mixed);
  await click(page,'codeApply');
  await until(async () => assert.equal(await field(page,'codeStatus').innerText(), mixedError.replace('読み込み','反映')));
  assert.equal(await source(page), before);
  await click(page, 'codeDiscard');
  await history(page, 1, 0);
});

test('84 大容量画像付き資料・30MiB境界・容量超過時の原本と履歴', async (page, tmp) => {
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800; canvas.height = 800;
    const ctx = canvas.getContext('2d'), pixels = ctx.createImageData(canvas.width,canvas.height);
    let random = 123456789;
    for (let i=0; i<pixels.data.length; i+=4) {
      random ^= random << 13; random ^= random >>> 17; random ^= random << 5;
      pixels.data[i] = random & 255; pixels.data[i+1] = (random >>> 8) & 255; pixels.data[i+2] = (random >>> 16) & 255; pixels.data[i+3] = 255;
    }
    ctx.putImageData(pixels, 0, 0);
    return canvas.toDataURL();
  });
  const deck = html('<style>#photo{width:60px;height:60px;background-image:url(' + png +
    ')}</style><h1 id="heading">編集前</h1><div id="photo"></div><table><tr><td id="cell"></td></tr></table>'+
    '<div id="perf-scroll" style="width:100px;height:60px;overflow:auto"><div style="height:250px"></div></div>');
  assert.ok(Buffer.byteLength(deck) > 2 * 1024 * 1024);
  const recommended=20*1024*1024;
  const atRecommended=deck+'<!--'+'a'.repeat(recommended-Buffer.byteLength(deck)-7)+'-->';
  assert.equal(Buffer.byteLength(atRecommended),recommended);
  for(const [name,raw] of [['recommended.html',atRecommended],['recommended-over.html',atRecommended+' ']]){
    await loadPayload(page,name,raw);
    assert.equal((await source(page)).length,raw.length);
    await history(page,0,0);
  }
  // Reset the renderer before measuring the 30MiB case, so the baseline is not a 20MiB document.
  await page.reload();
  await click(page,'startupSample');
  await ready(page);
  const padding = HTML_LIMIT - Buffer.byteLength(deck) - 7;
  const exact = deck + '<!--' + 'あ'.repeat(Math.floor(padding / 3)) + 'a'.repeat(padding % 3) + '-->';
  const over = exact + 'a';
  assert.equal(Buffer.byteLength(exact), HTML_LIMIT);
  const large = path.join(tmp,'boundary.html'), tooLarge = path.join(tmp,'over.html');
  await fs.writeFile(large,exact);
  await fs.writeFile(tooLarge,over);
  const cdp = await page.context().newCDPSession(page);
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const usage = await cdp.send('Runtime.getHeapUsage');
    return Math.round((usage.usedSize + (usage.backingStorageSize || 0))/1048576);
  };
  const startHeap = await heap();
  let start = Date.now();
  await openFile(page,large);
  const loadMs = Date.now()-start;
  const loadedHeap = await heap();
  assert.match(await preview(page).locator('#photo').evaluate(el => getComputedStyle(el).backgroundImage.slice(0,32)), /^url\("data:image\/png;base64,/);
  await pick(page, '#heading', '編集前');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await field(page,'directTextValue').fill('編集前超過');
  await page.keyboard.press('Control+Enter');
  await status(page,'directTextError', /変更後.*30MiB/);
  assert.equal(await field(page,'directTextValue').inputValue(),'編集前超過');
  assert.equal(await field(page,'undo').isDisabled(),true);
  await field(page,'directTextValue').fill('済');
  start = Date.now();
  await page.keyboard.press('Control+Enter');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await until(async () => assert.equal(await preview(page).locator('#heading').innerText(),'済'));
  const editMs = Date.now()-start;
  await history(page,1,0);
  await click(page,'undo');
  await ready(page);
  await history(page,0,1);
  await click(page,'redo');
  await ready(page);
  await history(page,1,0);
  assert.deepEqual(await download(page,'boundary_編集済.html'),Buffer.from(exact.replace('編集前','済')));
  await preview(page).locator('#cell').click();
  await status(page,'tablePosition', /1行目・1列目/);
  await field(page,'tableValue').fill('表');
  await click(page,'tableApply');
  await tableApplied(page);
  await history(page,2,0);
  assert.deepEqual(await download(page,'boundary_編集済.html'),Buffer.from(exact.replace('編集前','済').replace('id="cell"></td>','id="cell">表</td>')));
  const editedHeap = await heap();
  const historySize = await page.evaluate(() => editHistory.state().bytes);
  assert.ok(historySize > 0 && historySize < 4096);
  await openFile(page,tooLarge,false);
  await status(page,'status', /上限は30MiB/);
  await history(page,2,0);
  await click(page,'paste');
  // Assign in-page to avoid timing the automation protocol's large synthetic clipboard operation.
  const setTextarea = (id,value) => page.evaluate(({id,value}) => {
    const el = document.getElementById(id);
    el.value=value;
    el.dispatchEvent(new Event('input',{bubbles:true}));
  },{id,value});
  await setTextarea('pasteSource',over);
  await click(page,'pasteLoad');
  await status(page,'pasteError', /上限は30MiB/);
  await setTextarea('pasteSource','\x60\x60\x60'+'html\n'+exact+'\n'+'\x60\x60\x60');
  await Promise.all([answer(page,true,/破棄/),click(page,'pasteLoad')]);
  await ready(page);
  await history(page,0,0);
  await openDetails(page,'codePanel');
  await field(page,'codeLive').uncheck();
  await setTextarea('code',over);
  await click(page,'codeApply');
  await status(page,'codeStatus', /上限は30MiB/);
  assert.equal(await field(page,'undo').isDisabled(),true);
  const boundaryEdit = exact.replace('編集前','更新済');
  await setTextarea('code',boundaryEdit);
  await settledLoad(page);
  await (await frame(page)).evaluate(()=>document.getElementById('perf-scroll').scrollTop=100);
  await page.waitForFunction(()=>previewScroll?.items.some(item=>item.id==='perf-scroll'&&item.y===100));
  const beforeCodeHeap=await heap();
  start=Date.now();
  await click(page,'codeApply');
  await status(page,'codeStatus', /コードを反映しました/);
  await settledLoad(page);
  await until(async()=>assert.equal(await preview(page).locator('#perf-scroll').evaluate(el=>el.scrollTop),100));
  const codeEditMs=Date.now()-start;
  const afterCodeHeap=await heap();
  await history(page,1,0);
  assert.deepEqual(await download(page,'pasted_編集済.html'),Buffer.from(boundaryEdit));
  console.log('  30MiB source apply with nested scroll: '+codeEditMs+' ms; editor renderer JS heap after GC (before / after): '+beforeCodeHeap+' / '+afterCodeHeap+' MiB');
  console.log('  30MiB load / text edit: '+loadMs+' / '+editMs+' ms; editor renderer JS heap after GC (start / loaded / edited): '+startHeap+' / '+loadedHeap+' / '+editedHeap+' MiB; retained history estimate '+(historySize/1048576).toFixed(1)+' MiB');
});

// Issue #17: deliberately omit document wrappers; never use an actual business document.
const optionalFixture = '<title>合成資料</title>\n<meta charset="UTF-8">\n<style>p{margin:8px}td{min-width:80px;height:30px}img{display:block}</style>\n' +
  '<section id="deck"><h1 id="heading">同じ文章</h1><p id="other">同じ文章</p>' +
  '<p id="mixed">前の文章<strong>強調</strong>後の文章</p>' +
  '<table id="table"><tr><td id="cell">表</td></tr></table>' +
  '<img id="photo" style="width:40px;height:auto" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></section>\n<p id="outside">区切り対象</p>\n' +
  '<script>document.body.dataset.presented="yes";</script>';

test('85 タグ省略HTMLの入力経路・非HTML拒否', async (page) => {
  const variants = [
    html('<h1>通常</h1>'),
    optionalFixture,
    '<title>復習スライド</title><meta charset="utf-8"><style>details{padding:1rem}</style><details open><summary>確認問題</summary>本文</details>',
    html('<h1>DOCTYPEなし</h1>').replace(/^<!doctype html>\n/i,''),
    '<!doctype html><title>省略</title><p>本文</p>',
    '<head><meta charset="UTF-8"></head><p>本文</p>',
    '<body><p>本文</p></body>',
    '\uFEFF<!-- 合成 --><TITLE>省略</TITLE><P>本文</P>',
    '<!-- leading --><html><body><p>本文</p></body></html>',
  ];
  for (const [i,raw] of variants.entries()) {
    await loadPayload(page,'optional-'+i+'.html',raw);
    assert.equal(await source(page),raw);
    assert.deepEqual(await download(page,'optional-'+i+'_編集済.html'),Buffer.from(raw));
  }
  await paste(page,'\x60\x60\x60html\n'+optionalFixture+'\n\x60\x60\x60');
  assert.equal(await source(page),optionalFixture);
  await openDetails(page,'codePanel');
  const code = field(page,'code');
  const changed = optionalFixture.replace('合成資料','更新資料');
  await code.fill(changed);
  await click(page,'codeApply');
  await status(page,'codeStatus',/コードを反映しました/);
  await history(page,1,0);
  assert.equal(await source(page),changed);
  const rejected = [
    ['',/HTMLソースを入力/],
    ['ただの文章',/自己完結したHTML資料/],
    ['<p>断片です</p>',/自己完結したHTML資料/],
    ['<details><summary>断片です</summary>本文</details>',/自己完結したHTML資料/],
    ['{"data":"<html>"}',/自己完結したHTML資料/],
    ['<?xml version="1.0"?><root><p>XML</p></root>',/自己完結したHTML資料/],
    ['<!-- <html><body>偽タグ</body></html> -->',/自己完結したHTML資料/],
    ['<script>const text="<html><p>偽タグ</p>";</script>',/自己完結したHTML資料/],
    ['<style>p::before{content:"<html>"}</style>',/自己完結したHTML資料/],
  ];
  await click(page,'paste');
  for(const [input,pattern] of rejected){
    await field(page,'pasteSource').fill(input);
    await click(page,'pasteLoad');
    await status(page,'pasteError',pattern);
  }
  await click(page,'pasteCancel');
  await code.fill(rejected[2][0]);
  await click(page,'codeApply');
  await status(page,'codeStatus',rejected[2][1]);
  await click(page,'codeDiscard');
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'fragment.html',rejected[2][0],false)]);
  await status(page,'status',rejected[2][1]);
  assert.equal(await source(page),changed);
  await history(page,1,0);
});

test('86 省略HTMLの編集・保存バイト・履歴', async (page) => {
  const raw = '\uFEFF'+optionalFixture.replace(/\n/g,'\r\n');
  await loadPayload(page,'optional-edit.html',raw);
  assert.deepEqual(await download(page,'optional-edit_編集済.html'),Buffer.from(raw));
  await pick(page,'#heading','同じ文章');
  await manualText(page,'更新した文章');
  let expected=raw.replace('<h1 id="heading">同じ文章','<h1 id="heading">更新した文章');
  assert.equal(await source(page),expected);
  assert.equal(await preview(page).locator('#other').innerText(),'同じ文章');
  await pickFragment(page,'#mixed',0,'前の文章');
  await manualText(page,'更新前半');
  expected=expected.replace('前の文章<strong>','更新前半<strong>');
  assert.equal(await source(page),expected);
  await pick(page,'#heading','更新した文章');
  await fillDesign(page,{fontSize:'26'});
  await click(page,'styleApply');
  await status(page,'styleStatus',/デザインを反映しました/);
  expected=expected.replace('<h1 id="heading">','<h1 id="heading" style="font-size: 26px;">');
  assert.equal(await source(page),expected);
  await pick(page,'#cell','表');
  await clickTableStructure(page, 'row-after');
  await tableApplied(page);
  expected=expected.replace('</tr></table>','</tr><tr><td></td></tr></table>');
  assert.equal(await source(page),expected);
  // The implicit body must not become a source-level wrapper when inserting a separator.
  await pick(page,'#outside','区切り対象');
  await click(page,'lineBefore');
  await status(page,'status',/区切り線を反映しました/);
  expected=expected.replace('<p id="outside">','<hr><p id="outside">');
  assert.equal(await source(page),expected);
  await preview(page).locator('#photo').click();
  await status(page,'selKindText',/画像/);
  await field(page,'imageSize').fill('60');
  await click(page,'imageApply');
  await status(page,'imageStatus',/画像を反映しました/);
  const afterImage=expected.replace('width:40px;height:auto"','width:40px;height:auto; width: 60px; height: auto; aspect-ratio: auto;"');
  assert.equal(await source(page),afterImage);
  await click(page,'undo');
  await ready(page);
  assert.equal(await source(page),expected);
  await click(page,'redo');
  await ready(page);
  assert.equal(await source(page),afterImage);
  await click(page,'diff');
  assert.match(await field(page,'diffAfter').innerText(),/更新した文章/);
  await click(page,'diffClose');
  const saved=await download(page,'optional-edit_編集済.html');
  assert.deepEqual(saved,Buffer.from(afterImage));
  assert.doesNotMatch(afterImage,/<(?:!doctype|html|head|body|tbody)(?:\s|>)/i);
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'optional-saved.html',saved)]);
  assert.equal(await source(page),afterImage);
  await pick(page,'#other','同じ文章');
  await manualText(page,'もう一つ');
  await Promise.all([answer(page,true,/原本に戻しますか/),clickReset(page)]);
  await ready(page);
  assert.equal(await source(page),afterImage);
});

test('87 文書モード・注意表示・別名保存後の直接表示', async (page,tmp) => {
  const body='<title>文書モード</title><style>p{width:100;height:50%;background:red}</style><p id="probe">test</p>';
  const modes=[
    ['<!doctype html>'+body,'CSS1Compat',false],
    [body,'BackCompat',true],
    ['<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">'+body,'BackCompat',true],
    ['<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd">'+body,'CSS1Compat',true],
  ];
  for(const [i,[raw,mode,warning]] of modes.entries()){
    await loadPayload(page,'mode-'+i+'.html',raw);
    assert.equal(await (await frame(page)).evaluate(()=>document.compatMode),'CSS1Compat');
    assert.equal(/互換モード|旧式のDOCTYPE/.test(await field(page,'notice').textContent()),warning);
    const width=await preview(page).locator('#probe').evaluate(el=>el.getBoundingClientRect().width);
    const saved=await download(page,'mode-'+i+'_編集済.html');
    assert.deepEqual(saved,Buffer.from(raw));
    const target=path.join(tmp,'mode-'+i+'.html');
    await fs.writeFile(target,saved);
    const direct=await page.context().newPage();
    try{
      await direct.goto(pathToFileURL(target).href);
      assert.equal(await direct.evaluate(()=>document.compatMode),mode);
      if(mode==='BackCompat'){
        assert.equal(await direct.locator('#probe').evaluate(el=>el.getBoundingClientRect().width),100);
        assert.notEqual(width,100);
      }
    }finally{await direct.close()}
  }
});

test('88 省略HTMLの安全性・JS切替・境界', async (page, tmp) => {
  await loadPayload(page,'safe-optional.html',optionalFixture);
  const doc=preview(page);
  assert.equal(await field(page,'preview').getAttribute('sandbox'),'allow-scripts');
  const csp=doc.locator('meta[http-equiv="Content-Security-Policy"]');
  assert.match(await csp.getAttribute('content'),/script-src 'nonce-.*connect-src 'none'/);
  assert.equal(await doc.locator('body').getAttribute('data-presented'),null);
  await trusted(page);
  await until(async()=>assert.equal(await doc.locator('body').getAttribute('data-presented'),'yes'));
  assert.match(await csp.getAttribute('content'),/script-src 'unsafe-inline';.*connect-src 'none'/);
  await status(page,'notice',/互換モード/);
  await click(page,'safe');
  await ready(page);
  assert.equal(await doc.locator('body').getAttribute('data-presented'),null);
  const prefix='<title>拒否</title><meta charset="UTF-8"><p>本文</p>';
  const rejected=[
    [prefix+'<img src="./asset.png">',/外部・相対URL/],
    [prefix+'<style>p{background:url(https://example.invalid/test.png)}</style>',/外部・相対URL/],
    [prefix+'<iframe></iframe>',/特殊要素/],
    [prefix.replace('UTF-8','Shift_JIS'),/UTF-8以外/],
    [prefix+'\0',/NUL/],
  ];
  for(const [i,[input,pattern]] of rejected.entries()){
    await loadPayload(page,'reject-'+i+'.html',input,false);
    await status(page,'status',pattern);
    assert.equal(await source(page),optionalFixture);
  }
  // Exercise the same existing reference guard on the other two input paths.
  await click(page,'paste');
  await field(page,'pasteSource').fill(rejected[1][0]);
  await click(page,'pasteLoad');
  await status(page,'pasteError',rejected[1][1]);
  await click(page,'pasteCancel');
  await openDetails(page,'codePanel');
  await field(page,'code').fill(rejected[1][0]);
  await click(page,'codeApply');
  await status(page,'codeStatus',rejected[1][1]);
  await click(page,'codeDiscard');
  assert.equal(await source(page),optionalFixture);
  await loadPayload(page,'bad-utf8.html',Buffer.from([0xff]),false);
  await status(page,'status',/読み込みできません/);
  const large=prefix+'<!--'+'a'.repeat(HTML_LIMIT-Buffer.byteLength(prefix)-7)+'-->';
  assert.equal(Buffer.byteLength(large),HTML_LIMIT);
  // Pass the 30 MiB files by path: an in-memory buffer is sent through the automation
  // protocol and can time out in setFiles before the product sees the file (#91).
  const limitFile=path.join(tmp,'optional-limit.html'),overFile=path.join(tmp,'optional-over.html');
  await fs.writeFile(limitFile,large);
  await fs.writeFile(overFile,large+'a');
  // Opening by path took about 3.7 s locally, up to settled layout (Windows Edge, 2026-12-10); the shown
  // file name gets its own 15 s bound so a slower runner is not judged by the 4.5 s default.
  await openFile(page,limitFile,true,15_000);
  assert.equal((await source(page)).length,large.length);
  await openFile(page,overFile,false);
  await status(page,'status',/上限は30MiB/);
  assert.equal(await source(page),large);
  await history(page,0,0);
});

// Issue #15 stage 1: reuse one synthetic document; stage 2 can use the same static slide structure.
async function openInteractionDemo(page) {
  const raw=await fs.readFile(interactionFixture,'utf8');
  await loadPayload(page,'preview-interaction-demo.html',Buffer.from(raw));
  await trusted(page);
  return raw;
}
async function demoPage(page,number) {
  await until(async()=>assert.equal(await preview(page).locator('#deck').getAttribute('data-page'),String(number)));
}
test('89 JS実行時の編集と資料操作・同じページとアニメーション',async page=>{
  const raw=await openInteractionDemo(page);
  const rendered=await renderSource(page),f=await frame(page);
  await demoPage(page,1);
  await pick(page,'#first','第1ページの文章');
  await f.locator('#first').press('ArrowRight');
  await demoPage(page,1);
  assert.deepEqual(await f.evaluate(()=>demoStats),{windowClick:0,click:0,pointerdown:0,mousedown:0,keydown:0});
  await interaction(page,'operate');
  await preview(page).locator('#first').click();
  await demoPage(page,2);
  assert.equal(await field(page,'value').count(),0);
  assert.equal(await field(page,'directTextDialog').isVisible(),false);
  await f.evaluate(()=>window.qaAnimation=document.querySelector('#spin').getAnimations()[0]);
  await interaction(page,'edit');
  await demoPage(page,2);
  const counts=await f.evaluate(()=>({...demoStats}));
  await pick(page,'#early','押下で進む文章');
  await preview(page).locator('#next2').click();
  await status(page,'status',/直接編集できません/);
  await demoPage(page,2);
  assert.deepEqual(await f.evaluate(()=>demoStats),counts);
  assert.equal(await f.evaluate(()=>qaAnimation===document.querySelector('#spin').getAnimations()[0]),true);
  await interaction(page,'operate');
  await preview(page).locator('#next2').click();
  await demoPage(page,3);
  await preview(page).locator('#prev2').click();
  await demoPage(page,2);
  await f.locator('#second').press('ArrowRight');
  await demoPage(page,3);
  assert.equal(await renderSource(page),rendered);
  assert.equal(await source(page),raw);
  await history(page,0,0);

  // PR #19 P2: the old floating mode switch intercepted a document's fixed bottom-left Next button.
  // Reproduce with synthetic content, actual mouse coordinates and both desktop sizes.
  await preview(page).locator('#prev2').click();await demoPage(page,2);
  await preview(page).locator('#prev').click();await demoPage(page,1);
  await f.evaluate(()=>Object.assign(document.querySelector('#next').style,{
    position:'fixed',bottom:'0',left:'0',width:'330px',height:'48px'
  }));
  for(const [width,height] of [[1366,768],[1093,614]]){
    await page.setViewportSize({width,height});
    for(const codeOpen of [false,true]){
      if(await field(page,'codePanel').evaluate(el=>el.open)!==codeOpen)await click(page,'codeToggle');
      const stageBefore=await field(page,'stage').boundingBox();
      await interaction(page,'edit');
      assert.equal(await reachable(page,'interactionOperate'),true);
      assert.deepEqual(await field(page,'stage').boundingBox(),stageBefore);
      await interaction(page,'operate');
      assert.equal(await reachable(page,'interactionEdit'),true);
      assert.deepEqual(await field(page,'stage').boundingBox(),stageBefore);
      const band=await page.locator('.runBand').boundingBox();
      const stage=await field(page,'stage').boundingBox();
      assert.ok(band.y+band.height<=stage.y+0.5,'mode row overlaps preview');
      const next=await f.locator('#next').boundingBox();
      assert.ok(next,'fixed Next button not visible');
      const x=next.x+next.width/2,y=next.y+next.height/2;
      assert.equal(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.id,{x,y}),'preview',
        'document Next button is covered by editor chrome');
      await page.mouse.click(x,y);
      await demoPage(page,2);
      assert.equal(await field(page,'interactionOperate').getAttribute('aria-pressed'),'true');
      await preview(page).locator('#prev').click();await demoPage(page,1);
    }
  }
  await click(page,'codeToggle');
  assert.equal(await renderSource(page),rendered);
  assert.equal(await source(page),raw);
  await history(page,0,0);
  await preview(page).locator('#next').click();await demoPage(page,2);
  await click(page,'safe');
  await staticPage(page,2,3);
  assert.equal(await field(page,'interactionEdit').isVisible(),false);
  assert.equal(await preview(page).locator('.slide.on').count(),0);
  assert.equal(await source(page),raw);
  await history(page,0,0);
});

test('90 JS実行時の原本照合・後続ページ編集と保存',async page=>{
  const raw=await openInteractionDemo(page);
  await interaction(page,'operate');
  await preview(page).locator('#next').click();await demoPage(page,2);
  await interaction(page,'edit');
  await preview(page).locator('#changed').click();await status(page,'status',/動的な要素|対応不明/);
  await preview(page).locator('#new').click();await status(page,'status',/直接編集できません/);
  const f=await frame(page);
  await f.evaluate(()=>{const el=document.getElementById('second'),copy=el.cloneNode(true);copy.id='duplicate';el.after(copy)});
  await preview(page).locator('#duplicate').click();await status(page,'status',/直接編集できません/);
  await f.evaluate(()=>document.getElementById('duplicate').remove());
  await pick(page,'#second','第2ページの文章');
  const rendered=await renderSource(page);
  await manualText(page,'第2ページを修正');
  await demoPage(page,2);
  assert.equal(await renderSource(page),rendered);
  assert.equal(await preview(page).locator('#second').innerText(),'第2ページを修正');
  const expected=raw.replace('第2ページの文章','第2ページを修正');
  assert.equal(await source(page),expected);
  await history(page,1,0);
  await interaction(page,'operate');
  assert.deepEqual(await download(page,'preview-interaction-demo_編集済.html'),Buffer.from(expected));
  assert.equal(await source(page),expected);await history(page,1,0);
  await interaction(page,'edit');
  assert.equal(await field(page,'value').count(),0);
  assert.equal(await field(page,'directTextDialog').isVisible(),false);
});

// Case 91 deliberately exercises both line-ending variants regardless of Git checkout settings.
async function case91Open(page, crlf) {
  const lf=(await fs.readFile(interactionFixture,'utf8')).replace(/\r\n?/g,'\n');
  const raw=crlf?lf.replace(/\n/g,'\r\n'):lf;
  const name=crlf?'qa91-crlf.html':'qa91-lf.html';
  assert.ok(raw.includes(crlf?'\r\n':'\n'));
  await loadPayload(page,name,Buffer.from(raw));
  await trusted(page);
  await settledLoad(page);
  await case91Source(page,raw,raw);
  return {raw,downloadName:name.replace(/\.html$/,'_編集済.html')};
}
async function case91Source(page, expected, originalRaw) {
  assert.equal(await source(page),expected);
  assert.deepEqual(await page.evaluate(()=>({source,original})),{source:expected,original:originalRaw});
}
// A marker posted by the same preview follows the tested notification.
// Observe its delivery after the product listener instead of sleeping.
async function case91Post(page, f, data) {
  await page.evaluate(()=>{
    window.qa91Fence=false;
    const listener=e=>{
      if(e.source!==document.getElementById('preview').contentWindow||e.data?.kind!=='qa91-fence')return;
      window.qa91Fence=true;
      window.removeEventListener('message',listener);
    };
    window.addEventListener('message',listener);
  });
  await f.evaluate(d=>{
    parent.postMessage(d,'*');
    parent.postMessage({kind:'qa91-fence'},'*');
  },data);
  await page.waitForFunction(()=>window.qa91Fence===true);
}
async function case91Original(page){
  const {raw,downloadName}=await case91Open(page,true);
  await pick(page,'#first','第1ページの文章');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await field(page,'directTextValue').fill('未反映の文章');
  await field(page,'directTextValue').dispatchEvent('compositionstart');
  assert.equal(await field(page,'directTextApply').isDisabled(),true);
  assert.equal(await field(page,'directTextDialog').isVisible(),true);
  await field(page,'directTextValue').dispatchEvent('compositionend');
  assert.equal(await field(page,'directTextValue').inputValue(),'未反映の文章');
  assert.equal(await field(page,'interactionEdit').getAttribute('aria-pressed'),'true');
  assert.equal(await source(page),raw);
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await interaction(page,'operate');
  assert.equal(await field(page,'value').count(),0);
  assert.equal(await field(page,'code').evaluate(el=>el.readOnly),true);
  assert.equal(await field(page,'undo').isDisabled(),true);
  const f=await frame(page);
  const old=await f.evaluate(()=>{const el=document.querySelector('#first'),attr=Array.from(el.attributes).find(a=>a.name.startsWith('data-hpe-'));return {key:attr.name.slice('data-hpe-'.length),id:attr.value,kind:'selected',selection:'text',value:el.textContent,revision:0}});
  await case91Post(page,f,old);
  assert.equal(await page.evaluate(()=>selected),null);
  await interaction(page,'edit');
  await case91Post(page,f,old);
  assert.equal(await page.evaluate(()=>selected),null);
  assert.equal(await field(page,'value').count(),0);
  assert.equal(await field(page,'directTextDialog').isVisible(),false);
  await openDetails(page,'codePanel');
  const code=field(page,'code');
  const draft=raw.replace('第1ページの文章','未反映コード');
  await code.fill(draft);
  await Promise.all([answer(page,false,/まだ反映していない/),click(page,'interactionOperate')]);
  assert.equal(await code.inputValue(),draft.split('\r\n').join('\n'));
  assert.match(await code.inputValue(),/未反映コード/);
  assert.equal(await field(page,'interactionEdit').getAttribute('aria-pressed'),'true');
  await case91Source(page,raw,raw);
  await Promise.all([answer(page,true,/まだ反映していない/),interaction(page,'operate')]);
  // Only the textarea API normalizes line endings. Never normalize source or saved bytes.
  assert.equal(await code.inputValue(),raw.split('\r\n').join('\n'));
  await case91Source(page,raw,raw);
  await history(page,0,0);
  assert.deepEqual(await download(page,downloadName),Buffer.from(raw));
  assert.equal(await code.evaluate(el=>el.readOnly),true);
  assert.equal(await field(page,'preview').getAttribute('sandbox'),'allow-scripts');
  assert.match(await preview(page).locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'),/script-src 'unsafe-inline';.*connect-src 'none';.*form-action 'none'/);
  await preview(page).locator('#next').click();await demoPage(page,2);
  assert.equal(await preview(page).locator('#link').getAttribute('href'),null);
  await preview(page).locator('#link').click();await demoPage(page,2);
  await preview(page).locator('#submit').click();await demoPage(page,2);
  assert.equal(await source(page),raw);await history(page,0,0);
  await interaction(page,'edit');
  await pick(page,'#second','第2ページの文章');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await field(page,'directTextValue').fill('反映中の文章');
  // The real partial update is asynchronous; check the gate within the initiating task.
  const gate=await page.evaluate(()=>{
    document.getElementById('directTextApply').click();
    const busy=!!pending,disabled=document.getElementById('interactionOperate').disabled;
    setInteractionMode('operate');
    return {busy,disabled,mode:interactionMode,request:modeRequest};
  });
  assert.deepEqual(gate,{busy:true,disabled:true,mode:'edit',request:null});
  await status(page,'status',/^反映しました。/);
  await click(page,'safe');await ready(page);
  assert.equal(await code.evaluate(el=>el.readOnly),false);
  const expected=raw.replace('第2ページの文章','反映中の文章');
  await case91Source(page,expected,raw);
  await history(page,1,0);
  assert.deepEqual(await download(page,downloadName),Buffer.from(expected));
  await click(page,'undo');await settledLoad(page);
  await case91Source(page,raw,raw);await history(page,0,1);
  assert.deepEqual(await download(page,downloadName),Buffer.from(raw));
  await click(page,'redo');await settledLoad(page);
  await case91Source(page,expected,raw);await history(page,1,0);
  assert.deepEqual(await download(page,downloadName),Buffer.from(expected));
}

// Independent LF document and page: prove the same well-formed notification
// is rejected for the wrong mode/revision/session but accepted when current.
async function case91Safety(page){
  const {raw,downloadName}=await case91Open(page,false);
  await page.evaluate(()=>{
    window.qa91Selection=null;
    window.addEventListener('message',e=>{
      if(e.source===document.getElementById('preview').contentWindow&&e.data?.kind==='selected'&&e.data.value==='第1ページの文章')
        window.qa91Selection=e.data;
    });
  });
  await pick(page,'#first','第1ページの文章');
  const old=await page.evaluate(()=>window.qa91Selection);
  assert.ok(old,'Real selection notification was not observed');
  assert.equal(old.revision,await page.evaluate(()=>interactionRevision));
  const f=await frame(page);
  await interaction(page,'operate');
  const operateRevision=await page.evaluate(()=>interactionRevision);
  await case91Post(page,f,{...old,revision:operateRevision});
  assert.equal(await page.evaluate(()=>selected),null,'Current notification must be rejected in operate mode');
  assert.equal(await field(page,'code').evaluate(el=>el.readOnly),true);
  assert.equal(await field(page,'undo').isDisabled(),true);
  assert.equal(await field(page,'redo').isDisabled(),true);
  await interaction(page,'edit');
  const revision=await page.evaluate(()=>interactionRevision);
  assert.notEqual(revision,old.revision);
  await case91Post(page,f,old);
  assert.equal(await page.evaluate(()=>selected),null,'Stale notification must be rejected in edit mode');
  await case91Post(page,f,{...old,revision,key:'qa91-wrong-session'});
  assert.equal(await page.evaluate(()=>selected),null,'Wrong session must be rejected');
  assert.equal(await field(page,'directTextDialog').isVisible(),false);
  // Positive control uses exactly the same real message with only the current revision.
  await case91Post(page,f,{...old,revision});
  assert.equal(await page.evaluate(()=>selected?.old),'第1ページの文章','Valid current notification must be accepted');

  await openDetails(page,'codePanel');
  const code=field(page,'code');
  assert.equal(await code.inputValue(),raw);
  assert.equal(await code.evaluate(el=>el.readOnly),false);
  const draft=raw.replace('第1ページの文章','IME未反映');
  await code.dispatchEvent('compositionstart');
  await code.fill(draft);
  assert.equal(await field(page,'codeApply').isDisabled(),true);
  assert.equal(await field(page,'interactionOperate').isDisabled(),true);
  await page.evaluate(()=>setInteractionMode('operate'));
  assert.equal(await field(page,'interactionEdit').getAttribute('aria-pressed'),'true');
  assert.equal(await code.inputValue(),draft);
  await code.dispatchEvent('compositionend');
  await click(page,'codeDiscard');
  assert.equal(await code.inputValue(),raw);
  await case91Source(page,raw,raw);await history(page,0,0);

  await interaction(page,'operate');
  assert.equal(await field(page,'preview').getAttribute('sandbox'),'allow-scripts');
  const policy=await preview(page).locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  for(const directive of ["default-src 'none'","script-src 'unsafe-inline'","connect-src 'none'","frame-src 'none'","object-src 'none'","form-action 'none'"])
    assert.ok(policy.split(';').map(s=>s.trim()).includes(directive),'Missing CSP: '+directive);
  // The context is offline, the hostname is reserved, and the runner also
  // requires zero HTTP(S) requests. A CSP event distinguishes denial by the
  // policy from a fetch rejected solely because the browser is offline.
  const denial=await f.evaluate(async()=>{
    let timer;
    const violation=new Promise(resolve=>{
      const listener=e=>{
        if(e.effectiveDirective!=='connect-src')return;
        clearTimeout(timer);document.removeEventListener('securitypolicyviolation',listener);
        resolve(e.effectiveDirective);
      };
      document.addEventListener('securitypolicyviolation',listener);
      timer=setTimeout(()=>{document.removeEventListener('securitypolicyviolation',listener);resolve(null)},2000);
    });
    let rejected=false,parentBlocked=false;
    try{await fetch('https://example.invalid/hpe-qa91')}catch{rejected=true}
    try{void parent.document}catch(e){parentBlocked=e.name==='SecurityError'}
    return {rejected,violation:await violation,parentBlocked};
  });
  assert.deepEqual(denial,{rejected:true,violation:'connect-src',parentBlocked:true});
  // A normal document action still works, while link and form cannot navigate.
  await preview(page).locator('#next').click();await demoPage(page,2);
  assert.equal(await preview(page).locator('#link').getAttribute('href'),null);
  const beforeUrl=f.url(),navigations=[];
  const onNavigation=changed=>{if(changed===f)navigations.push(changed.url())};
  page.on('framenavigated',onNavigation);
  try{
    await preview(page).locator('#link').click();await demoPage(page,2);

    // The sandbox blocks native submission before a submit event can fire.
    // Exercise the independent JS guard with a cancelable synthetic event,
    // without changing sandbox/CSP or initiating a native submission.
    const guard=await f.evaluate(()=>{
      const button=document.getElementById('submit'),form=button.form;
      const event=new SubmitEvent('submit',{bubbles:true,cancelable:true,submitter:button});
      const dispatched=form.dispatchEvent(event);
      window.qa91FormClick=null;
      button.addEventListener('click',e=>{window.qa91FormClick=e},{once:true});
      return {dispatched,prevented:event.defaultPrevented,trusted:event.isTrusted,
        valid:form.checkValidity(),submitButton:button.type==='submit'&&!button.disabled};
    });
    assert.deepEqual(guard,{dispatched:false,prevented:true,trusted:false,valid:true,submitButton:true},
      'The independent JS submit guard must cancel a valid form event');

    // Native click must actually reach the enabled submit button. Do not
    // require a submit event: sandbox denial can precede its dispatch.
    await preview(page).locator('#submit').click();
    const nativeClick=await f.evaluate(()=>{
      const e=window.qa91FormClick;
      return {trusted:e?.isTrusted??false,prevented:e?.defaultPrevented??null};
    });
    assert.deepEqual(nativeClick,{trusted:true,prevented:false},
      'A real, uncanceled click must reach the submit button');
    assert.equal(f.url(),beforeUrl);
    await demoPage(page,2);
    await case91Source(page,raw,raw);await history(page,0,0);
    assert.deepEqual(await download(page,downloadName),Buffer.from(raw));
    // Monitor through the subsequent state and save checks. The retained
    // event also proves that the same document is still present.
    assert.equal(await f.evaluate(()=>window.qa91FormClick?.isTrusted),true);
    assert.equal(f.url(),beforeUrl);
    assert.deepEqual(navigations,[],'Link/form must not navigate the preview');
    console.log('91 branch LF form: native click and independent JS guard passed');
  }finally{
    page.off('framenavigated',onNavigation);
  }

  await interaction(page,'edit');
  await pick(page,'#second','第2ページの文章');
  await manualText(page,'LF正常反映');
  const expected=raw.replace('第2ページの文章','LF正常反映');
  await case91Source(page,expected,raw);await history(page,1,0);
  await interaction(page,'operate');
  assert.deepEqual(await download(page,downloadName),Buffer.from(expected));
}

test('91 操作モード切替の未反映保護・古い通知・既存安全制約',async page=>{
  const failures=[];
  try{
    await case91Original(page);
    console.log('91 branch CRLF: passed');
  }catch(error){failures.push('CRLF: '+(error.stack||error))}
  // Run the second branch even if the first failed, on a clean page.
  // Reuse the offline context so the existing request monitor covers both.
  let independent;
  try{
    independent=await page.context().newPage();
    const errors=[];
    independent.on('pageerror',error=>errors.push(error.message));
    await independent.goto(pathToFileURL(app).href,{timeout:15000});
    await case91Safety(independent);
    assert.deepEqual(errors,[],'Independent page errors');
    console.log('91 branch LF safety: passed');
  }catch(error){failures.push('LF safety: '+(error.stack||error))}
  finally{await independent?.close()}
  assert.deepEqual(failures,[],'Case 91 branch failures');
});

// Issue #15 stage 2: wait for the actual ready/ACK and the matching visible page.
async function staticPage(page,index,count) {
  await until(async()=>{
    assert.equal(await page.evaluate(()=>!trusted&&ready&&!pageRequest),true);
    assert.equal(await field(page,'pageNumber').innerText(),index+' / '+count,
      'Static page mismatch: '+await field(page,'status').innerText());
    const f=await frame(page);
    assert.deepEqual(await f.evaluate(()=>Array.from(document.querySelectorAll('section.slide'),p=>getComputedStyle(p).display!=='none')),
      Array.from({length:count},(_,i)=>i===index-1));
  });
}
const pageCss='<style>.slide{display:none;min-height:320px;padding:16px}.slide.on{display:flex;flex-direction:column;gap:8px}@media print{.slide{display:block}}</style>';
const staticDeck=(second,css=pageCss)=>html(css+'<main id="deck"><section class="slide"><p id="p1">1枚目</p></section><section class="slide">'+second+'</section><section class="slide"><p id="p3">3枚目</p></section></main>');

test('190 出典リンクの編集・全画面・保存再読込で通信や遷移を起こさない（#106）',async page=>{
  const opened=[], parentUrl=page.url();
  page.context().on('page',p=>opened.push(p));
  const raw=staticDeck('<p id="p2">本文</p><a id="ref" href="https://example.invalid/?a=1&amp;b=2" target="_blank" onclick="window.open(this.href)">出典</a>'+
    '<a id="ref2" href="http://example.invalid/" target="_top">参考</a><a href="#p1">戻る</a>'+
    '<script>location.href="https://example.invalid/"</script>');
  await loadPayload(page,'links.html',raw);
  await staticPage(page,1,3);
  assert.equal(await field(page,'trusted').isDisabled(),false);
  assert.equal(await field(page,'trusted').getAttribute('aria-pressed'),'false');
  await click(page,'pageNext');await staticPage(page,2,3);
  const check=async()=>{
    const f=await frame(page);
    assert.equal(f.url(),'about:srcdoc');
    assert.equal(await f.locator('a[href],a[onclick],script:not([nonce])').count(),0);
    await f.locator('#ref').click();
    await f.locator('#ref2').click({button:'middle'});
    await staticPage(page,2,3);
    assert.equal(page.url(),parentUrl);
    assert.equal(f.url(),'about:srcdoc');
    assert.deepEqual(opened,[]);
  };
  await check();
  await pick(page,'#p2','本文');await manualText(page,'編集後');
  await click(page,'fullscreenOpen');await fullscreenState(page,true);
  await staticPage(page,2,3);await check();
  await click(page,'fullscreenExit');await fullscreenState(page,false);
  await staticPage(page,2,3);
  const saved=await download(page,'links_編集済.html');
  assert.deepEqual(saved,Buffer.from(raw.replace('本文','編集後')));
  await Promise.all([answer(page,true,/原本との差分/),loadPayload(page,'saved.html',saved)]);
  await staticPage(page,1,3);
  assert.equal(await source(page),saved.toString());
  // Edge exposes its own download panel as a page after saving.
  assert.deepEqual(opened.map(p=>p.url()).filter(url=>url!=='edge://downloads-hub/'),[]);
});

test('92 静的ページ認識・前次移動・CSSOMと非対応資料',async page=>{
  const raw=staticDeck('<p id="p2">2枚目</p>');
  await paste(page,raw);await staticPage(page,1,3);
  assert.equal(await field(page,'pagePrev').isDisabled(),true);
  const f=await frame(page),markup=await f.evaluate(()=>document.body.outerHTML),rendered=await renderSource(page);
  await click(page,'pageNext');await staticPage(page,2,3);
  assert.equal(await f.locator('.slide').nth(1).evaluate(el=>getComputedStyle(el).flexDirection),'column');
  assert.equal(await f.evaluate(()=>document.body.outerHTML),markup);
  assert.equal(await renderSource(page),rendered);
  await click(page,'pageNext');await staticPage(page,3,3);
  assert.equal(await field(page,'pageNext').isDisabled(),true);
  await click(page,'pagePrev');await staticPage(page,2,3);
  assert.equal(await source(page),raw);await history(page,0,0);
  assert.deepEqual(await download(page,'pasted_編集済.html'),Buffer.from(raw));
  // A source-defined initial active page is respected; no class is rewritten.
  const active=raw.replace('<section class="slide"><p id="p2">','<section class="slide on"><p id="p2">');
  await paste(page,active);await staticPage(page,2,3);
  await click(page,'pagePrev');await staticPage(page,1,3);
  assert.equal(await preview(page).locator('.slide.on #p2').count(),1);
  assert.equal(await source(page),active);
  // A flow-stacked scroll document keeps all slides visible, gets scroll navigation, and blocks page deletion (#129).
  const scroll=staticDeck('<p id="p2">2枚目</p>','<style>.slide{display:block}</style>');
  await paste(page,scroll);
  await until(async()=>assert.equal(await field(page,'pageNumber').innerText(),'1 / 3'));
  assert.equal(await field(page,'pageNext').isVisible(),true);
  assert.equal(await field(page,'pageDelete').isVisible(),false);
  assert.equal(await preview(page).locator('section.slide:visible').count(),3);
  const conflict=staticDeck('<p id="p2">2枚目</p>',pageCss+'<style>.slide.on p{display:none}</style>');
  await paste(page,conflict);
  assert.equal(await field(page,'pageNext').isVisible(),false);
  await status(page,'status',/自動切替に対応していません/);
  assert.equal(await preview(page).locator('section.slide:visible').count(),0);
  assert.equal(await source(page),conflict);
  // PR #20 P2: selectors observing the original class must not be mistaken
  // for a supported active-rule-only deck.
  for(const selector of ['[class~="on"] #p2','[CLASS="slide on"] #p2','[class] #p2',String.raw`.\6f n #p2`]){
    const attributeDeck=staticDeck('<p id="p2">2枚目</p>',pageCss+'<style>'+selector+'{visibility:hidden}</style>')
      .replace('<section class="slide"><p id="p1">','<section class="slide on"><p id="p1">');
    await paste(page,attributeDeck);
    assert.equal(await field(page,'pageNext').isVisible(),false);
    await status(page,'status',/自動切替に対応していません/);
    assert.equal(await preview(page).locator('section.slide:visible').count(),1);
    assert.equal(await preview(page).locator('.slide.on #p1').count(),1);
    assert.equal(await source(page),attributeDeck);
    await history(page,0,0);
  }
});

test('93 後続静的ページの文章・画像・箱・表・区切り線・履歴・保存',async page=>{
  const png=await imageData(page,'image/png',20,20);
  const raw=staticDeck('<p id="p2">2枚目</p><img id="photo" alt="デモ" src="'+png+'" style="width:40px;height:auto"><div id="box" style="width:120px;height:40px;background:#eef"></div><table id="target" style="width:180px;height:80px"><tbody><tr><td id="cell">表</td></tr></tbody></table>');
  await paste(page,raw);await staticPage(page,1,3);
  // Test editing across pages independently of pointer routing immediately
  // after loading the document. Other cases exercise mouse navigation.
  await field(page,'pageNext').press('Enter');await staticPage(page,2,3);
  await pick(page,'#p2','2枚目');await manualText(page,'2枚目の修正');
  let expected=raw.replace('2枚目</p>','2枚目の修正</p>');
  assert.equal(await source(page),expected);
  await click(page,'lineBefore');await status(page,'status',/区切り線を反映しました/);
  expected=expected.replace('<p id="p2">','<hr><p id="p2">');
  assert.equal(await source(page),expected);await staticPage(page,2,3);
  await pick(page,'#cell','表');await clickTableStructure(page, 'row-after');await tableApplied(page);
  expected=expected.replace('</tr></tbody>','</tr><tr><td></td></tr></tbody>');
  assert.equal(await source(page),expected);await staticPage(page,2,3);
  await pick(page,'#cell','表');await openSelectionPath(page); await tableSelection(page,'表').click();
  await field(page,'tableWidth').fill('260');await click(page,'tableSizeApply');
  await status(page,'status',/表のサイズを反映しました/);
  const afterTable=expected.replace('width:180px;height:80px"','width:180px;height:80px; width: 260px;"');
  assert.equal(await source(page),afterTable);await staticPage(page,2,3);
  await preview(page).locator('#photo').click();await status(page,'selKindText',/画像/);
  await field(page,'imageSize').fill('60');await click(page,'imageApply');await status(page,'imageStatus',/画像を反映しました/);
  const afterImage=afterTable.replace('width:40px;height:auto"','width:40px;height:auto; width: 60px; height: auto; aspect-ratio: auto;"');
  assert.equal(await source(page),afterImage);
  await preview(page).locator('#box').click();await status(page,'selKindText',/ブロック/);
  await fillDesign(page,{boxWidth:'160'});await click(page,'styleApply');await status(page,'styleStatus',/デザインを反映しました/);
  const final=afterImage.replace('width:120px;height:40px;background:#eef"','width:120px;height:40px;background:#eef; width: 160px;"');
  assert.equal(await source(page),final);await history(page,6,0);
  await click(page,'undo');await staticPage(page,2,3);assert.equal(await source(page),afterImage);
  await click(page,'redo');await staticPage(page,2,3);assert.equal(await source(page),final);
  await click(page,'pageNext');await staticPage(page,3,3);
  await click(page,'pagePrev');await staticPage(page,2,3);await history(page,6,0);
  assert.deepEqual(await download(page,'pasted_編集済.html'),Buffer.from(final));
  assert.doesNotMatch(final,/data-hpe-/);
});

test('94 JS停止時のページ復元・曖昧時の初期表示・切替保護',async page=>{
  const raw=await openInteractionDemo(page);
  await interaction(page,'operate');await preview(page).locator('#next').click();await demoPage(page,2);
  await click(page,'safe');await staticPage(page,2,3);
  await pick(page,'#second','第2ページの文章');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await field(page,'directTextValue').fill('未反映');
  await field(page,'directTextValue').dispatchEvent('compositionstart');
  assert.equal(await field(page,'directTextApply').isDisabled(),true);
  assert.equal(await field(page,'directTextDialog').isVisible(),true);
  await field(page,'directTextValue').dispatchEvent('compositionend');
  await staticPage(page,2,3);assert.equal(await field(page,'directTextValue').inputValue(),'未反映');
  assert.equal(await source(page),raw);
  const f=await frame(page),old=await f.evaluate(()=>{const el=document.querySelector('#second'),a=Array.from(el.attributes).find(v=>v.name.startsWith('data-hpe-'));return {key:a.name.slice('data-hpe-'.length),kind:'selected',id:a.value,selection:'text',value:el.textContent,revision:0}});
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await click(page,'pageNext');
  await staticPage(page,3,3);
  await f.evaluate(d=>parent.postMessage(d,'*'),old);await delay(80);
  assert.equal(await field(page,'value').count(),0);assert.equal(await source(page),raw);await history(page,0,0);
  await pick(page,'#third','第3ページの文章');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await field(page,'directTextValue').fill('確定');
  const gate=await page.evaluate(()=>{document.getElementById('directTextApply').click();showPage(pageState.index-1);return {pending:!!pending,request:!!pageRequest,disabled:document.getElementById('pagePrev').disabled}});
  assert.deepEqual(gate,{pending:true,request:false,disabled:true});
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await status(page,'status',/^反映しました。/);
  const expected=raw.replace('第3ページの文章','確定');assert.equal(await source(page),expected);
  await trusted(page);await demoPage(page,1);await interaction(page,'operate');
  await preview(page).locator('#next').click();await demoPage(page,2);
  // A cloned marked page makes restoration ambiguous. The original source stays unchanged.
  await (await frame(page)).evaluate(()=>{const p=document.querySelector('.slide.on');p.after(p.cloneNode(true))});
  await click(page,'safe');await staticPage(page,1,3);await status(page,'status',/現在ページを確認できない/);
  assert.equal(await source(page),expected);await history(page,1,0);
  await trusted(page);await interaction(page,'operate');
  await preview(page).locator('#next').click();await demoPage(page,2);
  // Suppress the real response; stopping JS must still finish after the deadline.
  await page.evaluate(()=>{window.qaDropPageResponse='page-read'});
  await click(page,'safe');await staticPage(page,1,3);
  await status(page,'status',/現在ページを確認できない/);assert.equal(await source(page),expected);
  // Lost show-page ACK must not expose an editable but mismatched page.
  assert.deepEqual(await page.evaluate(()=>window.qaDroppedPageResponses),['page-read']);
  await page.evaluate(()=>{window.qaDropPageResponse='page-shown'});
  const blocked=await page.evaluate(()=>{document.getElementById('pageNext').click();return {inert:document.getElementById('preview').inert,request:!!pageRequest,codeLocked:document.getElementById('code').readOnly}});
  assert.deepEqual(blocked,{inert:true,request:true,codeLocked:true});
  await staticPage(page,1,3);await status(page,'status',/ページ切替の応答がない/);
  assert.deepEqual(await page.evaluate(()=>window.qaDroppedPageResponses),['page-read','page-shown']);
  assert.equal(await source(page),expected);await history(page,1,0);
});

// Issue #21: document navigation at the lower-right must remain clickable,
// even when the editor's own zoom controls are visible.
test('95 資料右下のページ送りと倍率操作の非重複',async page=>{
  const base=await fs.readFile(interactionFixture,'utf8');
  const raw=base.replace('</style>','#next,#next2,#prev2{position:fixed;right:8px;bottom:8px}#prev{position:fixed;right:130px;bottom:8px}</style>');
  assert.notEqual(raw,base);
  await page.setViewportSize({width:1920,height:1080});
  await loadPayload(page,'zoom-overlap-demo.html',Buffer.from(raw));
  await trusted(page);await interaction(page,'operate');
  const separated=async()=>{
    await until(async()=>{
      const stage=await field(page,'stage').boundingBox();
      const zoom=await page.locator('.zoom').boundingBox();
      assert.ok(stage&&zoom&&stage.height>0&&zoom.height>0);
      assert.ok(zoom.y+zoom.height<=stage.y+0.5,'zoom covers the document viewport');
      assert.ok(zoom.x>=0&&zoom.x+zoom.width<=page.viewportSize().width+0.5,'zoom outside the window');
      for(const id of ['zoomOut','zoomLevel','zoomIn','zoomFit'])assert.equal(await reachable(page,id),true,id);
    });
  };
  const navClick=async selector=>{
    let point;
    await until(async()=>{
      const scale=Number(await field(page,'zoomLevel').inputValue());
      point=await framePoint(page,selector,scale);
      assert.equal(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.id,point),'preview');
      await page.mouse.move(point.x,point.y);
      assert.ok(await preview(page).locator(selector).evaluate(el=>el.matches(':hover')),'pointer did not reach document navigation');
    });
    await page.mouse.click(point.x,point.y);
  };
  await field(page,'zoomLevel').selectOption('1.1');await separated();
  await navClick('#next');await demoPage(page,2);
  await click(page,'zoomOut');assert.equal(await field(page,'zoomLevel').inputValue(),'1');
  await click(page,'zoomIn');assert.equal(await field(page,'zoomLevel').inputValue(),'1.1');
  await page.setViewportSize({width:1366,height:768});await separated();
  await navClick('#prev');await demoPage(page,1);
  await click(page,'panelToggle');await separated();
  await navClick('#next');await demoPage(page,2);
  await until(async()=>{
    assert.equal(await page.evaluate(()=>!!docMetrics&&docMetrics.session===session&&docMetrics.sw<=docMetrics.cw+1),true);
  });
  await click(page,'zoomFit');await separated();
  assert.equal(await field(page,'zoomLevel').inputValue(),'1');
  await click(page,'panelTab');await separated();
  await page.setViewportSize({width:1093,height:614});await separated();
  await navClick('#next2');await demoPage(page,3);
  await click(page,'safe');await staticPage(page,3,3);
  await click(page,'pagePrev');await staticPage(page,2,3);
  await click(page,'codeToggle');await separated();
  await click(page,'codeToggle');await separated();
  await pick(page,'#second','第2ページの文章');
  await page.setViewportSize({width:760,height:900});
  await click(page,'panelToggle');await separated();
  assert.equal(await reachable(page,'panelTab'),true);
  await click(page,'panelTab');await separated();
  assert.equal(await source(page),raw);await history(page,0,0);
  assert.deepEqual(await download(page,'zoom-overlap-demo_編集済.html'),Buffer.from(raw));
});

async function chooseInsertedImage(page, buffer, name = 'new.png') {
  const chooser = page.waitForEvent('filechooser');
  await click(page, 'imageInsertPick');
  await (await chooser).setFiles({ name, mimeType: 'application/octet-stream', buffer });
}

async function insertedImage(page) {
  await until(async () => {
    const message = await field(page, 'status').innerText();
    const detail = await field(page, 'imageInsertStatus').textContent();
    assert.match(message, /画像を挿入しました/, 'Status: ' + message + ' / ' + detail);
  }, 8500);
}

test('96 後続ページの段落直後への画像挿入・自動選択・履歴・別名保存', async page => {
  const png = await imageData(page, 'image/png', 40, 20);
  const target = '<p><strong id="target">同じ文章</strong></p>';
  const rest = '<p>次の段落</p>'.repeat(85);
  const css = '<style>'+qaFontCss+'.slide{display:none;width:700px;height:1450px;box-sizing:border-box;padding:16px}' +
    '.slide.on{display:flex;flex-direction:column;gap:1px}.slide p{font-size:12px;line-height:14px;margin:0}</style>';
  const raw = staticDeck('<p>同じ文章</p><!-- </p> -->' + target + rest, css)
    .replace(/\n/g, '\r\n');
  await loadPayload(page, 'insert-image.html', raw);
  await staticPage(page, 1, 3);
  await click(page, 'pageNext');
  await staticPage(page, 2, 3);
  await pick(page, '#target', '同じ文章');
  await status(page, 'imageInsertHint', /選択箇所を含む段落の直後/);
  await chooseInsertedImage(page, Buffer.from(png.split(',')[1], 'base64'));
  await insertedImage(page);
  await status(page, 'selKindText', /画像/);
  await staticPage(page, 2, 3);
  const image = preview(page).locator('p:has(> #target) + img');
  const tag = '<img alt="" src="' + png + '" style="width: 40px; height: auto; aspect-ratio: auto; box-sizing: content-box;">';
  const inserted = raw.replace(target, '$&' + tag);
  assert.equal(await source(page), inserted);
  assert.equal(await image.getAttribute('src'), png);
  await history(page, 1, 0);

  await field(page, 'imageSize').fill('80');
  await click(page, 'imageApply');
  await status(page, 'imageStatus', /画像を反映しました/);
  assert.deepEqual(await image.evaluate(el => [el.width, el.height]), [80, 40]);
  const resized = inserted.replace(tag, tag.slice(0, -2) + ' width: 80px; height: auto; aspect-ratio: auto;">');
  for (const [action, expected] of [['undo', inserted], ['undo', raw], ['redo', inserted], ['redo', resized]]) {
    await click(page, action);
    await staticPage(page, 2, 3);
    assert.equal(await source(page), expected);
  }
  const saved = await download(page, 'insert-image_編集済.html');
  assert.deepEqual(saved, Buffer.from(resized));
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'insert-image_編集済.html', saved)]);
  await staticPage(page, 1, 3);
  await click(page, 'pageNext');
  await staticPage(page, 2, 3);
  assert.equal(await image.getAttribute('src'), png);
  assert.deepEqual(await image.evaluate(el => [el.width, el.height]), [80, 40]);

  const before = '<!-- ' + '</p>'.repeat(85) + ' -->';
  const plain = '<p id="plain">普通の段落</p>';
  const withComment = html(before + plain + '<p>次の段落</p>');
  await paste(page, withComment);
  await pick(page, '#plain', '普通の段落');
  await chooseInsertedImage(page, Buffer.from(png.split(',')[1], 'base64'));
  await insertedImage(page);
  assert.equal(await source(page), withComment.replace(plain, '$&' + tag));
});

test(`97 画像挿入のキャンセル・無効画像${smoke ? '' : '・容量超過'}・選択変更で正本を保持`, async page => {
  const png = await imageData(page, 'image/png', 20, 10);
  const bytes = Buffer.from(png.split(',')[1], 'base64');
  const raw = html('<p id="first">挿入候補</p><p id="other">別の段落</p>');
  await paste(page, raw);
  await pick(page, '#first', '挿入候補');
  const chooser = page.waitForEvent('filechooser');
  await click(page, 'imageInsertPick');
  await (await chooser).setFiles([]);
  assert.equal(await source(page), raw);
  for (const [buffer, warning] of [
    [Buffer.from('<svg/>'), /PNG・JPEG・WebP/],
    [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), /デコードできません/],
  ]) {
    await chooseInsertedImage(page, buffer);
    await status(page, 'imageInsertStatus', warning);
    assert.equal(await source(page), raw);
    await history(page, 0, 0);
  }
  if (!smoke) {
    const nearLimit = raw + '<!--' + 'a'.repeat(HTML_LIMIT - Buffer.byteLength(raw) - 12) + '-->';
    await loadPayload(page, 'insert-limit.html', nearLimit);
    await pick(page, '#first', '挿入候補');
    await chooseInsertedImage(page, bytes);
    await status(page, 'imageInsertStatus', /30MiB/);
    assert.equal(await source(page), nearLimit);
    await history(page, 0, 0);
    await paste(page, raw);
  }
  await pick(page, '#first', '挿入候補');
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      return new Promise(resolve => { window.qaFinishInsert = resolve; }).then(() => read.call(this));
    };
  });
  await chooseInsertedImage(page, bytes);
  await status(page, 'imageInsertStatus', /確認中/);
  await pick(page, '#other', '別の段落');
  await page.evaluate(() => {
    window.qaFinishInsert();
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await source(page), raw);
  assert.equal(await preview(page).locator('img').count(), 0);
  await history(page, 0, 0);
});

const imageResizeOverlay = 'hpe-image-resize';

async function selectResizeImage(page, zoom) {
  await field(page, 'zoomLevel').selectOption(String(zoom));
  const image = preview(page).locator('#resizeImage');
  await until(async () => {
    const { x, y } = await framePoint(page, '#resizeImage', zoom);
    await page.mouse.move(x, y);
    assert.ok(await image.evaluate(el => el.matches(':hover')));
  });
  await page.mouse.down();
  await page.mouse.up();
  await status(page, 'selKindText', /画像/);
}

async function previewImageResize(page, zoom, dx, dy, dimensions) {
  const point = await beginResize(page, 'both', zoom, imageResizeOverlay);
  await page.mouse.move(point.x + dx * zoom, point.y + dy * zoom);
  await preview(page).locator(imageResizeOverlay + ' [data-ghost]').waitFor({ state: 'visible' });
  assert.equal(await preview(page).locator(imageResizeOverlay + ' [data-dimensions]').textContent(), dimensions);
}

test('98 画像の角から縦横比を保って拡大・縮小し、履歴と別名保存に反映する', async page => {
  const png = await imageData(page, 'image/png', 120, 60);
  const tag = '<img id="resizeImage" alt="見本" src="' + png + '">';
  const raw = html('<div id="scroller" style="width:420px;height:320px;overflow:auto">' +
    '<div style="height:210px"></div>' + tag + '<div style="height:400px"></div></div>');
  const image = preview(page).locator('#resizeImage');
  const scroller = preview(page).locator('#scroller');
  const size = () => image.evaluate(el => [el.width, el.height]);
  await loadPayload(page, 'resize-image.html', raw);
  await scroller.evaluate(el => { el.scrollTop = 150; });
  await selectResizeImage(page, .5);
  await previewImageResize(page, .5, 60, 30, '180 × 90 px');
  assert.equal(await source(page), raw);
  assert.deepEqual(await size(), [120, 60]);
  await history(page, 0, 0);
  await page.mouse.up();
  await status(page, 'imageStatus', /画像を反映しました/);
  const first = raw.replace(tag, tag.slice(0, -1) + ' style="width: 180px; height: auto; aspect-ratio: auto;">');
  assert.equal(await source(page), first);
  assert.deepEqual(await size(), [180, 90]);
  assert.equal(await scroller.evaluate(el => el.scrollTop), 150);
  await history(page, 1, 0);

  await field(page, 'zoomLevel').selectOption('1.5');
  await previewImageResize(page, 1.5, -40, -20, '140 × 70 px');
  await page.mouse.up();
  const second = first.replace('aspect-ratio: auto;', 'aspect-ratio: auto; width: 140px; height: auto; aspect-ratio: auto;');
  await until(async () => assert.equal(await source(page), second));
  await status(page, 'imageStatus', /画像を反映しました/);
  assert.deepEqual(await size(), [140, 70]);
  await history(page, 2, 0);
  for (const [action, expected, dimensions] of [
    ['undo', first, [180, 90]], ['undo', raw, [120, 60]],
    ['redo', first, [180, 90]], ['redo', second, [140, 70]],
  ]) {
    await click(page, action);
    await ready(page);
    assert.equal(await source(page), expected);
    assert.deepEqual(await size(), dimensions);
  }
  const saved = await download(page, 'resize-image_編集済.html');
  assert.deepEqual(saved, Buffer.from(second));
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'resize-image_編集済.html', saved)]);
  assert.deepEqual(await size(), [140, 70]);
});

test('99 画像ドラッグの中止・未反映入力の保護・枠付き画像の寸法', async page => {
  const png = await imageData(page, 'image/png', 120, 60);
  const raw = html('<img id="resizeImage" src="' + png +
    '" style="display:block;box-sizing:border-box;padding:2px;border:2px solid;max-width:200px">');
  const handle = preview(page).locator(imageResizeOverlay + ' button[data-axis="both"]');
  const ghost = preview(page).locator(imageResizeOverlay + ' [data-ghost]');
  await paste(page, raw);
  await selectResizeImage(page, 1);
  await field(page, 'imageSize').fill('240');
  await handle.waitFor({ state: 'hidden' });
  await click(page, 'imageClear');
  await beginResize(page, 'both', 1, imageResizeOverlay);
  await page.mouse.up();
  await history(page, 0, 0);
  await previewImageResize(page, 1, 40, 20, '168 × 88 px');
  await page.keyboard.press('Escape');
  await ghost.waitFor({ state: 'hidden' });
  await page.mouse.up();
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  await previewImageResize(page, 1, 40, 20, '168 × 88 px');
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await ghost.waitFor({ state: 'hidden' });
  assert.equal(await source(page), raw);
  await history(page, 0, 0);

  await previewImageResize(page, 1, 40, 20, '168 × 88 px');
  await page.mouse.up();
  await status(page, 'imageStatus', /画像を反映しました/);
  const rect = await preview(page).locator('#resizeImage').boundingBox();
  assert.deepEqual([rect.width, rect.height], [168, 88]);
  await history(page, 1, 0);

  const before = await source(page);
  const image = preview(page).locator('#resizeImage');
  const beforeStyle = await image.getAttribute('style');
  await previewImageResize(page, 1, 80, 40, '248 × 128 px');
  await page.mouse.up();
  await status(page, 'imageStatus', /指定寸法にできないため.*中止/);
  assert.equal(await source(page), before);
  assert.equal(await image.getAttribute('style'), beforeStyle);
  const unchanged = await image.boundingBox();
  assert.deepEqual([unchanged.width, unchanged.height], [168, 88]);
  await history(page, 1, 0);
  await previewImageResize(page, 1, -40, -20, '128 × 68 px');
  await page.mouse.up();
  await status(page, 'imageStatus', /画像を反映しました/);
  const resized = await image.boundingBox();
  assert.deepEqual([resized.width, resized.height], [128, 68]);
  await history(page, 2, 0);
});

test('100 角丸画像とCSSトランジションのドラッグ調整・制約時の復元', async page => {
  const png = await imageData(page, 'image/png', 120, 60);
  const raw = html('<style>#resizeImage{border-radius:50%;transition:width 2s,opacity 10s;max-width:200px}</style>' +
    '<img id="resizeImage" src="' + png + '" style="display:block;width:120px">');
  const image = preview(page).locator('#resizeImage');
  const dimensions = () => image.evaluate(el => {
    const r = el.getBoundingClientRect();
    return [r.width, r.height];
  });
  await paste(page, raw);
  await selectResizeImage(page, 1);
  const handle = preview(page).locator(imageResizeOverlay + ' button[data-axis="both"]');
  await handle.waitFor({ state: 'visible' });
  const anchors = await image.evaluate(el => {
    const r = el.getBoundingClientRect();
    const b = document.querySelector('hpe-image-resize').shadowRoot.querySelector('button[data-axis="both"]').getBoundingClientRect();
    const x = b.left + b.width / 2, y = b.top + b.height / 2;
    const hit = (px,py) => document.elementsFromPoint(px,py).find(node => node.localName !== 'hpe-image-resize');
    return {corner:hit(r.right-1,r.bottom-1)===el,handle:hit(x,y)===el};
  });
  assert.deepEqual(anchors, {corner:false,handle:true});
  await previewImageResize(page, 1, 60, 30, '180 × 90 px');
  await page.mouse.up();
  await status(page, 'imageStatus', /画像を反映しました/);
  assert.deepEqual(await dimensions(), [180, 90]);
  const first = raw.replace('width:120px"', 'width:120px; width: 180px; height: auto; aspect-ratio: auto;"');
  assert.equal(await source(page), first);
  await history(page, 1, 0);

  await previewImageResize(page, 1, 80, 40, '260 × 130 px');
  await page.mouse.up();
  await status(page, 'imageStatus', /指定寸法にできないため.*中止/);
  assert.equal(await source(page), first);
  assert.deepEqual(await dimensions(), [180, 90]);
  assert.equal(await image.evaluate(el => getComputedStyle(el).transitionProperty), 'width, opacity');
  await history(page, 1, 0);

  await previewImageResize(page, 1, -40, -20, '140 × 70 px');
  await page.mouse.up();
  await status(page, 'imageStatus', /画像を反映しました/);
  assert.deepEqual(await dimensions(), [140, 70]);
  await history(page, 2, 0);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), first);
  assert.deepEqual(await dimensions(), [180, 90]);
});

test('101 重複する通常文章・部分文章の一括照合と正本保持', async (page) => {
  const text = '同じ & ';
  const rows = Array.from({length:60},(_,i)=>
    '<section><p id="plain-'+i+'">同じ &amp; </p><p id="mixed-'+i+'">同じ &amp; <strong>強調</strong>同じ &amp; </p></section>').join('\n');
  const raw = '\uFEFF'+html('<!-- <p>同じ &amp; </p> -->'+rows+
    '<script>const sample = "<p>同じ &amp; </p>";</script>').replaceAll('\n','\r\n');
  await loadPayload(page,'repeated.html',raw);
  // Count native document parses, not elapsed time, to catch a return to per-candidate parsing.
  const result = await page.evaluate(({raw,text})=>{
    const doc=parse(raw),elements=all(doc);
    const plain=elements.findIndex(el=>el.id==='plain-47'),mixed=elements.findIndex(el=>el.id==='mixed-47');
    const native=parser.parseFromString;let count=0;
    parser.parseFromString=function(...args){count++;return native.apply(this,args)};
    try{
      const a=patchSource(raw,plain,text,'更新 &');
      const plainParses=count;count=0;
      const b=patchFragment(raw,mixed,2,text,'後ろだけ ');
      return {a,b,plainParses,fragmentParses:count};
    }finally{delete parser.parseFromString}
  },{raw,text});
  const first=raw.replace('<p id="plain-47">同じ &amp; </p>','<p id="plain-47">更新 &amp;</p>');
  const fragment=raw.replace('<p id="mixed-47">同じ &amp; <strong>強調</strong>同じ &amp; </p>',
    '<p id="mixed-47">同じ &amp; <strong>強調</strong>後ろだけ </p>');
  assert.equal(result.a,first);assert.equal(result.b,fragment);
  assert.ok(result.plainParses<=4);assert.ok(result.fragmentParses<=4);
  await pick(page,'#plain-47',text);
  await manualText(page,'更新 &');
  assert.equal(await source(page),first);
  await pickFragment(page,'#mixed-47',2,text);
  await manualText(page,'後ろだけ ');
  const expected=first.replace('<p id="mixed-47">同じ &amp; <strong>強調</strong>同じ &amp; </p>',
    '<p id="mixed-47">同じ &amp; <strong>強調</strong>後ろだけ </p>');
  assert.equal(await source(page),expected);
  await history(page,2,0);
  await click(page,'undo');await ready(page);assert.equal(await source(page),first);
  await click(page,'redo');await ready(page);assert.equal(await source(page),expected);
  assert.deepEqual(await download(page,'repeated_編集済.html'),Buffer.from(expected));
  // Refuse an unprovable raw span instead of changing the document.
  assert.equal(await page.evaluate(()=>{
    const s='<!doctype html><p>終了タグなし',i=all(parse(s)).findIndex(el=>el.localName==='p');
    try{patchSource(s,i,'終了タグなし','更新');return false}catch{return true}
  }),true);
});

test('102 コメント・スクリプト中の開始タグ候補と大容量時の探索予算', async page=>{
  const result=await page.evaluate(()=>{
    const tag='<div class="same">';
    const fake='<!-- '+tag.repeat(30)+' -->';
    const script='<script>const example = \''+tag.repeat(30)+'\';</script>';
    const literal='<span title=\''+tag+'\' data-example="<div class=\'same\'>"></span>';
    const raw='<!doctype html><html><head></head><body>'+fake+script+literal+tag+'<p>先頭</p></div>'+tag+'<p>対象</p></div></body></html>';
    const doc=parse(raw),elements=all(doc);
    const target=elements.find(el=>el.localName==='div'&&el.textContent==='対象');
    const native=parser.parseFromString;let count=0;
    parser.parseFromString=function(...args){count++;return native.apply(this,args)};
    try{
      const r=locateStartTag(raw,doc,elements.indexOf(target),target);
      return {start:r.start,end:r.end,expected:raw.lastIndexOf(tag),tagLength:tag.length,count,
        limits:[probeLimit('x'.repeat(3*1024*1024)),probeLimit('x'.repeat(20*1024*1024))]};
    }finally{delete parser.parseFromString}
  });
  assert.equal(result.start,result.expected);
  assert.equal(result.end,result.expected+result.tagLength);
  assert.equal(result.count,2);
  assert.deepEqual(result.limits,[8,4]);
});

test('103 画像の自動縮小・ページ寸法と後続要素の保持・余白不足の取消', async page => {
  const css = '<style>.slide{display:none;width:640px;height:360px;box-sizing:border-box;padding:24px;overflow:hidden}' +
    '.slide.on{display:block}.slot{width:248px;box-sizing:border-box;padding:10px}' +
    '.slot p{margin:0 0 12px;font:20px/24px sans-serif}.slot img{display:block;margin:3px 0}</style>';
  const raw = staticDeck('<div class="slot"><p id="target">画像の前</p><p id="tail">後続の段落</p></div>', css);
  await loadPayload(page, 'image-fit.html', raw);
  await staticPage(page, 1, 3);
  await click(page, 'pageNext');
  await staticPage(page, 2, 3);
  const p = preview(page);
  const slide = p.locator('.slide').nth(1);
  const image = p.locator('#target + img');
  const bounds = await slide.evaluate(el => [el.offsetWidth, el.offsetHeight]);
  const wide = await imageData(page, 'image/png', 1000, 250);
  const tall = await imageData(page, 'image/png', 120, 1000);
  const bytes = data => Buffer.from(data.split(',')[1], 'base64');
  const assertFit = async (naturalWidth, naturalHeight) => {
    assert.deepEqual(await slide.evaluate(el => [el.offsetWidth, el.offsetHeight]), bounds);
    const fit = await image.evaluate(el => {
      const rect = el.getBoundingClientRect(), tail = el.nextElementSibling.getBoundingClientRect();
      const slot = el.parentElement.getBoundingClientRect(), slide = el.closest('.slide').getBoundingClientRect();
      return { width: rect.width, height: rect.height, style: el.style.width,
        withinWidth: rect.left >= slot.left + 10 && rect.right <= slot.right - 10,
        withinHeight: rect.bottom <= tail.top && tail.bottom <= slide.bottom - 24 };
    });
    assert.ok(fit.width > 0 && fit.width < naturalWidth, JSON.stringify(fit));
    assert.ok(Math.abs(fit.height - fit.width * naturalHeight / naturalWidth) <= 1 / 32, JSON.stringify(fit));
    assert.equal(fit.withinWidth && fit.withinHeight, true, JSON.stringify(fit));
    return fit.style;
  };
  await pick(page, '#target', '画像の前');
  await chooseInsertedImage(page, bytes(wide));
  await insertedImage(page);
  assert.equal(await assertFit(1000, 250), '228px');
  await history(page, 1, 0);
  await click(page, 'undo');
  await staticPage(page, 2, 3);
  await pick(page, '#target', '画像の前');
  await chooseInsertedImage(page, bytes(tall));
  await insertedImage(page);
  const tallWidth = await assertFit(120, 1000);
  const fitted = await source(page);
  assert.ok(fitted.includes('style="width: ' + tallWidth));
  await history(page, 1, 0);

  await click(page, 'undo');
  await staticPage(page, 2, 3);
  await field(page, 'zoomLevel').selectOption('0.5');
  await p.locator('#target').evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  await until(async () => {
    const { x, y } = await framePoint(page, '#target', 0.5);
    await page.mouse.click(x, y);
    assert.equal(await page.evaluate(() => selected?.old ?? null), '画像の前');
  });
  await chooseInsertedImage(page, bytes(tall));
  await insertedImage(page);
  assert.equal(await assertFit(120, 1000), tallWidth);
  assert.equal(await source(page), fitted);
  await click(page, 'undo');
  await staticPage(page, 2, 3);

  const full = html('<section class="slide" style="height:80px;overflow:hidden">' +
    '<p id="full" style="height:40px;margin:0">画像の前</p><p style="height:40px;margin:0">後続の段落</p></section>');
  await paste(page, full);
  await field(page, 'zoomLevel').selectOption('1');
  await pick(page, '#full', '画像の前');
  await manualText(page, '変更後の文章');
  await history(page, 1, 0);
  await click(page, 'undo');
  await ready(page);
  await history(page, 0, 1);
  await pick(page, '#full', '画像の前');
  await chooseInsertedImage(page, bytes(tall));
  await status(page, 'imageInsertStatus', /余白がありません/);
  await ready(page);
  assert.equal(await p.locator('img').count(), 0);
  assert.equal(await source(page), full);
  await history(page, 0, 1);

  const transformed = full.replace('height:80px', 'height:240px;transform:scale(0.9)');
  await paste(page, transformed);
  await pick(page, '#full', '画像の前');
  await chooseInsertedImage(page, bytes(wide));
  await status(page, 'imageInsertStatus', /寸法や画像の収まりを確認できない/);
  await ready(page);
  assert.equal(await p.locator('img').count(), 0);
  assert.equal(await source(page), transformed);
  await history(page, 0, 0);

  const faded = full.replace('height:80px', 'height:240px')
    .replace('<section', '<style>.slide:has(img)>div{opacity:0}</style><section')
    .replace('<p style="height:40px;margin:0">後続の段落</p>', '<div><p style="height:40px;margin:0">後続の段落</p></div>');
  await paste(page, faded);
  await pick(page, '#full', '画像の前');
  await chooseInsertedImage(page, bytes(wide));
  await status(page, 'imageInsertStatus', /余白がありません/);
  await ready(page);
  assert.equal(await p.locator('img').count(), 0);
  assert.equal(await source(page), faded);
  await history(page, 0, 0);
  assert.equal(await p.locator('.slide > div').evaluate(el => getComputedStyle(el).opacity), '1');

  const footer = html('<style>.slide{position:relative;width:360px;height:240px;overflow:hidden;font:20px/36px Arial,sans-serif}' +
    '.slide p{margin:0 0 4px}.slide img{display:block}.slide footer{position:absolute;top:142px;left:0}</style>' +
    '<section class="slide"><p id="anchor">Anchor</p><p id="follow">Following text</p><footer>Fixed footer</footer></section>');
  await paste(page, footer);
  await pick(page, '#anchor', 'Anchor');
  await chooseInsertedImage(page, bytes(tall));
  await insertedImage(page);
  const textBoxes = await p.locator('.slide').evaluate(el => ['#follow', 'footer'].map(selector => {
    const range = document.createRange();
    range.selectNodeContents(el.querySelector(selector));
    const { top, bottom } = range.getBoundingClientRect();
    return { top, bottom };
  }));
  assert.ok(textBoxes[0].bottom <= textBoxes[1].top + 1 / 32, JSON.stringify(textBoxes));
});

test('104 スライド一覧の描画・移動・開閉と未反映入力の保護', async page => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const pages = Array.from({ length: 14 }, (_, i) =>
    '<section class="slide"><h2>見出し '+(i+1)+'</h2><p id="body'+i+'">本文 '+(i+1)+'</p></section>');
  const raw = html(pageCss + '<style>.slide:has(+ section:not(:empty)) h2{color:rgb(1,2,3)}</style>' +
    pages.join('') + '<script>document.body.dataset.executed="yes"</script>');
  await paste(page, raw);
  await staticPage(page, 1, 14);
  const cards = page.locator('#slideList button');
  await until(async () => {
    assert.equal(await cards.count(), 14);
    const first = cards.first();
    assert.equal(await first.getAttribute('aria-current'), 'page');
    assert.match(await first.getAttribute('aria-label'), /見出し 1$/);
    assert.deepEqual(await first.evaluate(button => {
      const mini = button.querySelector('iframe'), doc = mini?.contentDocument;
      return [mini?.getAttribute('sandbox'), doc?.querySelector('.slide.on h2')?.textContent,
        doc?.querySelectorAll('script').length, doc?.body.dataset.executed, mini?.style.visibility,
        doc && mini.contentWindow.getComputedStyle(doc.querySelector('.slide.on h2')).color];
    }), ['allow-same-origin', '見出し 1', 0, undefined, '', 'rgb(1, 2, 3)']);
  });
  assert.equal(await cards.last().locator('iframe').count(), 0);
  await cards.nth(1).press('Enter');
  await staticPage(page, 2, 14);
  assert.equal(await cards.nth(1).getAttribute('aria-current'), 'page');
  await pick(page, '#body1', '本文 2');
  await field(page, 'fontSize').fill('24');
  await Promise.all([answer(page, false, /未反映|反映していない/), clickStableNavigation(page,cards.nth(2),'slide 3')]);
  await staticPage(page, 2, 14);
  assert.equal(await field(page, 'fontSize').inputValue(), '24');
  await Promise.all([answer(page, true, /未反映|反映していない/), clickStableNavigation(page,cards.nth(2),'slide 3')]);
  await staticPage(page, 3, 14);
  await click(page, 'slidesClose');
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  assert.equal(await field(page, 'slidesToggle').getAttribute('aria-expanded'), 'false');
  assert.equal(await field(page, 'slidesTab').isVisible(),true);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'slidesTab');
  assert.equal(await cards.locator('iframe').count(), 0);
  await click(page, 'slidesTab');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'slidesClose');
  assert.equal(await cards.nth(2).getAttribute('aria-current'), 'page');
  await click(page, 'pageNext');
  await staticPage(page, 4, 14);
  assert.equal(await cards.nth(3).getAttribute('aria-current'), 'page');
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  await trusted(page);
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  assert.equal(await field(page, 'slidesToggle').isDisabled(), true);
  await click(page, 'safe');
  await staticPage(page, 1, 14);
  assert.equal(await field(page, 'slideRail').isVisible(), true);
  await paste(page, html('<p>単一ページの資料</p>'));
  assert.equal(await field(page, 'slidesToggle').isDisabled(), true);
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  // A centered fixed-size slide can start outside the miniature viewport.
  const wide = html('<style>.slide{display:none;position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:1920px;height:1080px}.slide.on{display:block}</style>' +
    '<section class="slide"><h2>大きい資料</h2></section><section class="slide"><h2>次のページ</h2></section>');
  await paste(page, wide);
  await staticPage(page, 1, 2);
  await until(async () => {
    const bounds = await cards.first().evaluate(button => {
      const mini=button.querySelector('iframe'), slide=mini?.contentDocument?.querySelector('.slide.on');
      if(!slide||mini.style.visibility!=='')return null;
      const r=slide.getBoundingClientRect();
      return [r.left,r.top,r.right,r.bottom,mini.clientWidth,mini.clientHeight];
    });
    assert.deepEqual(bounds,[0,0,1920,1080,1920,1080]);
  });
});

test('105 挿入ガイド・段落の追加・上部からの画像挿入・履歴と保存', async page => {
  await page.setViewportSize({ width: 1672, height: 941 });
  const css = '<style>body{background:#e1e7f0}.slide{display:none;width:1100px;height:620px;box-sizing:border-box;' +
    'padding:42px;margin:44px auto;border-left:20px solid #03565e;background:white}.slide.on{display:block}' +
    '.slide h2{color:#03565e;font:700 48px system-ui;margin:0 0 44px}.slide p{margin:36px 0;font:30px/42px system-ui}</style>';
  const anchor = '<p id="insertAfter">選んだ段落</p>';
  const raw = staticDeck('<h2>研修の進め方</h2>'+anchor+'<p>次の段落</p>', css);
  await loadPayload(page, 'insert-tools.html', raw);
  await staticPage(page, 1, 3);
  assert.equal(await field(page, 'addParagraph').isDisabled(), true);
  await clickStableNavigation(page,page.locator('#slideList button').nth(1),'slide 2');
  await staticPage(page, 2, 3);
  await field(page, 'zoomLevel').selectOption('0.75');
  await clickPreviewPoint(page, '#insertAfter', 0.75);
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), '選んだ段落'));
  await field(page, 'insertHere').waitFor({ state: 'visible' });
  await screenshot(page, '105-editor-toolbar');
  await click(page, 'insertHere');
  assert.equal(await field(page, 'paragraphImage').isVisible(), true);
  await page.keyboard.press('Escape');
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  await click(page, 'addParagraph');
  assert.equal(await field(page, 'paragraphImage').isVisible(), false);
  await field(page, 'paragraphValue').fill('追加した <文章> & 説明');
  await click(page, 'paragraphAdd');
  await status(page, 'status', /段落を追加しました/);
  assert.equal(await page.evaluate(() => selected?.old ?? null), '追加した <文章> & 説明');
  const inserted = raw.replace(anchor, '$&<p>追加した &lt;文章&gt; &amp; 説明</p>');
  await staticPage(page, 2, 3);
  assert.equal(await source(page), inserted);
  await history(page, 1, 0);
  const bytes = Buffer.from((await imageData(page, 'image/png', 20, 10)).split(',')[1], 'base64');
  const chooser = page.waitForEvent('filechooser');
  await click(page, 'imageInsertPick');
  await (await chooser).setFiles({ name: 'toolbar.png', mimeType: 'image/png', buffer: bytes });
  await insertedImage(page);
  assert.equal(await preview(page).locator('#insertAfter + p + img').count(), 1);
  const withImage = await source(page);
  await history(page, 2, 0);
  await click(page, 'undo'); await staticPage(page, 2, 3); assert.equal(await source(page), inserted);
  await click(page, 'undo'); await staticPage(page, 2, 3); assert.equal(await source(page), raw);
  await click(page, 'redo'); await staticPage(page, 2, 3); assert.equal(await source(page), inserted);
  await click(page, 'redo'); await staticPage(page, 2, 3); assert.equal(await source(page), withImage);
  assert.deepEqual(await download(page, 'insert-tools_編集済.html'), Buffer.from(withImage));
});

test('106 余白に収まらない段落の追加を取り消す', async page => {
  const css = '<style>.slide{display:none;width:480px;height:160px;box-sizing:border-box;padding:10px;overflow:hidden}' +
    '.slide.on{display:block}.slide p{height:48px;margin:10px 0;font:20px/30px system-ui}</style>';
  const raw = staticDeck('<p id="anchor">選んだ段落</p><p>残す段落</p>', css);
  await paste(page, raw);
  await staticPage(page, 1, 3);
  await click(page, 'pageNext');
  await staticPage(page, 2, 3);
  await pick(page, '#anchor', '選んだ段落');
  await click(page, 'addParagraph');
  await field(page, 'paragraphValue').fill('追加できない段落');
  await click(page, 'paragraphAdd');
  await status(page, 'status', /段落を挿入できる余白がありません/);
  await staticPage(page, 2, 3);
  assert.equal(await source(page), raw);
  assert.equal(await preview(page).locator('#anchor + p').textContent(), '残す段落');
  await history(page, 0, 0);
});

test('107 通常倍率では収まらない段落の追加を縮小表示中にも拒否する', async page => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const css = '<style>.slide{display:none;width:600px;height:160px;box-sizing:border-box;padding:10px;overflow:hidden}' +
    '.slide.on{display:block}.slide p{height:30px;margin:0;font:20px/24px system-ui}' +
    '@media(max-width:1000px){.slide p{height:60px}}</style>';
  const raw = staticDeck('<p id="anchor">選んだ段落</p><p>残す段落</p>', css);
  await paste(page, raw);
  await staticPage(page, 1, 3);
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  await field(page, 'zoomLevel').selectOption('0.5');
  await until(async () => {
    assert.ok(await field(page, 'stage').evaluate(el => el.clientWidth) < 1000);
    assert.ok(await field(page, 'preview').evaluate(el => el.clientWidth) > 1000);
    assert.equal(await preview(page).locator('#anchor').evaluate(el => getComputedStyle(el).height), '30px');
  });
  await clickPreviewPoint(page, '#anchor', 0.5);
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), '選んだ段落'));
  await click(page, 'addParagraph');
  await field(page, 'paragraphValue').fill('通常倍率では収まらない段落');
  await click(page, 'paragraphAdd');
  await status(page, 'status', /段落を挿入できる余白がありません/);
  await staticPage(page, 2, 3);
  assert.equal(await source(page), raw);
  assert.equal(await preview(page).locator('#anchor + p').textContent(), '残す段落');
  assert.equal(await field(page, 'zoomLevel').inputValue(), '0.5');
  await history(page, 0, 0);
});

test('108 スライド一覧の開閉後に挿入ガイドの幅を再計算する', async page => {
  await page.setViewportSize({ width: 1672, height: 941 });
  const css = '<style>.slide{display:none;width:1200px;height:500px;box-sizing:border-box;padding:8px}' +
    '.slide.on{display:block}.slide p{margin:0 0 40px;font:24px/32px system-ui}</style>';
  const raw = staticDeck('<p id="anchor">選んだ段落</p><p>次の段落</p>', css);
  await paste(page, raw);
  await staticPage(page, 1, 3);
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  await field(page, 'zoomLevel').selectOption('1');
  await clickPreviewPoint(page, '#anchor');
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), '選んだ段落'));
  // Opening/closing the rail can clamp the iframe's horizontal scroll.
  // Measure against the actual paragraph rectangle, not a previous guide
  // width that may have been measured at a different scroll position.
  const measureGuide = async () => {
    const host = await page.evaluate(() => {
      const stage = document.getElementById('stage');
      const marker = document.getElementById('insertMarker');
      return { stageWidth: stage.clientWidth, stageHeight: stage.clientHeight,
        left: parseFloat(marker.style.left), width: marker.getBoundingClientRect().width,
        top: parseFloat(marker.style.top), hidden: marker.hidden,
        open: !document.getElementById('slideRail').hidden };
    });
    const child = await preview(page).locator('#anchor').evaluate(el => {
      const {left, right, bottom} = el.getBoundingClientRect();
      const next = el.nextElementSibling.getBoundingClientRect();
      return {left, right, bottom, nextTop: next.top, viewportWidth: innerWidth,
        viewportHeight: innerHeight, scrollX: window.scrollX};
    });
    const start = Math.max(4, child.left), end = Math.min(host.stageWidth - 4, child.right);
    const top = child.bottom + Math.min(16, (child.nextTop - child.bottom) / 2);
    const detail = JSON.stringify({host, child, expected: {start, width: end - start, top}});
    assert.equal(host.hidden, false, detail);
    assert.ok(Math.abs(child.viewportWidth - host.stageWidth) <= 1, detail);
    assert.ok(Math.abs(child.viewportHeight - host.stageHeight) <= 1, detail);
    assert.ok(Math.abs(host.left - start) <= 1, detail);
    assert.ok(Math.abs(host.width - (end - start)) <= 1, detail);
    assert.ok(Math.abs(host.top - top) <= 1, detail);
    return host;
  };
  const before = await until(async () => {
    const m = await measureGuide();
    assert.equal(m.open, true);
    return m;
  });
  await click(page, 'slidesClose');
  await until(async () => {
    const m = await measureGuide();
    assert.equal(m.open, false);
    assert.ok(m.stageWidth > before.stageWidth + 100);
    assert.ok(m.width > before.width + 100, 'Insertion guide did not expand');
  });
  await click(page, 'slidesToggle');
  await until(async () => {
    const m = await measureGuide();
    assert.equal(m.open, true);
    assert.equal(m.stageWidth, before.stageWidth);
    assert.ok(m.width < m.stageWidth && m.width > 106);
  });
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

async function choosePlacementImage(page, width, height) {
  const data = await imageData(page, 'image/png', width, height);
  const chooser = page.waitForEvent('filechooser');
  await click(page, 'imagePlacementPick');
  await (await chooser).setFiles({ name: 'placement.png', mimeType: 'image/png', buffer: Buffer.from(data.split(',')[1], 'base64') });
  await status(page, 'status', /範囲をスライド上でドラッグ/);
  await preview(page).locator('hpe-image-placement').waitFor({ state: 'attached' });
}

async function dragPlacement(page, slide, zoom, start, end) {
  const { x, y } = await field(page, 'preview').boundingBox();
  const origin = await slide.evaluate(el => {
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
    return [rect.left + parseFloat(style.borderLeftWidth), rect.top + parseFloat(style.borderTopWidth)];
  });
  const move = ([left, top]) => page.mouse.move(x + (origin[0] + left) * zoom, y + (origin[1] + top) * zoom, { steps: 4 });
  await move(start);
  await page.mouse.down();
  await move(end);
  const ghost = await preview(page).locator('hpe-image-placement').evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [x, y, width, height];
  });
  const expected = [Math.min(start[0], end[0]) + origin[0], Math.min(start[1], end[1]) + origin[1],
    Math.abs(start[0] - end[0]), Math.abs(start[1] - end[1])];
  assert.ok(ghost.every((n, i) => Math.abs(n - expected[i]) <= 1 / zoom), JSON.stringify({ ghost, expected }));
}

test('109 後続スライドで画像を範囲指定・倍率・縦横比・履歴・別名保存', async page => {
  const css = '<style>.slide{display:none;width:640px;height:400px;box-sizing:border-box;padding:20px;border:4px solid #333;overflow:hidden}' +
    '.slide.on{display:flex;gap:12px}.slide p{margin:0}</style>';
  const raw = staticDeck('<p id="anchor">既存の段落</p><!-- </section> --><p>次の段落</p>', css);
  await loadPayload(page, 'placement-deck.html', raw);
  await staticPage(page, 1, 3);
  await click(page, 'pageNext');
  await staticPage(page, 2, 3);
  const p = preview(page), slide = p.locator('.slide').nth(1), image = slide.locator('img');
  const layout = () => slide.evaluate(el => [el, ...el.querySelectorAll('p')].map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return [x, y, width, height];
  }));
  const imageBounds = () => image.evaluate(el => {
    const r = el.getBoundingClientRect(), root = el.parentElement, box = root.getBoundingClientRect(), css = getComputedStyle(root);
    return [r.x - box.x - parseFloat(css.borderLeftWidth), r.y - box.y - parseFloat(css.borderTopWidth), r.width, r.height];
  });
  const assertPlacement = async (expected, zoom) => {
    const actual = await imageBounds();
    // Pointer delivery can round a fractional screen coordinate to a pixel.
    assert.ok(actual.every((n, i) => Math.abs(n - expected[i]) <= 1 / zoom), JSON.stringify({ actual, expected, zoom }));
    assert.ok(Math.abs(actual[2] - actual[3] * expected[2] / expected[3]) <= 1 / 16, JSON.stringify(actual));
    return actual;
  };
  const baseline = await layout();
  assert.equal(await field(page, 'imageInsertPick').isDisabled(), true);
  await choosePlacementImage(page, 40, 20);
  await dragPlacement(page, slide, 1, [360, 280], [200, 80]);
  await page.mouse.up();
  await insertedImage(page);
  const firstBounds = await assertPlacement([200, 140, 160, 80], 1);
  assert.deepEqual(await layout(), baseline);
  assert.equal(await p.locator('.slide img').count(), 1);
  assert.equal(await field(page, 'imagePanel').isVisible(), true);
  const inserted = await source(page);
  assert.doesNotMatch(inserted, /data-hpe-|hpe-image-placement/);
  await history(page, 1, 0);
  await click(page, 'undo');
  await staticPage(page, 2, 3);
  assert.equal(await source(page), raw);
  await history(page, 0, 1);
  await click(page, 'redo');
  await staticPage(page, 2, 3);
  assert.equal(await source(page), inserted);
  assert.deepEqual(await imageBounds(), firstBounds);

  await click(page, 'undo');
  await staticPage(page, 2, 3);
  await choosePlacementImage(page, 20, 80);
  await field(page, 'zoomLevel').selectOption('0.5');
  await until(async () => assert.ok(await field(page, 'preview').evaluate(el => el.clientWidth) > 1200));
  await dragPlacement(page, slide, 0.5, [160, 100], [440, 260]);
  await page.mouse.up();
  await insertedImage(page);
  const secondBounds = await assertPlacement([280, 100, 40, 160], 0.5);
  assert.deepEqual(await layout(), baseline);
  assert.equal(await field(page, 'zoomLevel').inputValue(), '0.5');
  await history(page, 1, 0);
  const saved = await download(page, 'placement-deck_編集済.html');
  assert.equal(saved.toString(), await source(page));
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'placement-reopened.html', saved)]);
  await staticPage(page, 1, 3);
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  assert.deepEqual(await imageBounds(), secondBounds);
  assert.deepEqual(await layout(), baseline);
});

test('110 画像の範囲指定の取消・配置できない場合のHTMLと履歴の保持', async page => {
  const css = '<style>.slide{display:none;width:640px;height:400px}.slide.on{display:block}' +
    '.slide>p{transition:margin-left 1s}.slide>p:last-child{margin-left:24px}</style>';
  const raw = staticDeck('<p id="anchor">画像を置くスライド</p>', css);
  await paste(page, raw);
  await staticPage(page, 1, 3);
  let chooser = page.waitForEvent('filechooser');
  await click(page, 'imagePlacementPick');
  await (await chooser).setFiles([]);
  await field(page, 'imagePlacementFile').dispatchEvent('cancel');
  assert.equal(await field(page, 'imagePlacementPick').getAttribute('aria-pressed'), 'false');
  chooser = page.waitForEvent('filechooser');
  await click(page, 'imagePlacementPick');
  await (await chooser).setFiles({ name: 'invalid.png', mimeType: 'image/png', buffer: Buffer.from('invalid') });
  await status(page, 'status', /PNG・JPEG・WebP/);

  await click(page, 'pageNext');
  await staticPage(page, 2, 3);
  const slide = preview(page).locator('.slide').nth(1);
  await choosePlacementImage(page, 40, 20);
  await dragPlacement(page, slide, 1, [120, 100], [320, 260]);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await status(page, 'status', /範囲指定を取り消しました/);
  assert.equal(await preview(page).locator('hpe-image-placement').count(), 0);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);

  const originalViewport = page.viewportSize();
  const railWasOpen = await field(page,'slideRail').isVisible();
  if (!railWasOpen) await click(page,'slidesToggle');
  await choosePlacementImage(page, 40, 20);
  await page.setViewportSize({width:390,height:844});
  await until(async () => {
    assert.equal(await field(page,'slideRail').isVisible(),true);
    assert.equal(await reachable(page,'placementCancel'),true);
    assert.equal(await reachable(page,'placementGuideText'),true);
  });
  await click(page, 'pageNext');
  await staticPage(page, 3, 3);
  assert.equal(await preview(page).locator('hpe-image-placement').count(), 0);
  assert.equal(await field(page, 'imagePlacementPick').getAttribute('aria-pressed'), 'false');
  assert.equal(await field(page,'placementGuide').isVisible(),false);
  await page.setViewportSize(originalViewport);
  if (!railWasOpen) await click(page,'slidesToggle');
  await click(page, 'pagePrev');
  await staticPage(page, 2, 3);

  await choosePlacementImage(page, 40, 20);
  await dragPlacement(page, slide, 1, [120, 100], [320, 260]);
  await page.mouse.up();
  await status(page, 'status', /既存要素の配置を保ったまま画像を挿入できません/);
  await staticPage(page, 2, 3);
  assert.equal(await slide.locator('img').count(), 0);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

test('111 画像の範囲指定と他の編集操作の競合を取り消す', async page => {
  const css = '<style>.slide{display:none;width:640px;height:400px}.slide.on{display:block}</style>';
  const raw = staticDeck('<p id="anchor">既存の段落</p>', css);
  await paste(page, raw);
  await staticPage(page, 1, 3);
  // This case exercises competing edit operations, not the page button's
  // pointer routing (covered by the other page-navigation cases).
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  const slide = preview(page).locator('.slide').nth(1);
  await choosePlacementImage(page, 40, 20);
  await click(page, 'diff');
  await field(page, 'diffDialog').waitFor({state:'visible'});
  await until(async () => assert.equal(await preview(page).locator('hpe-image-placement').count(), 0));
  assert.equal(await field(page, 'imagePlacementPick').getAttribute('aria-pressed'), 'false');
  await click(page, 'diffClose');
  await slide.locator('#anchor').click();
  await until(async () => assert.equal(await field(page, 'addParagraph').isEnabled(), true));
  await choosePlacementImage(page, 40, 20);
  await click(page, 'addParagraph');
  await field(page, 'paragraphDialog').waitFor({state:'visible'});
  await until(async () => assert.equal(await preview(page).locator('hpe-image-placement').count(), 0));
  assert.equal(await field(page, 'imagePlacementPick').getAttribute('aria-pressed'), 'false');
  await click(page, 'paragraphCancel');
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  await choosePlacementImage(page, 40, 20);
  await dragPlacement(page, slide, 1, [120, 100], [320, 260]);
  await page.mouse.up();
  await insertedImage(page);
  await history(page, 1, 0);
});

test('112 画像の外寸が合ってもCSSで画像内容が縮小される場合は中止', async page => {
  const css = '<style>.slide{display:none;width:640px;height:400px}.slide.on{display:block}' +
    '.slide img{box-sizing:border-box!important;padding:10px!important}</style>';
  const raw = staticDeck('<p>既存の段落</p>', css);
  await paste(page, raw);
  await staticPage(page, 1, 3);
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  const slide = preview(page).locator('.slide').nth(1);
  await choosePlacementImage(page, 40, 40);
  await dragPlacement(page, slide, 1, [120, 100], [280, 260]);
  await page.mouse.up();
  await status(page, 'status', /既存要素の配置を保ったまま画像を挿入できません/);
  await staticPage(page, 2, 3);
  assert.equal(await slide.locator('img').count(), 0);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

test('113 bodyとhtmlの終了タグの後に改行があっても画像を配置できる', async page => {
  const raw = '<!doctype html>\n<html><head><meta charset="utf-8">' +
    '<style>body{margin:0;width:640px;height:400px}</style></head>\n' +
    '<body><p>既存の段落</p>末尾のテキスト\n</body>\n</html>\n';
  await paste(page, raw);
  await ready(page);
  const body = preview(page).locator('body');
  const originalText = await body.textContent();
  await choosePlacementImage(page, 40, 20);
  await dragPlacement(page, body, 1, [120, 100], [320, 260]);
  await page.mouse.up();
  await insertedImage(page);
  const edited = await source(page);
  assert.match(edited, /末尾のテキスト\n<img[^>]*><\/body>\n<\/html>\n$/);
  assert.equal(edited.replace(/<body style="[^"]*">/, '<body>').replace(/<img[^>]*>/, ''), raw);
  assert.equal(await body.textContent(), originalText);
  await history(page, 1, 0);
  await click(page, 'undo');
  await until(async () => assert.equal(await source(page), raw));
  await history(page, 0, 1);
});

test('114 CSSフィルターで画像が完全に透明なら範囲指定を取り消す', async page => {
  const body = preview(page).locator('body');
  const base = 'body{margin:0;width:640px;height:400px;position:relative}';
  for (const filter of ['img{filter:grayscale(1) opacity(0)}', 'body{filter:opacity(0%)}']) {
    const raw = html('<style>' + base + filter + '</style><p>既存の段落</p>');
    await paste(page, raw);
    await choosePlacementImage(page, 40, 20);
    await dragPlacement(page, body, 1, [120, 100], [320, 260]);
    await page.mouse.up();
    await status(page, 'status', /資料のCSSにより画像が表示されないため/);
    await until(async () => assert.equal(await body.locator('img').count(), 0));
    assert.equal(await source(page), raw);
    await history(page, 0, 0);
  }
});

test('115 不透明な前面要素に完全に覆われる場合だけ範囲指定を取り消す', async page => {
  const css = 'body{margin:0;width:640px;height:400px;position:relative}' +
    '#cover{position:absolute;inset:60px 200px 80px 80px;z-index:2;pointer-events:none}';
  const body = preview(page).locator('body');
  const raw = html('<style>' + css + '#cover{background:#fff}</style><p>既存の段落</p><div id="cover"></div>');
  await paste(page, raw);
  await choosePlacementImage(page, 40, 20);
  await dragPlacement(page, body, 1, [120, 100], [320, 260]);
  await page.mouse.up();
  await status(page, 'status', /資料のCSSにより画像が表示されないため/);
  await until(async () => assert.equal(await body.locator('img').count(), 0));
  assert.equal(await source(page), raw);
  await history(page, 0, 0);

  const translucent = raw.replace('background:#fff', 'background:rgba(255,255,255,.5)');
  await paste(page, translucent);
  await choosePlacementImage(page, 40, 20);
  await dragPlacement(page, body, 1, [120, 100], [320, 260]);
  await page.mouse.up();
  await insertedImage(page);
  await history(page, 1, 0);
});

async function copyImageToClipboard(page, width, height, text = null) {
  await page.context().grantPermissions(['clipboard-write']);
  const data = await imageData(page, 'image/png', width, height);
  await page.evaluate(async ({ data, text }) => {
    const bytes = Uint8Array.from(atob(data.split(',')[1]), character => character.charCodeAt(0));
    const png = new Blob([bytes], { type: 'image/png' });
    const formats = { 'image/png': png };
    if (text !== null) formats['text/plain'] = new Blob([text], { type: 'text/plain' });
    await navigator.clipboard.write([new ClipboardItem(formats)]);
  }, { data, text });
}

clipboardTest('116 未選択で画像を貼り付けて範囲指定・Esc・別名保存', async page => {
  const css = '<style>.slide{display:none;width:640px;height:400px}.slide.on{display:block}.slide p{margin:0}</style>';
  const raw = staticDeck('<p>既存の段落</p>', css);
  await loadPayload(page, 'clipboard-placement.html', raw);
  await staticPage(page, 1, 3);
  // Set up the page by keyboard so clipboard QA does not depend on pointer routing after load.
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  const slide = preview(page).locator('.slide').nth(1);
  await copyImageToClipboard(page, 40, 20);
  await field(page, 'pageNext').focus();
  await page.keyboard.press('Control+v');
  await status(page, 'status', /範囲をスライド上でドラッグ/);
  await dragPlacement(page, slide, 1, [120, 100], [320, 260]);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await status(page, 'status', /範囲指定を取り消しました/);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);

  // The preview has its own document and receives the actual key and paste events.
  await preview(page).locator('html').click({ position: { x: 680, y: 430 } });
  assert.equal(await field(page, 'preview').evaluate(el => document.activeElement === el), true);
  await status(page, 'selKindText', /未選択/);
  await page.keyboard.press('Control+v');
  await status(page, 'status', /範囲をスライド上でドラッグ/);
  await dragPlacement(page, slide, 1, [120, 100], [320, 260]);
  await page.mouse.up();
  await insertedImage(page);
  const image = slide.locator('img');
  const dimensions = () => image.evaluate(el => {
    const r = el.getBoundingClientRect(), root = el.parentElement.getBoundingClientRect();
    return [r.x - root.x, r.y - root.y, r.width, r.height];
  });
  const placed = await dimensions();
  assert.ok(placed.every((n, i) => Math.abs(n - [120, 130, 200, 100][i]) <= 1), JSON.stringify(placed));
  assert.equal(await preview(page).locator('.slide img').count(), 1);
  const edited = await source(page);
  await history(page, 1, 0);
  await click(page, 'undo');
  await staticPage(page, 2, 3);
  assert.equal(await source(page), raw);
  await history(page, 0, 1);
  await click(page, 'redo');
  await staticPage(page, 2, 3);
  assert.equal(await source(page), edited);
  const saved = await download(page, 'clipboard-placement_編集済.html');
  assert.equal(saved.toString(), edited);
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'clipboard-reopened.html', saved)]);
  await staticPage(page, 1, 3);
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  assert.deepEqual(await dimensions(), placed);
});

clipboardTest('117 段落の直後に画像を貼り付け、自動選択した画像を貼り付けで差し替え', async page => {
  const raw = html('<style>body{width:640px;height:400px}p{margin:0}</style><p id="anchor">挿入位置</p><p id="next">次の段落</p>');
  await paste(page, raw);
  await pick(page, '#anchor', '挿入位置');
  await copyImageToClipboard(page, 40, 20);
  await page.keyboard.press('Control+v');
  await insertedImage(page);
  const image = preview(page).locator('#anchor + img');
  assert.deepEqual(await image.evaluate(el => [el.naturalWidth, el.naturalHeight, el.nextElementSibling?.id]), [40, 20, 'next']);
  await status(page, 'selKindText', /画像/);
  const inserted = await source(page);
  const originalSrc = await image.getAttribute('src');
  await history(page, 1, 0);

  await copyImageToClipboard(page, 20, 60);
  await page.keyboard.press('Control+v');
  await status(page, 'status', /画像を反映しました/);
  const replacement = await image.getAttribute('src');
  assert.notEqual(replacement, originalSrc);
  assert.equal(await preview(page).locator('img').count(), 1);
  assert.equal(await source(page), inserted.replace(originalSrc, replacement));
  assert.deepEqual(await image.evaluate(el => [el.naturalWidth, el.naturalHeight, el.width, el.height]), [20, 60, 40, 120]);
  await history(page, 2, 0);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), inserted);
  await history(page, 1, 1);
  await click(page, 'redo');
  await ready(page);
  assert.equal(await image.getAttribute('src'), replacement);
  await history(page, 2, 0);
  const saved = await download(page, 'pasted_編集済.html');
  assert.equal(saved.toString(), await source(page));
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'clipboard-replaced.html', saved)]);
  assert.equal(await image.getAttribute('src'), replacement);
  assert.deepEqual(await image.evaluate(el => [el.width, el.height]), [40, 120]);
});

clipboardTest('118 画像を含むクリップボードでも文章・HTML入力欄の通常貼り付けを優先', async page => {
  const raw = html('<p id="anchor">挿入位置</p>');
  await paste(page, raw);
  await pick(page, '#anchor', '挿入位置');
  await copyImageToClipboard(page, 40, 20, '貼り付けた文字');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  const value = field(page,'directTextValue');
  await value.selectText();
  await page.keyboard.press('Control+v');
  assert.equal(await value.inputValue(), '貼り付けた文字');
  assert.equal(await source(page), raw);
  await value.fill('挿入位置');
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await click(page, 'codeToggle');
  await field(page, 'codeLive').uncheck();
  const code = field(page, 'code');
  await code.selectText();
  await page.keyboard.press('Control+v');
  assert.equal(await code.inputValue(), '貼り付けた文字');
  await click(page, 'codeDiscard');
  assert.equal(await source(page), raw);
  assert.equal(await preview(page).locator('img').count(), 0);
  await history(page, 0, 0);
});

clipboardTest('119 容量超過で画像を貼り付けられない場合にHTMLと履歴を保持', async page => {
  const raw = html('<p id="anchor">挿入位置</p>');
  const nearLimit = raw + '<!--' + 'a'.repeat(HTML_LIMIT - Buffer.byteLength(raw) - 12) + '-->';
  await loadPayload(page, 'clipboard-near-limit.html', nearLimit);
  await pick(page, '#anchor', '挿入位置');
  await copyImageToClipboard(page, 40, 20);
  await page.keyboard.press('Control+v');
  await status(page, 'status', /30MiB/);
  assert.equal(await source(page), nearLimit);
  assert.equal(await preview(page).locator('img').count(), 0);
  await history(page, 0, 0);
}, { fullOnly: true });

async function delayClipboardImageRead(page) {
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      if (!this.type.startsWith('image/')) return read.call(this);
      return new Promise(resolve => {
        window.qaFinishImageRead = bytes => {
          delete window.qaFinishImageRead;
          resolve(bytes ? Uint8Array.from(bytes).buffer : read.call(this));
        };
      });
    };
  });
}

clipboardTest('120 画像貼り付け中の保存を待たせ、反映・取消・エラー後に保存できる', async page => {
  const originalImage = await imageData(page, 'image/png', 40, 20);
  const raw = html('<style>body{width:640px;height:400px}</style><p id="anchor">挿入位置</p>' +
    '<img id="photo" width="40" height="20" src="' + originalImage + '">');
  await loadPayload(page, 'clipboard-save.html', raw);
  await pick(page, '#anchor', '挿入位置');
  const chooser = page.waitForEvent('filechooser');
  await click(page, 'imageInsertPick');
  await (await chooser).setFiles([]);
  await field(page, 'imageInsertFile').dispatchEvent('cancel');
  assert.equal(await field(page, 'save').isEnabled(), true);
  await choosePlacementImage(page, 40, 20);
  assert.equal((await download(page, 'clipboard-save_編集済.html')).toString(), raw);
  assert.equal(await field(page, 'imagePlacementPick').getAttribute('aria-pressed'), 'false');
  await delayClipboardImageRead(page);
  await page.evaluate(() => {
    window.qaSaveAttempts = 0;
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.qaSaveAttempts++;
      click.call(this);
    };
  });
  for (const [selector, error, bytes] of [
    ['#anchor', null, null],
    ['#photo', null, null],
    ['#photo', /PNG・JPEG・WebP/, [1, 2, 3]],
    ['#photo', /デコードできません/, [137, 80, 78, 71, 13, 10, 26, 10]],
  ]) {
    const before = await source(page);
    if (selector === '#anchor') await pick(page, selector, '挿入位置');
    else {
      await clickPreviewPoint(page, selector);
      await status(page, 'selKindText', /画像/);
    }
    await copyImageToClipboard(page, 60, 30);
    const saves = await page.evaluate(() => window.qaSaveAttempts);
    await page.keyboard.press('Control+v');
    await page.waitForFunction(() => !!window.qaFinishImageRead);
    assert.equal(await field(page, 'save').isDisabled(), true);
    await field(page, 'save').dispatchEvent('click');
    await field(page, 'zoomIn').focus();
    await page.keyboard.press('Control+s');
    await status(page, 'status', /画像の処理が完了してから保存/);
    assert.equal(await page.evaluate(() => window.qaSaveAttempts), saves);
    assert.equal(await source(page), before);
    await page.evaluate(value => window.qaFinishImageRead(value), bytes);
    await status(page, 'status', error ?? (selector === '#anchor' ? /画像を挿入しました/ : /画像を反映しました/));
    const edited = await source(page);
    if (error) assert.equal(edited, before);
    else assert.notEqual(edited, before);
    const saved = await download(page, 'clipboard-save_編集済.html');
    assert.equal(saved.toString(), edited);
  }
  await history(page, 2, 0);
});

clipboardTest('121 画像読み込み中の離脱警告と、入力による挿入中止の案内', async page => {
  const raw = html('<style>body{width:640px;height:400px}</style><p id="anchor">挿入位置</p>');
  await loadPayload(page, 'clipboard-interrupted.html', raw);
  await pick(page, '#anchor', '挿入位置');
  await copyImageToClipboard(page, 40, 20);
  await delayClipboardImageRead(page);
  await field(page, 'zoomIn').focus();
  await page.keyboard.press('Control+v');
  await page.waitForFunction(() => !!window.qaFinishImageRead);

  const cdp = await page.context().newCDPSession(page);
  try {
    await Promise.all([answer(page, false, /^$/, 'beforeunload'), cdp.send('Page.reload')]);
  } finally {
    await cdp.detach();
  }
  assert.equal(await source(page), raw);
  await field(page, 'fontSize').fill('24');
  await page.evaluate(() => window.qaFinishImageRead());
  await status(page, 'status', /編集状態が変わったため、挿入を中止/);
  assert.equal(await source(page), raw);
  assert.equal(await field(page, 'fontSize').inputValue(), '24');
  assert.equal(await preview(page).locator('img').count(), 0);

  await click(page, 'styleClear');
  await history(page, 0, 0);
  await field(page, 'zoomIn').focus();
  await page.keyboard.press('Control+v');
  await page.waitForFunction(() => !!window.qaFinishImageRead);
  await page.evaluate(() => window.qaFinishImageRead());
  await insertedImage(page);
  await history(page, 1, 0);
});

clipboardTest('122 画像読み込み中のHTML切替・原本復元を確認し、連続貼り付けは先行処理を維持', async page => {
  const photo = await imageData(page, 'image/png', 20, 20);
  const raw = html('<style>body{width:640px;height:400px}</style><p id="anchor">挿入位置</p>' +
    '<img id="photo" width="40" height="20" src="' + photo + '">');
  const other = html('<p>別の資料</p>');
  await loadPayload(page, 'clipboard-draft.html', raw);
  await delayClipboardImageRead(page);
  for (const [selector, accept, action] of [
    ['#anchor', false, 'file'],
    ['#photo', false, 'reset'],
    ['#photo', true, 'reset'],
    ['#anchor', true, 'file'],
  ]) {
    if (selector === '#anchor') await pick(page, selector, '挿入位置');
    else {
      await clickPreviewPoint(page, selector);
      await status(page, 'selKindText', /画像/);
    }
    await copyImageToClipboard(page, 40, 20);
    await field(page, 'zoomIn').focus();
    await page.keyboard.press('Control+v');
    await page.waitForFunction(() => !!window.qaFinishImageRead);
    await page.evaluate(() => { window.qaFirstImageRead = window.qaFinishImageRead; });
    await copyImageToClipboard(page, 60, 30);
    await page.keyboard.press('Control+v');
    await status(page, 'status', /処理が完了してから、次の画像を貼り付け/);
    assert.equal(await page.evaluate(() => window.qaFirstImageRead === window.qaFinishImageRead), true);

    await Promise.all([answer(page, false, /処理中の画像を取り消し/), click(page, 'paste')]);
    assert.equal(await field(page, 'pasteDialog').isVisible(), false);
    if (action === 'file') {
      await Promise.all([answer(page, accept, /処理中の画像を破棄/), loadPayload(page, 'other.html', other, accept)]);
    } else {
      await Promise.all([answer(page, accept, /原本に戻しますか/), clickReset(page)]);
      if (accept) await ready(page);
    }
    const expected = accept && action === 'file' ? other : raw;
    assert.equal(await source(page), expected);
    await history(page, 0, 0);
    await page.evaluate(() => window.qaFinishImageRead());
    if (accept) {
      assert.equal(await field(page, 'save').isEnabled(), true);
      assert.equal(await source(page), expected);
      await history(page, 0, 0);
      continue;
    }
    await status(page, 'status', selector === '#anchor' ? /画像を挿入しました/ : /画像を反映しました/);
    const image = preview(page).locator(selector === '#anchor' ? '#anchor + img' : selector);
    assert.equal(await image.evaluate(el => el.naturalWidth), 40);
    await history(page, 1, 0);
    await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'clipboard-draft.html', raw, false)]);
    await until(async () => assert.equal(await source(page), raw));
    await ready(page);
  }
});

clipboardTest('123 資料のJS実行中は画像を貼り付けず、停止後に挿入できる', async page => {
  const raw = html('<style>body{width:640px;height:400px}</style><p id="anchor">挿入位置</p>');
  await loadPayload(page, 'clipboard-js.html', raw);
  await trusted(page);
  await copyImageToClipboard(page, 40, 20);
  await field(page, 'zoomIn').focus();
  await page.keyboard.press('Control+v');
  await pick(page, '#anchor', '挿入位置');
  await page.keyboard.press('Control+v');
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  assert.equal(await field(page, 'imagePlacementPick').getAttribute('aria-pressed'), 'false');
  await click(page, 'safe');
  await ready(page);
  await pick(page, '#anchor', '挿入位置');
  await page.keyboard.press('Control+v');
  await insertedImage(page);
  await history(page, 1, 0);
});



async function previewClientPoint(page, local) {
  const iframe = field(page, 'preview');
  const box = await iframe.boundingBox();
  const size = await iframe.evaluate(el => ({ width: el.clientWidth, height: el.clientHeight }));
  assert.ok(box && size.width && size.height);
  return { x: box.x + local.x * box.width / size.width, y: box.y + local.y * box.height / size.height };
}

async function directTextPoint(page, selector, nodeIndex=0) {
  const target=preview(page).locator(selector);
  await target.scrollIntoViewIfNeeded();
  const point=await until(async()=>{
    const local=await target.evaluate((el,index)=>{
      const node=el.childNodes[index];
      if(node?.nodeType!==3)throw Error('Expected text node');
      const range=document.createRange();range.selectNodeContents(node);
      const r=Array.from(range.getClientRects()).find(r=>r.width>0&&r.height>0&&r.left<innerWidth&&r.right>0&&r.top<innerHeight&&r.bottom>0);
      if(!r)throw Error('Expected visible text rectangle');
      const x=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2,y=(Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2;
      if(document.elementFromPoint(x,y)!==el)throw Error('Text is covered');
      return {x,y};
    },nodeIndex);
    const {x,y}=await previewClientPoint(page,local);
    await page.mouse.move(x,y);
    assert.ok(await target.evaluate(el=>el.matches(':hover')),'Pointer did not reach '+selector);
    return {x,y};
  });
  return point;
}
async function doubleClickText(page, selector, nodeIndex=0) {
  const point=await directTextPoint(page,selector,nodeIndex);
  await page.mouse.dblclick(point.x,point.y);
}

test('124 文章の直接編集・確定・取消・保存・履歴', async page => {
  const raw = staticDeck('<h2 id="direct">元の文章</h2><p id="neighbor">変更しない文章</p>');
  await loadPayload(page, 'direct-text.html', raw);
  await staticPage(page, 1, 3);
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  await field(page, 'zoomLevel').selectOption('0.5');
  const target = preview(page).locator('#direct');
  const dialog = field(page, 'directTextDialog'), input = field(page, 'directTextValue');
  await doubleClickText(page, '#direct');
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await input.inputValue(), '元の文章');
  assert.equal(await field(page,'value').count(),0);
  assert.equal(await field(page,'live').count(),0);
  assert.equal(await dialog.evaluate(el=>el.classList.contains('inlineEdit')),true);
  const textRect=await target.evaluate(el=>{const range=document.createRange();range.selectNodeContents(el.firstChild);const b=range.getBoundingClientRect();return {x:b.left,y:b.top}});
  const anchor=await previewClientPoint(page,textRect),inputBox=await input.boundingBox();
  assert.ok(inputBox&&Math.abs(inputBox.x-anchor.x)<=4&&Math.abs(inputBox.y-anchor.y)<=4,'inline editor must align with the rendered text');
  assert.equal(await input.evaluate(el => document.activeElement === el), true);
  // The edit area follows the block, not the width of the original short string.
  const right=await target.evaluate(el=>{const b=el.getBoundingClientRect(),c=getComputedStyle(el);return {x:b.right-parseFloat(c.paddingRight)-parseFloat(c.borderRightWidth),y:b.top}});
  const edge=await previewClientPoint(page,right);
  assert.ok(Math.abs(inputBox.x+inputBox.width-edge.x)<=5,'inline editor should use the paragraph content width');
  assert.equal(await field(page,'directTextApply').isVisible(),false);
  assert.equal(await field(page,'directTextCancel').isVisible(),false);
  await input.fill('追記する長い文章'.repeat(120));
  const expanded=await input.boundingBox(),viewport=page.viewportSize();
  assert.ok(expanded&&viewport&&expanded.y+expanded.height<=viewport.height,'growing input must stay in the viewport');
  assert.equal(await source(page),raw);
  await input.fill('取消する文章');
  await delay(500);
  assert.equal(await source(page), raw);
  assert.equal(await target.textContent(), '元の文章');
  assert.equal(await field(page, 'save').isDisabled(), true);
  await page.keyboard.press('Control+s');
  await status(page, 'directTextError', /確定またはキャンセル/);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'stage');
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'visible' });
  await input.fill('新しい <文章> & 内容');
  await click(page, 'directTextApply');
  await dialog.waitFor({ state: 'hidden' });
  await status(page, 'status', /^反映しました。/);
  const edited = raw.replace('元の文章', '新しい &lt;文章&gt; &amp; 内容');
  assert.equal(await source(page), edited);
  assert.equal(await target.textContent(), '新しい <文章> & 内容');
  assert.equal(await page.evaluate(() => selected?.old ?? null), '新しい <文章> & 内容');
  assert.equal(await preview(page).locator('#neighbor').textContent(), '変更しない文章');
  await history(page, 1, 0);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'stage');
  await page.keyboard.press('Enter');
  await dialog.waitFor({state:'visible'});
  assert.equal(await input.inputValue(),'新しい <文章> & 内容');
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await page.keyboard.press('Control+z');
  await staticPage(page, 2, 3);
  assert.equal(await source(page), raw);
  await history(page, 0, 1);
  await click(page, 'redo');
  await staticPage(page, 2, 3);
  assert.equal(await source(page), edited);
  const saved = await download(page, 'direct-text_編集済.html');
  assert.equal(saved.toString(), edited);
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'direct-reopened.html', saved)]);
  await staticPage(page, 1, 3);
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  assert.equal(await target.textContent(), '新しい <文章> & 内容');
});

test('125 装飾混在文章の直接編集・IME変換中の確定防止・検証失敗時の保持', async page => {
  const raw = html('<p id="mixed">前の文字<strong>太字</strong>後の文字</p>');
  await paste(page, raw);
  const { target, position } = await fragmentPosition(page, '#mixed', 2);
  const dialog = field(page, 'directTextDialog'), input = field(page, 'directTextValue');
  await target.dblclick({ position });
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await input.inputValue(), '後の文字');
  await input.dispatchEvent('compositionstart');
  await input.fill('にほんご');
  assert.equal(await field(page, 'directTextApply').isDisabled(), true);
  await page.keyboard.press('Control+Enter');
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await source(page), raw);
  await input.fill('日本語');
  await input.dispatchEvent('compositionend', { data: '日本語' });
  await input.fill('   ');
  await click(page, 'directTextApply');
  await status(page, 'directTextError', /空の文章/);
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await input.inputValue(), '   ');
  assert.equal(await page.evaluate(() => selected?.old ?? null), '後の文字');
  assert.equal(await source(page), raw);
  await input.fill('日本語');
  await page.keyboard.press('Control+Enter');
  await dialog.waitFor({ state: 'hidden' });
  await status(page, 'status', /^反映しました。/);
  assert.equal(await source(page), raw.replace('後の文字', '日本語'));
  assert.equal(await preview(page).locator('#mixed strong').textContent(), '太字');
  await history(page, 1, 0);
  await click(page, 'undo');
  await ready(page);
  assert.equal(await source(page), raw);
});

clipboardTest('126 無変更確定・通常貼り付け・枠外確定・未反映入力とJS実行中の競合防止', async page => {
  const raw = html('<style>body{width:640px;height:400px}</style><p id="direct">元の文章</p>');
  await paste(page, raw);
  const target = preview(page).locator('#direct'), dialog = field(page, 'directTextDialog'), input = field(page, 'directTextValue');
  await doubleClickText(page, '#direct');
  await dialog.waitFor({ state: 'visible' });
  await click(page, 'directTextApply');
  await dialog.waitFor({ state: 'hidden' });
  await history(page, 0, 0);
  await doubleClickText(page, '#direct');
  await dialog.waitFor({ state: 'visible' });
  await copyImageToClipboard(page, 40, 20, '貼り付けた文字');
  await input.selectText();
  await page.keyboard.press('Control+v');
  assert.equal(await input.inputValue(), '貼り付けた文字');
  assert.equal(await preview(page).locator('img').count(), 0);
  await click(page, 'directTextCancel');
  await dialog.waitFor({ state: 'hidden' });
  await doubleClickText(page, '#direct');
  await dialog.waitFor({ state: 'visible' });
  await input.fill('枠外で確定');
  await page.mouse.click(1, 1);
  await dialog.waitFor({ state: 'hidden' });
  await status(page, 'status', /^反映しました。/);
  assert.equal(await source(page), raw.replace('元の文章', '枠外で確定'));
  await click(page, 'undo');
  await ready(page);
  await pick(page, '#direct', '元の文章');
  await field(page, 'fontSize').fill('24');
  await doubleClickText(page, '#direct');
  await status(page, 'status', /未反映の入力を確認/);
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await field(page, 'fontSize').inputValue(), '24');
  await click(page, 'styleClear');
  await trusted(page);
  // Trusted edit mode uses the same source transaction, but only a host popup.
  await clickPreviewPoint(page, '#direct', Number(await field(page,'zoomLevel').inputValue()));
  await until(async()=>assert.equal(await page.evaluate(() => selected?.old ?? null), '元の文章'));
  await doubleClickText(page, '#direct');
  await dialog.waitFor({state:'visible'});
  assert.equal(await dialog.evaluate(el=>el.classList.contains('inlineEdit')),false);
  assert.equal(await field(page,'directTextApply').isVisible(),true);
  assert.equal(await field(page,'directTextCancel').isVisible(),true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await page.keyboard.press('Enter');
  await dialog.waitFor({state:'visible'});
  assert.equal(await input.inputValue(),'元の文章');
  await input.fill('実行中の編集');
  await page.keyboard.press('Control+Enter');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await source(page),raw.replace('元の文章','実行中の編集'));
  await history(page,1,0);
  await click(page,'undo');
  await ready(page);
  assert.equal(await source(page),raw);
  await history(page,0,1);
  await click(page, 'safe');
  await ready(page);
  await doubleClickText(page, '#direct');
  await dialog.waitFor({ state: 'visible' });
  await click(page, 'directTextCancel');
  await dialog.waitFor({ state: 'hidden' });
  await pick(page,'#direct','元の文章');
  await page.keyboard.press('Enter');
  await dialog.waitFor({state:'visible'});
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await source(page), raw);
});


test('127 直接編集の応答拒否・消失時に原本・履歴・入力を保持', async page => {
  const raw=html('<p id="direct">元の文章</p>');
  await paste(page,raw);
  const dialog=field(page,'directTextDialog'), input=field(page,'directTextValue');
  for(const kind of ['reject','patched']){
    await doubleClickText(page,'#direct');
    await dialog.waitFor({state:'visible'});
    await input.fill('失ってはいけない文章');
    if(kind==='reject'){
      // Change the sandbox text after selection, so the existing patch
      // validation refuses the update and the committed preview is rebuilt.
      await preview(page).locator('#direct').evaluate(el=>{el.firstChild.data='不一致'});
    }else{
      await page.evaluate(()=>{window.qaDropDirectResponse=true});
    }
    await click(page,'directTextApply');
    if(kind==='patched'){
      await until(async()=>assert.equal(await page.evaluate(()=>window.qaDroppedDirectResponse),true));
      assert.equal(await dialog.isVisible(),true);
      assert.equal(await input.evaluate(el=>el.readOnly),true);
      assert.equal(await field(page,'directTextCancel').isDisabled(),true);
      await page.keyboard.press('Escape');
      assert.equal(await dialog.isVisible(),true);
      assert.equal(await source(page),raw);
    }
    await status(page,'directTextError',/入力は保持しています/);
    await ready(page);
    assert.equal(await dialog.isVisible(),true);
    assert.equal(await input.inputValue(),'失ってはいけない文章');
    assert.equal(await input.evaluate(el=>el.readOnly),false);
    assert.equal(await field(page,'directTextApply').isDisabled(),true);
    assert.equal(await field(page,'save').isDisabled(),true);
    assert.equal(await source(page),raw);
    assert.equal(await preview(page).locator('#direct').textContent(),'元の文章');
    await history(page,0,0);
    await click(page,'directTextCancel');
    await dialog.waitFor({state:'hidden'});
    assert.equal(await field(page,'save').isEnabled(),true);
  }
  await doubleClickText(page,'#direct');
  await dialog.waitFor({state:'visible'});
  await input.fill('再編集できた文章');
  await click(page,'directTextApply');
  await dialog.waitFor({state:'hidden'});
  await status(page,'status',/^反映しました。/);
  assert.equal(await source(page),raw.replace('元の文章','再編集できた文章'));
  await history(page,1,0);
});


test('128 装飾境界をまたぐ連続クリックと枠外ドラッグによる誤反映を防止', async page => {
  const raw=html('<p id="mixed" style="font-size:32px">前の文字<strong>太字</strong>後の文字</p>');
  await paste(page,raw);
  const dialog=field(page,'directTextDialog'), input=field(page,'directTextValue');
  const target=preview(page).locator('#mixed');
  await target.evaluate(el=>{
    window.qaMixedClicks=[];
    el.addEventListener('dblclick',e=>window.qaMixedClicks.push({trusted:e.isTrusted,detail:e.detail}));
  });
  // Chromium receives actual pointer events with click counts 1 and 2.
  // Both clicks target the same paragraph, but distinct direct text nodes.
  const first=await directTextPoint(page,'#mixed',0);
  await page.mouse.move(first.x,first.y);
  await page.mouse.down({clickCount:1});await page.mouse.up({clickCount:1});
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.old ?? null),'前の文字'));
  const second=await directTextPoint(page,'#mixed',2);
  await page.mouse.move(second.x,second.y);
  await page.mouse.down({clickCount:2});await page.mouse.up({clickCount:2});
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.old ?? null),'後の文字'));
  assert.deepEqual(await target.evaluate(()=>window.qaMixedClicks),[{trusted:true,detail:2}]);
  assert.equal(await dialog.isVisible(),false);
  assert.equal(await source(page),raw);
  await history(page,0,0);

  await doubleClickText(page,'#mixed',2);
  await dialog.waitFor({state:'visible'});
  await input.fill('後ろを変更');
  // Drag on the transparent backdrop; releasing away from the starting
  // point is not the same as a deliberate outside click.
  const box=await dialog.boundingBox();
  assert.ok(box.x>=8||box.y>=8);
  await page.mouse.move(1,1);await page.mouse.down();
  await page.mouse.move(1,180,{steps:5});await page.mouse.up();
  assert.equal(await dialog.isVisible(),true);
  assert.equal(await input.inputValue(),'後ろを変更');
  assert.equal(await source(page),raw);
  // A subsequent ordinary outside click must still commit.
  await page.mouse.click(1,1);
  await dialog.waitFor({state:'hidden'});
  await status(page,'status',/^反映しました。/);
  assert.equal(await source(page),raw.replace('後の文字','後ろを変更'));
  await history(page,1,0);
});

test('129 段落の余白は選択でき、文字上だけで直接編集を開く', async page => {
  const raw = html('<p id="direct" style="width:320px;padding:40px;background:#eee">短い見出し</p>');
  await paste(page, raw);
  const target = preview(page).locator('#direct');
  const dialog = field(page, 'directTextDialog');
  await page.evaluate(() => {
    window.addEventListener('message', e => {
      if (e.source === document.getElementById('preview').contentWindow && e.data === 'qa-padding-dblclick') {
        window.qaPaddingDoubleClick = true;
      }
    });
  });
  const padding = await until(async () => {
    const local = await target.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el.firstChild);
      const text = range.getBoundingClientRect(), paragraph = el.getBoundingClientRect();
      const x = paragraph.right - 16, y = text.top + text.height / 2;
      if (x <= text.right || document.elementFromPoint(x, y) !== el) throw Error('Expected paragraph padding');
      return { x, y };
    });
    const point = await previewClientPoint(page, local);
    await page.mouse.move(point.x, point.y);
    assert.ok(await target.evaluate(el => el.matches(':hover')));
    return point;
  });
  // The bubble listener posts after the editor's capture handler, so the host
  // has handled any direct-edit request by the time this marker reaches it.
  await target.evaluate(el => el.addEventListener('dblclick', e => {
    if (e.isTrusted) parent.postMessage('qa-padding-dblclick', '*');
  }, { once: true }));
  await page.mouse.click(padding.x, padding.y);
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), '短い見出し'));
  await page.mouse.dblclick(padding.x, padding.y);
  await page.waitForFunction(() => window.qaPaddingDoubleClick === true);
  assert.equal(await dialog.isVisible(), false);

  await doubleClickText(page, '#direct');
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await field(page, 'directTextValue').inputValue(), '短い見出し');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

test('130 スクロールした段落の見えている文字を覆わず文章全体を編集できる', async page => {
  const lines = Array.from({ length: 24 }, (_, i) => 'ここは資料の文章です。行番号 ' + (i + 1));
  const raw = html('<div style="margin-top:240px;height:220px;overflow:auto">' +
    '<p id="direct" style="margin:0;white-space:pre-line;line-height:24px">' + lines.join('\n') + '</p></div>');
  await paste(page, raw);
  await field(page, 'zoomLevel').selectOption('0.75');
  const target = preview(page).locator('#direct');
  const point = await until(async () => {
    const local = await target.evaluate(el => {
      const scroller = el.parentElement;
      scroller.scrollTop = scroller.scrollHeight;
      const clip = scroller.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el.firstChild);
      if (range.getBoundingClientRect().top >= 0) throw Error('Expected the first line above the viewport');
      const rect = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0 &&
        r.top >= clip.top && r.bottom < Math.min(clip.bottom, innerHeight)).at(-1);
      if (!rect) throw Error('Expected a visible line');
      const x = (Math.max(clip.left, rect.left) + Math.min(clip.right, rect.right)) / 2;
      const y = rect.top + rect.height / 2;
      if (document.elementFromPoint(x, y) !== el) throw Error('Expected a clickable line');
      return { x, y, bottom:rect.bottom };
    });
    const point = await previewClientPoint(page, local);
    await page.mouse.move(point.x, point.y);
    assert.ok(await target.evaluate(el => el.matches(':hover')));
    return { ...point, bottom:(await previewClientPoint(page,{x:local.x,y:local.bottom})).y };
  });
  await page.mouse.dblclick(point.x, point.y);
  const dialog = field(page, 'directTextDialog'), input = field(page, 'directTextValue');
  await dialog.waitFor({ state: 'visible' });
  const box = await input.boundingBox();
  const popup=await dialog.boundingBox();
  assert.ok(popup && popup.y >= point.bottom, `Popup should open below the last visible line (line bottom ${point.bottom}, popup top ${popup?.y})`);
  assert.ok(box.height >= 140, 'Multiline text should retain a tall textarea');
  assert.equal(await input.inputValue(), lines.join('\n'));
  const edited = '最後の行を変更しました。';
  await input.fill([...lines.slice(0, -1), edited].join('\n'));
  await page.keyboard.press('Control+Enter');
  await dialog.waitFor({ state: 'hidden' });
  await status(page, 'status', /^反映しました。/);
  assert.equal(await source(page), raw.replace(lines.at(-1), edited));
  await history(page, 1, 0);
  await page.keyboard.press('Control+z');
  await history(page, 0, 1);
  assert.equal(await source(page), raw);
});

test('131 横スクロールした長い文章のクリック位置に入力欄を表示する', async page => {
  const text = '横スクロールする文章　'.repeat(16) + '末尾の文字';
  const raw = html('<div style="margin:180px 0 0 440px;width:330px;overflow:auto">' +
    '<p id="direct" style="margin:0;white-space:pre">' + text + '</p></div>');
  await paste(page, raw);
  const target = preview(page).locator('#direct');
  const point = await until(async () => {
    const local = await target.evaluate(el => {
      const scroller = el.parentElement;
      scroller.scrollLeft = scroller.scrollWidth;
      const clip = scroller.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el.firstChild);
      const line = range.getBoundingClientRect();
      const x = clip.right - 22, y = line.top + line.height / 2;
      if (line.left >= 0 || x >= line.right || document.elementFromPoint(x, y) !== el) {
        throw Error('Expected clickable text with the line start hidden');
      }
      return { x, y };
    });
    const point = await previewClientPoint(page, local);
    await page.mouse.move(point.x, point.y);
    assert.ok(await target.evaluate(el => el.matches(':hover')));
    return point;
  });
  await page.mouse.dblclick(point.x, point.y);
  const dialog = field(page, 'directTextDialog'), input = field(page, 'directTextValue');
  await dialog.waitFor({ state: 'visible' });
  const box = await input.boundingBox();
  assert.ok(box && box.x <= point.x && point.x < box.x + box.width,
    `Textarea should cover the clicked column (click ${point.x}, textarea ${box?.x}–${box && box.x + box.width})`);
  assert.equal(await input.inputValue(), text);
  await input.fill('取り消す文章');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

test('132 直接編集中の一時的な処理待ちと編集対象の失効を区別する', async page => {
  const raw = html('<p id="direct">元の文章</p>');
  await paste(page, raw);
  const dialog = field(page, 'directTextDialog'), input = field(page, 'directTextValue');
  const apply = field(page, 'directTextApply');
  await doubleClickText(page, '#direct');
  await dialog.waitFor({ state: 'visible' });
  await input.fill('保持する入力');

  await page.evaluate(() => { resizeLoading = loadEpoch; });
  await click(page, 'directTextApply');
  await status(page, 'directTextError', /一時的に反映できません/);
  assert.equal(await apply.isEnabled(), true);
  assert.equal(await input.inputValue(), '保持する入力');
  assert.equal(await source(page), raw);
  await page.evaluate(() => { resizeLoading = null; });
  await click(page, 'directTextApply');
  await dialog.waitFor({ state: 'hidden' });
  const committed = raw.replace('元の文章', '保持する入力');
  assert.equal(await source(page), committed);
  await history(page, 1, 0);

  await doubleClickText(page, '#direct');
  await dialog.waitFor({ state: 'visible' });
  await input.fill('別の入力');
  // Simulate a superseded input generation while keeping the draft open.
  await page.evaluate(() => { loadEpoch++; });
  await click(page, 'directTextApply');
  await status(page, 'directTextError', /資料の状態が変わった.*入力は保持/);
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await field(page, 'directTextCancel').isEnabled(), true);
  assert.equal(await input.inputValue(), '別の入力');
  await page.keyboard.press('Control+Enter');
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await source(page), committed);
  await history(page, 1, 0);
  await click(page, 'directTextCancel');
  await dialog.waitFor({ state: 'hidden' });
  await doubleClickText(page, '#direct');
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await input.inputValue(), '保持する入力');
  await click(page, 'directTextCancel');
});

test('133 遅れて届いた応答と重複応答は直接編集や履歴に影響しない', async page => {
  const raw = html('<p id="first">文章Aの元の内容</p><p id="second">文章Bの元の内容</p>');
  await paste(page, raw);
  const dialog = field(page, 'directTextDialog'), input = field(page, 'directTextValue');
  async function holdReply(selector, value, count) {
    await doubleClickText(page, selector);
    await dialog.waitFor({ state: 'visible' });
    await input.fill(value);
    await page.evaluate(() => { window.qaDropDirectResponse = true; });
    await click(page, 'directTextApply');
    await page.waitForFunction(n => window.qaDirectReplies.length === n, count);
  }

  await holdReply('#first', '確定してはいけない文章A', 1);
  await status(page, 'directTextError', /応答がない.*入力は保持/);
  assert.equal(await input.inputValue(), '確定してはいけない文章A');
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
  await click(page, 'directTextCancel');
  await dialog.waitFor({ state: 'hidden' });
  await ready(page);

  await holdReply('#second', '変更後の文章B', 2);
  await page.evaluate(() => window.dispatchEvent(window.qaDirectReplies[0]));
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await input.inputValue(), '変更後の文章B');
  assert.equal(await input.evaluate(el => el.readOnly), true);
  assert.equal(await source(page), raw);

  await page.evaluate(() => {
    window.dispatchEvent(window.qaDirectReplies[1]);
    window.dispatchEvent(window.qaDirectReplies[1]);
    window.dispatchEvent(window.qaDirectReplies[0]);
  });
  await dialog.waitFor({ state: 'hidden' });
  const expected = raw.replace('文章Bの元の内容', '変更後の文章B');
  assert.equal(await source(page), expected);
  assert.equal(await preview(page).locator('#first').textContent(), '文章Aの元の内容');
  assert.equal(await preview(page).locator('#second').textContent(), '変更後の文章B');
  await history(page, 1, 0);
  assert.equal((await download(page, 'pasted_編集済.html')).toString(), expected);

  // The preview is still in the same session. Only the request sequence distinguishes these replies.
  await holdReply('#first', '改めて編集した文章A', 3);
  await page.evaluate(() => window.dispatchEvent(window.qaDirectReplies[1]));
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await input.evaluate(el => el.readOnly), true);
  assert.equal(await source(page), expected);
  await page.evaluate(() => window.dispatchEvent(window.qaDirectReplies[2]));
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await source(page), expected.replace('文章Aの元の内容', '改めて編集した文章A'));
  await history(page, 2, 0);
});

test('134 資料のレイアウトが変わるリサイズでも直接編集中の入力と対象を保持する', async page => {
  const raw = html('<style>#direct{margin:48px 0 12px 280px;width:380px;font-size:24px}' +
    '@media (max-width:850px){#direct{margin:180px 0 12px 18px;width:110px;font-size:18px}}</style>' +
    '<p id="direct">関係各課との調整を進めてください。</p><p id="neighbor">別の文章</p>');
  await paste(page, raw);
  const target = preview(page).locator('#direct');
  assert.equal(await target.evaluate(el => getComputedStyle(el).fontSize), '24px');
  await doubleClickText(page, '#direct');
  const dialog = field(page, 'directTextDialog'), input = field(page, 'directTextValue');
  await dialog.waitFor({ state: 'visible' });
  await input.fill('リサイズ中も保持した文章');
  await input.evaluate(el => el.setSelectionRange(2, 5));
  await page.setViewportSize({ width: 780, height: 640 });
  await until(async () => assert.equal(await target.evaluate(el => getComputedStyle(el).fontSize), '18px'));
  await status(page, 'directTextHint', /表示領域が変わったため、入力欄を画面中央に移動/);

  const box = await dialog.boundingBox();
  assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 780 && box.y + box.height <= 640);
  assert.ok(Math.abs(box.x + box.width / 2 - 390) < 12);
  assert.equal(await input.inputValue(), 'リサイズ中も保持した文章');
  assert.deepEqual(await input.evaluate(el => [document.activeElement === el, el.selectionStart, el.selectionEnd]), [true, 2, 5]);
  assert.equal(await source(page), raw);
  assert.equal(await field(page, 'directTextCancel').isEnabled(), true);
  await click(page, 'directTextApply');
  await dialog.waitFor({ state: 'hidden' });
  const expected = raw.replace('関係各課との調整を進めてください。', 'リサイズ中も保持した文章');
  assert.equal(await source(page), expected);
  assert.equal(await preview(page).locator('#neighbor').textContent(), '別の文章');
  await history(page, 1, 0);
  await page.keyboard.press('Control+z');
  await history(page, 0, 1);
  assert.equal(await source(page), raw);
  await page.keyboard.press('Control+y');
  await history(page, 1, 0);
  assert.equal(await source(page), expected);
});


// Historical serialized format, independent of the current editor generator.
function legacyAbsoluteSpace(left, top, width, height) {
  const px = n => n.toFixed(4) + 'px';
  return '<div data-hpe-space="1" aria-hidden="true" style="display: block; position: absolute; box-sizing: border-box; margin: 0; padding: 0; border: 0; min-width: 0; min-height: 0; max-width: none; max-height: none; float: none; flex: none; overflow: hidden; opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; width: ' + px(width) + '; height: ' + px(height) + '; left: ' + px(left) + '; top: ' + px(top) + '; right: auto; bottom: auto;"></div>';
}

async function chooseSpace(page) {
  await click(page, 'spaceFlowPick');
  await status(page, 'status', /スライド上でドラッグ/);
  await preview(page).locator('hpe-image-placement').waitFor({ state: 'attached' });
}

async function selectedSpace(page, count) {
  await until(async () => {
    assert.equal(await preview(page).locator('[data-hpe-space="1"]').count(), count,
      'Space count mismatch: '+await field(page,'status').innerText()+' / '+await field(page,'spaceStatus').textContent());
    assert.equal(await field(page, 'spacePanel').isVisible(), true);
    assert.equal(await field(page, 'spaceFields').isEnabled(), true);
  });
}

async function spaceRect(locator) {
  return locator.evaluate(el => {
    const r = el.getBoundingClientRect(), parent = el.parentElement;
    const p = parent.getBoundingClientRect(), css = getComputedStyle(parent);
    return [r.x - p.x - parseFloat(css.borderLeftWidth), r.y - p.y - parseFloat(css.borderTopWidth), r.width, r.height];
  });
}

test('135 旧自由配置スペースの互換性・倍率・リサイズ・削除・保存', async page => {
  // CSSOM rounds fractional CSS lengths. The exact serialized object must
  // remain identifiable after parsing, without accepting altered markup.
  const fractional = [
    {mode:'absolute',width:200.1234,height:160.0001,left:199.9844,top:100.0001},
    {mode:'flow',width:9999.9999,height:1},
    {mode:'absolute',width:10000,height:1,left:9999999.9999,top:0}
  ];
  const roundTrips = await page.evaluate(specs => specs.map(spec => {
    const doc = new DOMParser().parseFromString('<!doctype html><body></body>', 'text/html');
    const generated = createSpace(doc,spec);
    const copy = new DOMParser().parseFromString(generated.outerHTML,'text/html').body.firstElementChild;
    const exact = spaceSpec(copy);
    copy.setAttribute('style',copy.getAttribute('style')+' color: red;');
    return {exact,altered:spaceSpec(copy)};
  }),fractional);
  assert.deepEqual(roundTrips,fractional.map(exact=>({exact,altered:null})));
  const css = '<style>.slide{display:none;position:relative;width:640px;height:400px;box-sizing:border-box;overflow:hidden;padding:20px;border:4px solid #333}' +
    '.slide.on{display:block}.slide p{margin:0}</style>';
  const raw = staticDeck('<p id="anchor">位置を維持する文章</p><p>次の段落</p>', css);
  const legacySpec = {mode:'absolute',left:199.9844,top:100.1251,width:200.1234,height:160.0001};
  const legacy = legacyAbsoluteSpace(legacySpec.left,legacySpec.top,legacySpec.width,legacySpec.height);
  const loaded = raw.replace('<p>次の段落</p>', '<p>次の段落</p>' + legacy);
  await loadPayload(page, 'space-deck.html', loaded);
  assert.equal(await field(page, 'spacePlacementPick').count(), 0);
  assert.equal(await field(page, 'spaceFlowPick').count(), 1);
  await staticPage(page, 1, 3);
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  const rejection = await page.evaluate(() => {
    const before = source, requestBefore = imagePlacement;
    // Placement paths are child-element indexes in the sanitized preview,
    // including non-slide siblings such as a style element in the body.
    const model = previewModel(before,attr);
    const root = model.doc.querySelector('#anchor')?.closest('section.slide');
    if (!root || root !== model.doc.querySelectorAll('#deck > section.slide')[1])
      throw Error('Expected the second slide in the preview model');
    const path = [];
    for (let el=root; el!==model.doc.body; el=el.parentElement) {
      if (!el.parentElement) throw Error('Placement root must be inside body');
      path.unshift(Array.from(el.parentElement.children).indexOf(el));
    }
    if (path.reduce((el,i)=>el?.children[i],model.doc.body)!==root)
      throw Error('Placement path does not resolve to the expected slide');
    const placement = {path,box:[40,200,120,60],addPosition:false};
    // Positive control: the same placement is valid for a supported kind.
    const textPatch = patchAbsolutePlacement(before,'text',placement,'配置の対照確認');
    const errorOf = fn => {
      try { fn(); return null; } catch (err) { return err.message; }
    };
    const begin = errorOf(() => beginPlacement('space','absolute'));
    const patch = errorOf(() => patchAbsolutePlacement(before,'space',placement));
    const result = new DOMParser().parseFromString(textPatch.next,'text/html');
    const inserted = result.querySelectorAll('#deck > section.slide')[1]?.lastElementChild;
    return {begin,patch,positive:textPatch.insertion.kind==='text'&&textPatch.next!==before&&
      inserted?.localName==='p'&&inserted.textContent==='配置の対照確認',
      unchanged:source===before&&imagePlacement===requestBefore};
  });
  assert.deepEqual(rejection,{begin:'対応していない配置方法です。',patch:'対応していない配置方法です。',positive:true,unchanged:true});
  const p = preview(page), slide = p.locator('.slide').nth(1), spacer = slide.locator('[data-hpe-space="1"]');
  const layout = () => slide.evaluate(el => [el, ...el.querySelectorAll('p')].map(n => {
    const r = n.getBoundingClientRect();
    return [r.x, r.y, r.width, r.height];
  }));
  await field(page, 'zoomLevel').selectOption('0.5');
  await until(async () => assert.ok(await field(page, 'preview').evaluate(el => el.clientWidth) > 1200));
  const before = await layout();
  await click(page,'spaceSelectNext');
  await selectedSpace(page, 1);
  await history(page, 0, 0);
  const exactSelection = () => page.evaluate(() => selected?.space);
  assert.deepEqual(await exactSelection(), legacySpec);
  const first = await spaceRect(spacer);
  assert.ok(first.every((n,i)=>Math.abs(n-[legacySpec.left,legacySpec.top,legacySpec.width,legacySpec.height][i])<=1/16),JSON.stringify(first));
  assert.deepEqual(await layout(), before);
  assert.deepEqual(await spacer.evaluate(el => {
    const c = getComputedStyle(el);
    return [c.visibility,c.opacity,c.pointerEvents,el.childNodes.length];
  }), ['hidden','0','none',0]);
  const firstSource = await source(page);
  assert.equal(firstSource, loaded);
  assert.match(firstSource, /data-hpe-space="1"/);
  assert.doesNotMatch(firstSource, /data-hpe-[0-9a-f]{32}|hpe-space-marks|hpe-space-resize/);

  const resize = p.locator('hpe-space-resize');
  await until(async () => assert.equal(await resize.locator('button:visible').count(), 8));
  // Like the image/table cases, wait for the actual scaled handle and pointer
  // routing after the legacy object has been selected.
  const point = await beginResize(page, 'nw', 0.5, 'hpe-space-resize');
  await page.mouse.move(point.x - 10, point.y - 10, {steps:5});
  await resize.locator('[data-ghost]').waitFor({state:'visible',timeout:4500});
  await until(async () => assert.ok(await page.evaluate(() => resizePermit?.operation != null),
    'The host did not acknowledge the space resize start'));
  assert.equal(await source(page),firstSource);
  await page.mouse.up();
  await until(async () => assert.match(await field(page,'editState').innerText(),/元に戻す 1件 \/ やり直す 0件/,
    'Space resize: '+await field(page,'status').innerText()+' / '+await field(page,'spaceStatus').textContent()));
  await selectedSpace(page, 1);
  const second = await spaceRect(spacer);
  const draggedSpec = await exactSelection();
  assert.equal(draggedSpec.mode,'absolute');
  const round4 = n => Math.round(n*10000)/10000;
  assert.equal(round4(draggedSpec.left+draggedSpec.width),round4(legacySpec.left+legacySpec.width));
  assert.equal(round4(draggedSpec.top+draggedSpec.height),round4(legacySpec.top+legacySpec.height));
  assert.ok(Math.abs(second[0]+second[2]-first[0]-first[2]) <= 1/16);
  assert.ok(Math.abs(second[1]+second[3]-first[1]-first[3]) <= 1/16);
  assert.ok(second[2] > first[2] && second[3] > first[3]);
  assert.deepEqual(await layout(), before);

  const beforeInvalid = await source(page);
  await status(page, 'inspectorHeading', /^空白$/);
  assert.equal(await field(page, 'spaceHeight').isVisible(), true);
  assert.equal(await field(page, 'imagePanel').isVisible(), false);
  await field(page, 'spaceWidth').fill('10001');
  await click(page, 'spaceApply');
  await status(page, 'spaceStatus', /1〜10000px/);
  // The dirty-input notice intentionally replaces the history label until
  // the rejected input is cleared. Verify both the unchanged history and
  // source directly, as well as the actual notice shown to the user.
  await status(page, 'editState', /未反映の入力があります/);
  assert.equal(await field(page,'spaceWidth').inputValue(),'10001');
  assert.equal(await source(page),beforeInvalid);
  assert.deepEqual(await spaceRect(spacer),second);
  assert.deepEqual(await page.evaluate(() => {
    const h=editHistory.state();
    return [h.undo,h.redo];
  }),[1,0]);
  await click(page, 'spaceClear');
  await history(page, 1, 0);
  assert.equal(await field(page,'spaceWidth').inputValue(),'');
  assert.equal(await source(page),beforeInvalid);
  await field(page, 'spaceWidth').fill('120');
  await field(page, 'spaceHeight').fill('70.1234');
  await click(page, 'spaceApply');
  await history(page, 2, 0);
  await selectedSpace(page, 1);
  const expectedSpec = {...draggedSpec,width:120,height:70.1234};
  assert.deepEqual(await exactSelection(),expectedSpec);
  assert.ok((await spaceRect(spacer)).slice(2).every((n,i)=>Math.abs(n-[120,70.1234][i])<=1/16));
  const resized = await source(page);
  assert.ok(resized.includes(legacyAbsoluteSpace(expectedSpec.left,expectedSpec.top,expectedSpec.width,expectedSpec.height)),
    'Serialized coordinates and dimensions must retain four decimal places');

  await clickPreviewPoint(page,'#anchor',0.5);
  await until(async () => assert.equal(await field(page, 'spacePanel').isHidden(), true));
  await click(page,'spaceSelectNext');
  await selectedSpace(page, 1);
  await click(page, 'spaceDelete');
  await history(page, 3, 0);
  assert.equal(await source(page), raw);
  assert.deepEqual(await layout(), before);
  await click(page, 'undo');
  await staticPage(page, 2, 3);
  await history(page, 2, 1);
  assert.equal(await source(page), resized);
  await click(page, 'redo');
  await history(page, 3, 0);
  assert.equal(await source(page), raw);
  await click(page, 'undo');
  await history(page, 2, 1);
  const saved = await download(page, 'space-deck_編集済.html');
  assert.equal(saved.toString(), resized);
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'space-reopened.html', saved)]);
  await staticPage(page, 1, 3);
  await field(page, 'pageNext').press('Enter');
  await staticPage(page, 2, 3);
  await until(async () => assert.equal(await spacer.count(),1));
  await click(page,'spaceSelectNext');
  await selectedSpace(page, 1);
  assert.deepEqual(await exactSelection(),expectedSpec);
  assert.ok((await spaceRect(spacer)).slice(2).every((n,i)=>Math.abs(n-[120,70.1234][i])<=1/16));
  assert.equal(await source(page),resized);
  await history(page,0,0);
});

test('136 段落の後ろに空白を確保し、後続要素を調整して元に戻せる', async page => {
  const raw = html('<style>body{margin:0;width:640px;height:400px;overflow:hidden}p{margin:0;height:30px}</style>' +
    '<p id="anchor">先頭の文章</p><p id="next">後続の文章</p>');
  await loadPayload(page, 'space-flow.html', raw);
  const p = preview(page), body = p.locator('body'), first = p.locator('#anchor'), next = p.locator('#next');
  const y = el => el.evaluate(node => node.getBoundingClientRect().top);
  const original = [await y(first), await y(next)];
  await first.click();
  await until(async () => assert.equal(await field(page, 'spaceFlowPick').isEnabled(), true));
  await chooseSpace(page);
  await dragPlacement(page, body, 1, [100,100], [200,160]);
  await page.mouse.up();
  await selectedSpace(page, 1);
  await history(page, 1, 0);
  const spacer = p.locator('[data-hpe-space="1"]');
  assert.deepEqual((await spaceRect(spacer)).slice(2), [100,60]);
  assert.deepEqual([await y(first),await y(next)], [original[0],original[1]+60]);
  assert.equal(await spacer.evaluate(el=>el.previousElementSibling.id), 'anchor');
  await until(async () => assert.equal(await p.locator('hpe-space-resize button:visible').count(),3));
  await field(page, 'spaceHeight').fill('90');
  await click(page, 'spaceApply');
  await history(page, 2, 0);
  assert.equal(await y(next), original[1]+90);
  await click(page, 'spaceDelete');
  await history(page, 3, 0);
  assert.equal(await source(page), raw);
  assert.deepEqual([await y(first),await y(next)],original);
});

test('137 スペースの取消・CSSによる既存配置の変化・収まらない空白を拒否する', async page => {
  const raw = html('<style>body{margin:0;width:640px;height:400px;position:relative;overflow:hidden}' +
    'p{height:30px;margin:0}body>p:last-child{margin-left:24px}</style><p id="anchor">元の文章</p>');
  await loadPayload(page, 'space-reject.html', raw);
  const body = preview(page).locator('body');
  await pick(page,'#anchor','元の文章');
  await chooseSpace(page);
  await dragPlacement(page, body, 1, [120,100], [260,200]);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await status(page, 'status', /空白の範囲指定を取り消しました/);
  assert.equal(await source(page), raw);
  await history(page,0,0);
  await chooseSpace(page);
  await dragPlacement(page, body, 1, [120,100], [260,200]);
  await page.mouse.up();
  await status(page, 'status', /既存要素の配置|余白がありません|収まりを確認できない/);
  await history(page,0,0);
  assert.equal(await source(page), raw);
  assert.equal(await body.locator('[data-hpe-space="1"]').count(),0);

  const overflow = html('<style>body{margin:0;width:640px;height:200px;overflow:hidden}p{margin:0;height:80px}</style>' +
    '<p id="anchor">最初の文章</p><p>次の文章</p>');
  await loadPayload(page, 'space-overflow.html',overflow);
  await preview(page).locator('#anchor').click();
  await chooseSpace(page);
  await dragPlacement(page,body,1,[100,20],[200,140]);
  await page.mouse.up();
  await status(page,'status',/余白がありません|収まりを確認できない/);
  assert.equal(await source(page),overflow);
  await history(page,0,0);
});


test('138 フロー型スペースで表示の変化や装飾への文字の重なりを拒否する', async page => {
  const examples = [
    ['#extra{display:none}body:has(>[data-hpe-space]) #extra{display:block}', '<p id="extra">隠している文章</p>'],
    ['body:has(>[data-hpe-space]){background-color:red}', ''],
    ['#extra{width:40px;height:20px;background:blue}body:has(>[data-hpe-space]) #extra{width:80px}', '<div id="extra"></div>'],
    ['#cover{position:absolute;top:90px;left:0;width:200px;height:30px;background:#333;z-index:1}',
      '<p>覆われる後続の文章</p><div id="cover"></div>']
  ];
  for (const [css,extra] of examples) {
    const raw = html('<style>body{margin:0;width:640px;height:400px;overflow:hidden}p{margin:0;height:30px}'+css+'</style>'+
      '<p id="anchor">先頭の文章</p>'+extra);
    await loadPayload(page,'space-css-reject.html',raw);
    const body = preview(page).locator('body');
    await preview(page).locator('#anchor').click();
    await chooseSpace(page);
    await dragPlacement(page,body,1,[100,100],[200,160]);
    await page.mouse.up();
    await status(page,'status',/余白がありません|収まりを確認できない/);
    await history(page,0,0);
    assert.equal(await source(page),raw);
    assert.equal(await body.locator('[data-hpe-space="1"]').count(),0);
  }
});

test('139 同じ段落に追加した複数の空白を個別に変更・削除できる', async page => {
  const raw = html('<style>body{margin:0;width:640px;height:400px;overflow:hidden}p{margin:0;height:30px}</style>' +
    '<p id="anchor">先頭の文章</p><p id="next">後続の文章</p>');
  await loadPayload(page, 'space-flow-group.html', raw);
  const p = preview(page), body = p.locator('body'), next = p.locator('#next');
  const nextTop = () => next.evaluate(el => el.getBoundingClientRect().top);
  const spacers = p.locator('[data-hpe-space="1"]');
  for (const [index, height] of [60, 40].entries()) {
    await pick(page, '#anchor', '先頭の文章');
    await chooseSpace(page);
    await dragPlacement(page, body, 1, [100, 100], [200, 100 + height]);
    await page.mouse.up();
    await selectedSpace(page, index + 1);
    await history(page, index + 1, 0);
  }
  assert.equal(await nextTop(), 130);

  await click(page,'spaceSelectNext');
  await status(page, 'spaceCurrent', /100 × 60 px/);
  await field(page, 'spaceHeight').fill('90');
  await click(page, 'spaceApply');
  await history(page, 3, 0);
  assert.deepEqual((await spaceRect(spacers.nth(1))).slice(2), [100, 90]);
  assert.equal(await nextTop(), 160);

  await click(page, 'spaceDelete');
  await history(page, 4, 0);
  assert.equal(await spacers.count(), 1);
  assert.deepEqual((await spaceRect(spacers.first())).slice(2), [100, 40]);
  assert.equal(await nextTop(), 70);
  await click(page,'spaceSelectNext');
  await selectedSpace(page, 1);
  await click(page, 'spaceDelete');
  await history(page, 5, 0);
  assert.equal(await source(page), raw);
  assert.equal(await nextTop(), 30);
});

test('140 スペースによる疑似要素と他スライドの外観変更を拒否する', async page => {
  {
    const raw=html('<style>body{margin:0;width:640px;height:400px;position:relative;overflow:hidden}p{margin:0;height:30px}'+
      '#anchor::before{content:"●";color:blue}body:has([data-hpe-space]) #anchor::before{color:red}</style><p id="anchor">先頭の文章</p>');
    await loadPayload(page,'space-pseudo-flow.html',raw);
    await pick(page,'#anchor','先頭の文章');
    await chooseSpace(page);
    await dragPlacement(page,preview(page).locator('body'),1,[100,100],[200,160]);
    await page.mouse.up();
    await status(page,'status',/既存要素の配置|余白がありません|収まりを確認できない/);
    await history(page,0,0);
    assert.equal(await source(page),raw);
  }
  const css='<style>.slide{display:none;width:640px;height:400px;position:relative;overflow:hidden}.slide.on{display:block}'+
    'p{margin:0;height:30px}body:has([data-hpe-space]) .slide:last-child{background-color:red}</style>';
  const raw=staticDeck('<p id="anchor">先頭の文章</p>',css);
  await loadPayload(page,'space-other-slide.html',raw);
  await staticPage(page,1,3);
  await click(page,'pageNext');
  await staticPage(page,2,3);
  await pick(page,'#anchor','先頭の文章');
  await chooseSpace(page);
  await dragPlacement(page,preview(page).locator('.slide').nth(1),1,[100,100],[200,160]);
  await page.mouse.up();
  await status(page,'status',/余白がありません|収まりを確認できない/);
  await history(page,0,0);
  assert.equal(await source(page),raw);
  await click(page,'pageNext');
  await staticPage(page,3,3);
  assert.equal(await preview(page).locator('.slide').nth(2).evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
});

test('141 重複スペースを個別に選び、文章のクリックを妨げない', async page => {
  const image='data:image/png;base64,'+(await fs.readFile(path.join(root,'tests/field-test/replacement.png'))).toString('base64');
  const raw=html('<style>body{margin:0;width:640px;height:400px;overflow:hidden}section{position:relative;width:640px;height:400px}p{margin:0;height:30px}#overlapImage{position:absolute;left:75px;top:35px;width:20px;height:20px}</style>'+
    '<section id="container"><p id="anchor">先頭の文章</p><img id="overlapImage" src="'+image+'" width="20" height="20"></section>');
  const legacy = legacyAbsoluteSpace(0,0,100,60);
  await loadPayload(page,'space-overlap.html',raw.replace('</p>','</p>'+legacy+legacy));
  const p=preview(page),toggle=field(page,'spaceShowToggle'),marks=p.locator('hpe-space-marks span');
  const original=await source(page);
  assert.equal(await toggle.getAttribute('aria-pressed'),'false');
  assert.equal(await marks.count(),0);
  assert.equal(await field(page,'spaceSelectNext').isHidden(),true);
  await showSpaceMarks(page);
  await until(async()=>assert.equal(await marks.count(),2));
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  const box=await p.locator('[data-hpe-space="1"]').first().boundingBox();
  assert.ok(box&&box.width>0&&box.height>0);
  // An image overlapping the transparent spaces still wins.
  await p.locator('#overlapImage').click();
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.kind),'image'));
  // A foreground image with an ambiguous preview ID must not select a space behind it.
  const markerAttr=await page.evaluate(()=>attr),doc=await frame(page);
  const imageMarker=await p.locator('#overlapImage').getAttribute(markerAttr);
  const anchorMarker=await p.locator('#anchor').getAttribute(markerAttr);
  await doc.evaluate(({markerAttr,imageMarker})=>document.querySelector('#anchor').setAttribute(markerAttr,imageMarker),{markerAttr,imageMarker});
  await p.locator('#overlapImage').click();
  await status(page,'status',/この要素は直接編集できません/);
  assert.equal(await page.evaluate(()=>selected===null),true);
  await doc.evaluate(({markerAttr,anchorMarker})=>document.querySelector('#anchor').setAttribute(markerAttr,anchorMarker),{markerAttr,anchorMarker});
  // Outside the spaces, the same section background remains selectable.
  await page.mouse.click(box.x+box.width*1.8,box.y+box.height*1.5);
  await until(async()=>assert.deepEqual(await page.evaluate(()=>[selected?.kind,selected?.tag]),['box','section']));
  // Inside a descendant space, the section's background no longer wins.
  await page.mouse.click(box.x+box.width/2,box.y+box.height*0.8);
  await selectedSpace(page,2);
  await history(page,0,0);
  const first=await page.evaluate(()=>selected.id);
  await click(page,'spaceSelectNext');
  await until(async()=>assert.notEqual(await page.evaluate(()=>selected.id),first));
  await field(page,'spaceSelectNext').click();
  await until(async()=>assert.equal(await page.evaluate(()=>selected.id),first));
  await field(page,'spaceWidth').fill('125');
  await field(page,'spaceHeight').fill('75');
  assert.equal(await toggle.isEnabled(),true);
  assert.equal(await field(page,'spaceSelectNext').isDisabled(),true);
  await toggle.click();
  await until(async()=>assert.equal(await marks.count(),0));
  assert.equal(await toggle.getAttribute('aria-pressed'),'false');
  assert.equal(await field(page,'spaceSelectNext').isHidden(),true);
  await selectedSpace(page,2);
  assert.equal(await page.evaluate(()=>selected.id),first);
  assert.equal(await field(page,'spaceWidth').inputValue(),'125');
  assert.equal(await field(page,'spaceHeight').inputValue(),'75');
  assert.deepEqual(await page.evaluate(()=>{const h=editHistory.state();return [h.undo,h.redo]}),[0,0]);
  assert.equal(await source(page),original);
  await toggle.click();
  await until(async()=>assert.equal(await marks.count(),2));
  assert.equal(await field(page,'spaceSelectNext').isDisabled(),true);
  assert.equal(await field(page,'spaceWidth').inputValue(),'125');
  assert.equal(await field(page,'spaceHeight').inputValue(),'75');
  await toggle.click();
  await until(async()=>assert.equal(await marks.count(),0));
  assert.equal(await source(page),original);
  assert.deepEqual(await page.evaluate(()=>{const h=editHistory.state();return [h.undo,h.redo]}),[0,0]);
  await click(page,'spaceClear');
  await until(async()=>assert.ok(await p.locator('hpe-mark:visible').evaluateAll(nodes=>
    nodes.some(el=>el.style.outlineWidth==='2px'&&el.style.outlineStyle==='solid'))));
  assert.equal(await source(page),original);
  await history(page,0,0);
  await showSpaceMarks(page);
  await until(async()=>assert.equal(await p.locator('hpe-space-marks span').count(),2));
  await field(page,'zoomLevel').selectOption('0.75');
  await until(async()=>assert.equal(await marks.count(),2));
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  await field(page,'zoomLevel').selectOption('1');
  await click(page,'fullscreenOpen');
  await fullscreenState(page,true);
  await until(async()=>assert.equal(await marks.count(),0));
  await click(page,'fullscreenExit');
  await fullscreenState(page,false);
  await until(async()=>assert.equal(await marks.count(),2));
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  await trusted(page);
  assert.equal(await marks.count(),0);
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  assert.equal(await toggle.isDisabled(),true);
  assert.equal(await field(page,'spaceSelectNext').isHidden(),true);
  await click(page,'safe');
  await ready(page);
  await until(async()=>assert.equal(await marks.count(),2));
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  assert.equal(await p.locator('hpe-space-marks span').first().evaluate(el=>getComputedStyle(el).pointerEvents),'none');
  const label=await p.locator('hpe-space-marks span').first().boundingBox();
  await page.mouse.click(label.x+label.width/2,label.y+label.height/2);
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.old ?? null),'先頭の文章'));
  await click(page,'spaceSelectNext');
  await selectedSpace(page,2);
  await click(page,'spaceDelete');
  await history(page,1,0);
  assert.equal(await p.locator('[data-hpe-space="1"]').count(),1);
  await click(page,'spaceSelectNext');
  await selectedSpace(page,1);
  await click(page,'spaceDelete');
  await history(page,2,0);
  assert.equal(await source(page),raw);
  // A flow space nested in the same container is editable too: deletion is
  // verified against the whole slide, so the parent need not be its root.
  const flowSpace='<div data-hpe-space="1" aria-hidden="true" style="display: block; position: static; box-sizing: border-box; margin: 0; padding: 0; border: 0; min-width: 0; min-height: 0; max-width: none; max-height: none; float: none; flex: none; overflow: hidden; opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; width: 100.0000px; height: 60.0000px;"></div>';
  const flowRaw=html('<style>body{margin:0;width:640px;height:400px;overflow:hidden}section{position:relative;width:640px;height:400px}p{margin:0;height:30px}</style><section id="container"><p id="anchor">先頭の文章</p></section>');
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'space-flow-nested.html',flowRaw.replace('</p>','</p>'+flowSpace))]);
  await showSpaceMarks(page);
  await click(page,'spaceSelectNext');
  await selectedSpace(page,1);
  await click(page,'spaceDelete');
  await history(page,1,0);
  assert.equal(await source(page),flowRaw);
  // A nested container may be larger than the slide. Resizing its space
  // past the slide edge must still be rejected: nothing else moves, so the
  // before/after comparison alone cannot prove the slide boundary.
  const overflowRaw=html('<style>body{margin:0}.slide{position:relative;width:640px;height:400px}p{margin:0;height:30px}#container{position:relative;width:900px;height:500px}</style>'+
    '<div class="slide"><p id="anchor">先頭の文章</p><section id="container"></section></div>');
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'space-overflow.html',
    overflowRaw.replace('</section>',legacyAbsoluteSpace(500,300,100,60)+'</section>'))]);
  await showSpaceMarks(page);
  await click(page,'spaceSelectNext');
  await selectedSpace(page,1);
  await field(page,'spaceWidth').fill('120');
  await click(page,'spaceApply');
  await history(page,1,0);
  const overflowResized=await source(page);
  assert.ok(overflowResized.includes('width: 120.0000px'));
  await field(page,'spaceWidth').fill('300');
  await click(page,'spaceApply');
  await status(page,'spaceStatus',/変更できません/);
  assert.equal(await source(page),overflowResized);
  assert.deepEqual(await page.evaluate(()=>{
    const h=editHistory.state();
    return [h.undo,h.redo];
  }),[1,0]);
  await click(page,'spaceClear');
  await history(page,1,0);
  assert.equal(await source(page),overflowResized);
  await click(page,'spaceDelete');
  await history(page,2,0);
  assert.equal(await source(page),overflowRaw);
  // Static page changes must preserve the setting and refresh the count without re-toggling.
  const deck=staticDeck('<p>2枚目</p>'+legacyAbsoluteSpace(80,80,100,60),
    '<style>.slide{display:none;width:640px;height:400px;position:relative;overflow:hidden}.slide.on{display:block}p{margin:0;height:30px}</style>');
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'space-page-switch.html',deck)]);
  await staticPage(page,1,3);
  await showSpaceMarks(page);
  await status(page,'status',/表示範囲内に空白がありません。/);
  await click(page,'pageNext');await staticPage(page,2,3);
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  await until(async()=>{assert.equal(await marks.count(),1);assert.doesNotMatch(await field(page,'status').innerText(),/表示範囲内に空白がありません。/)});
  assert.equal(await field(page,'spaceSelectNext').isVisible(),true);
  await field(page,'spaceSelectNext').click();await selectedSpace(page,1);
  await click(page,'pageNext');await staticPage(page,3,3);
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  await until(async()=>assert.equal(await marks.count(),0));
  await status(page,'status',/表示範囲内に空白がありません。/);
  assert.equal(await source(page),deck);await history(page,0,0);
  // Nested clipping must affect markers, direct selection and sequential selection
  // equally, without changing the saved source or the history.
  const clipping=html('<style>body{margin:0;width:640px;height:400px;overflow:hidden}.slide{position:relative;width:640px;height:400px}'+
    '#clip{position:absolute;left:40px;top:40px;width:100px;height:100px;border:4px solid #777;overflow:hidden}'+
    '#normal{position:absolute;left:260px;top:40px;width:150px;height:120px}'+
    '#uncertain{position:absolute;left:440px;top:40px;width:100px;height:100px;transform:translateX(5px)}</style>'+
    '<section class="slide"><section id="clip">'+legacyAbsoluteSpace(150,30,50,40)+legacyAbsoluteSpace(80,30,50,40)+
    '</section><section id="normal">'+legacyAbsoluteSpace(10,30,70,40)+
    '</section><section id="uncertain">'+legacyAbsoluteSpace(10,30,50,40)+'</section></section>');
  await loadPayload(page,'space-clipping.html',clipping);
  assert.equal(await toggle.getAttribute('aria-pressed'),'false');
  await showSpaceMarks(page);
  const clipMarks=p.locator('hpe-space-marks div'),clipDoc=await frame(page);
  const clipAttr=await page.evaluate(()=>attr);
  const partial=p.locator('#clip [data-hpe-space="1"]').nth(1);
  const normal=p.locator('#normal [data-hpe-space="1"]');
  const partialId=await partial.getAttribute(clipAttr),normalId=await normal.getAttribute(clipAttr);
  const assertSpaceId=async id=>until(async()=>assert.equal(await page.evaluate(()=>selected?.id),id));
  await until(async()=>{
    assert.equal(await clipMarks.count(),2);
    assert.deepEqual(await marks.allTextContents(),['空白','空白']);
    const bounds=await clipDoc.evaluate(()=>{
      const c=document.querySelector('#clip'),s=c.querySelectorAll('[data-hpe-space="1"]')[1].getBoundingClientRect();
      const m=document.querySelector('hpe-space-marks').shadowRoot.querySelector('div').getBoundingClientRect();
      const right=c.getBoundingClientRect().left+c.clientLeft+c.clientWidth;
      return [m.left-s.left,m.top-s.top,m.right-right,m.bottom-s.bottom];
    });
    assert.ok(bounds.every(v=>Math.abs(v)<0.1),JSON.stringify(bounds));
  });
  const clippedBox=await clipMarks.first().boundingBox(),partialBox=await partial.boundingBox();
  assert.ok(clippedBox&&partialBox&&clippedBox.width<partialBox.width);
  await page.mouse.click(clippedBox.x+clippedBox.width/2,clippedBox.y+clippedBox.height/2);
  await assertSpaceId(partialId);
  await click(page,'spaceSelectNext');await assertSpaceId(normalId);
  await click(page,'spaceSelectNext');await assertSpaceId(partialId);
  // The clipped-off portion must not select the space, even on the slide background.
  await page.mouse.click(partialBox.x+partialBox.width*0.72,partialBox.y+partialBox.height*0.3);
  await until(async()=>assert.notEqual(await page.evaluate(()=>selected?.kind),'space'));
  // Scrolling the nested clipping box makes the formerly hidden space visible.
  await clipDoc.evaluate(()=>{document.querySelector('#clip').scrollLeft=100});
  await until(async()=>assert.equal(await clipMarks.count(),3));
  await clipDoc.evaluate(()=>{document.querySelector('#clip').scrollLeft=0});
  await until(async()=>assert.equal(await clipMarks.count(),2));
  // A 1px by 1px visible sliver must not grow to twice the stroke width.
  // Exercise both axes at 100%, 50% and 25%, including the inverse-zoom stroke.
  await clipDoc.evaluate(()=>{
    const c=document.querySelector('#clip');
    Object.assign(c.style,{width:'81px',height:'31px'});
  });
  await toggle.click();await showSpaceMarks(page);
  for(const zoom of ['1','0.5','0.25']){
    await field(page,'zoomLevel').selectOption(zoom);
    await until(async()=>{
      assert.equal(await clipMarks.count(),2);
      const actual=await clipDoc.evaluate(()=>{
        const c=document.querySelector('#clip'),s=c.querySelectorAll('[data-hpe-space="1"]')[1].getBoundingClientRect();
        const m=document.querySelector('hpe-space-marks').shadowRoot.querySelector('div'),stroke=m.querySelector('i');
        const r=m.getBoundingClientRect(),b=c.getBoundingClientRect();
        const right=Math.min(s.right,b.left+c.clientLeft+c.clientWidth);
        const bottom=Math.min(s.bottom,b.top+c.clientTop+c.clientHeight);
        return {delta:[r.left-s.left,r.top-s.top,r.right-right,r.bottom-bottom],
          size:[r.width,r.height],overflow:getComputedStyle(m).overflow,
          stroke:stroke?parseFloat(getComputedStyle(stroke).borderTopWidth):null};
      });
      assert.ok(actual.delta.every(v=>Math.abs(v)<0.1),JSON.stringify(actual));
      assert.deepEqual(actual.size,[1,1]);
      assert.equal(actual.overflow,'hidden');
      assert.equal(actual.stroke,1/Number(zoom));
    });
  }
  await clipDoc.evaluate(()=>document.querySelector('#clip').removeAttribute('style'));
  await field(page,'zoomLevel').selectOption('1');
  await until(async()=>{
    assert.equal(await clipMarks.count(),2);
    assert.deepEqual(await clipMarks.first().evaluate(m=>[m.getBoundingClientRect().width,m.getBoundingClientRect().height,
      getComputedStyle(m.querySelector('i')).borderTopWidth]),[20,40,'1px']);
  });
  // Duplicate only preview IDs: both candidates must disappear from the
  // markers and count, and neither direct nor sequential selection may pick them.
  const clipParentId=await p.locator('#clip').getAttribute(clipAttr);
  assert.ok(clipParentId);
  await normal.evaluate((el,{clipAttr,partialId})=>el.setAttribute(clipAttr,partialId),{clipAttr,partialId});
  await toggle.click();await showSpaceMarks(page);
  await until(async()=>assert.equal(await clipMarks.count(),0));
  await status(page,'status',/表示範囲内に空白がありません。/);
  const duplicateBox=await partial.boundingBox();
  assert.ok(duplicateBox);
  await page.mouse.click(duplicateBox.x+duplicateBox.width*0.2,duplicateBox.y+duplicateBox.height/2);
  await assertSpaceId(clipParentId);
  assert.equal(await page.evaluate(()=>selected?.kind),'box');
  await click(page,'spaceSelectNext');
  await status(page,'status',/表示範囲内に選択できる空白がありません。/);
  assert.equal(await page.evaluate(()=>selected?.id),clipParentId);
  await normal.evaluate((el,{clipAttr,normalId})=>el.setAttribute(clipAttr,normalId),{clipAttr,normalId});
  await toggle.click();await showSpaceMarks(page);
  await until(async()=>assert.equal(await clipMarks.count(),2));
  await click(page,'spaceSelectNext');await assertSpaceId(partialId);
  await click(page,'spaceSelectNext');await assertSpaceId(normalId);
  await toggle.click();
  await until(async()=>assert.equal(await clipMarks.count(),0));
  assert.equal(await source(page),clipping);await history(page,0,0);
  await showSpaceMarks(page);
  await until(async()=>assert.equal(await clipMarks.count(),2));
  assert.deepEqual(await download(page,'space-clipping_編集済.html'),Buffer.from(clipping));
});

async function deletionGeometry(page, selectors) {
  const doc = await frame(page);
  return doc.evaluate(selectors => selectors.map(selector => {
    const el = document.querySelector(selector), r = el.getBoundingClientRect();
    return [r.x, r.y, r.width, r.height, el.scrollWidth, el.scrollHeight];
  }), selectors);
}

test('201 空白を複数行の文章に置換し、失敗時の入力と履歴を保つ', async page => {
  const raw = html('<style>p{margin:8px 0}</style><p class="old" style="height:80px">削除対象</p><p id="after">後続</p>');
  await loadPayload(page, 'replace.html', raw);
  const measure = () => deletionGeometry(page, ['body', '#after']);
  const before = await measure();
  await pick(page, '.old', '削除対象');
  await page.keyboard.press('Delete');
  await selectedSpace(page, 1);
  const blank = await source(page);
  await click(page, 'spaceText');
  await click(page, 'paragraphCancel');
  await selectedSpace(page, 1);
  await click(page, 'spaceText');
  const input = field(page, 'paragraphValue'), long = 'abc\n'.repeat(20);
  await click(page, 'paragraphAdd');
  await status(page, 'paragraphError', /^置換する文章を入力してください。$/);
  assert.equal(await source(page), blank);
  await history(page, 1, 0);
  await input.fill(long);
  await click(page, 'paragraphAdd');
  await status(page, 'paragraphError', /収まりません/);
  assert.equal(await input.inputValue(), long);
  assert.equal(await source(page), blank);
  await history(page, 1, 0);
  await input.fill('abc\ndef');
  await click(page, 'paragraphAdd');
  await history(page, 2, 0);
  assert.equal(await page.evaluate(() => selected?.kind), 'text');
  assert.deepEqual(await measure(), before);
  const result = await source(page);
  assert.doesNotMatch(result, /data-hpe-space/);
  assert.match(result, /abc\ndef/);
  await click(page, 'undo');
  await history(page, 1, 1);
  assert.equal(await source(page), blank);
  await click(page, 'redo');
  await history(page, 2, 0);
  assert.equal(await source(page), result);
  const saved = await download(page, 'replace_編集済.html');
  assert.equal(saved.toString(), result);
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'again.html', saved)]);
  assert.deepEqual(await measure(), before);

  // Reopened flow replacement is a fixed box, not an ordinary paragraph.
  const boxSelector = 'body > p:not([id])';
  const box = preview(page).locator(boxSelector);
  const boxBefore = await deletionGeometry(page, [boxSelector]);
  const checkLayout = async () => {
    assert.deepEqual(await deletionGeometry(page, [boxSelector]), boxBefore);
    assert.deepEqual(await measure(), before);
  };
  await pick(page, boxSelector, 'abc\ndef');
  await field(page, 'preview').focus();
  await page.keyboard.press('Enter');
  const direct = field(page, 'directTextDialog');
  await direct.waitFor({state:'visible'});
  await field(page, 'directTextValue').fill('');
  await page.keyboard.press('Control+Enter');
  await direct.waitFor({state:'hidden'});
  await status(page, 'status', /文章を消去しました/);
  await history(page, 1, 0);
  assert.equal(await box.textContent(), '');
  await checkLayout();
  const empty = await source(page);
  assert.doesNotMatch(empty, /data-hpe-space|&nbsp;|\u00a0/);
  await click(page, 'undo');
  await history(page, 0, 1);
  assert.equal(await source(page), result);
  await checkLayout();
  await click(page, 'redo');
  await history(page, 1, 0);
  assert.equal(await source(page), empty);
  await checkLayout();
  const savedEmpty = await download(page, 'again_編集済.html');
  assert.equal(savedEmpty.toString(), empty);
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'empty-again.html', savedEmpty)]);
  await checkLayout();
  await box.click();
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.emptyText),true));
  await manualText(page, '再入力');
  await history(page, 1, 0);
  assert.equal(await box.textContent(), '再入力');
  await checkLayout();
  const refilled = await source(page);
  await click(page, 'undo');
  await history(page, 0, 1);
  assert.equal(await source(page), empty);
  await checkLayout();
  await click(page, 'redo');
  await history(page, 1, 0);
  assert.equal(await source(page), refilled);
  await checkLayout();
});

test('202 自由配置の空白を縦長の画像に置換する', async page => {
  await loadPayload(page, 'absolute.html', html('<style>body{position:relative;width:600px;height:400px}</style>'+legacyAbsoluteSpace(30,40,200,80)));
  await click(page, 'spaceSelectNext');
  await selectedSpace(page, 1);
  const before = await deletionGeometry(page, ['[data-hpe-space]']);
  // Exercise cancellation during a deliberately suspended file read without
  // relying on file size, decoding speed or native file-dialog timing.
  const cancelled=await page.evaluate(async()=>{
    const request=Object.assign(beginImageInsert(),{replace:true,revision:pageRevision});
    let resume;
    const file={size:8,arrayBuffer:()=>new Promise(resolve=>{resume=resolve})};
    const reading=insertImageFile(file,request);
    const progress=$('spaceStatus').textContent;
    if(!resume)throw Error('Replacement read did not start');
    cancelImageRead();
    const afterCancel=$('spaceStatus').textContent;
    resume(new Uint8Array([137,80,78,71,13,10,26,10]).buffer);
    await reading;
    return {progress,afterCancel,afterRead:$('spaceStatus').textContent,
      active:!!imageInsertRequest,selected:selected?.kind};
  });
  assert.deepEqual(cancelled,{progress:'画像を確認中…',afterCancel:'',afterRead:'',active:false,selected:'space'});
  await selectedSpace(page, 1);
  await history(page, 0, 0);
  assert.deepEqual(await deletionGeometry(page, ['[data-hpe-space]']), before);
  const cancel = page.waitForEvent('filechooser');
  await click(page, 'spaceImage');
  await (await cancel).setFiles([]);
  await selectedSpace(page, 1);
  await history(page, 0, 0);
  const data = await imageData(page, 'image/png', 30, 140);
  const chooser = page.waitForEvent('filechooser');
  await click(page, 'spaceImage');
  await (await chooser).setFiles({name:'portrait.png',mimeType:'image/png',buffer:Buffer.from(data.split(',')[1],'base64')});
  await history(page, 1, 0);
  assert.equal(await page.evaluate(() => selected?.kind), 'image');
  assert.doesNotMatch(await source(page), /data-hpe-space/);
  assert.deepEqual(await deletionGeometry(page, ['img']), before);
  assert.deepEqual(await preview(page).locator('img').evaluate(el => {
    const css = getComputedStyle(el);
    return [css.objectFit, css.objectPosition, el.naturalWidth, el.naturalHeight];
  }), ['contain','50% 50%',30,140]);
  await field(page, 'imageAxis').selectOption('height');
  await field(page, 'imageSize').fill('70');
  await click(page, 'imageApply');
  await history(page, 2, 0);
  assert.deepEqual((await deletionGeometry(page, ['img']))[0].slice(2,4), [15,70]);
});

test('203 FlexとGridで削除由来の空白を置換し、再編集・再削除できる', async page => {
  const data = await imageData(page, 'image/png', 160, 50);
  const raw = html('<style>main{display:flex;width:500px;gap:12px}section{display:grid;grid-template-columns:1fr 1fr;width:500px;gap:12px}p{margin:0;height:80px;flex:1}</style>'+
    '<main><p class="first">左</p><p id="right">右</p></main>'+
    '<section><img src="'+data+'" width="160" height="50"><p id="tail">末尾</p></section>');
  await loadPayload(page, 'items.html', raw);
  const measure = () => deletionGeometry(page, ['main','#right','section','#tail']);
  const before = await measure();
  await pick(page, '.first', '左');
  await click(page, 'textDelete');
  await selectedSpace(page, 1);
  await click(page, 'spaceText');
  await field(page, 'paragraphValue').fill('置換');
  await click(page, 'paragraphAdd');
  await history(page, 2, 0);
  await manualText(page, '変更');
  assert.deepEqual(await measure(), before);
  await click(page, 'textDelete');
  await selectedSpace(page, 1);
  await preview(page).locator('img').click();
  await status(page, 'inspectorHeading', /^画像$/);
  await click(page, 'imageDelete');
  await selectedSpace(page, 2);
  const choose = async buffer => {
    const chooser = page.waitForEvent('filechooser');
    await click(page, 'spaceImage');
    await (await chooser).setFiles({name:'item.png',mimeType:'image/png',buffer});
  };
  await choose(Buffer.from('invalid'));
  await selectedSpace(page, 2);
  await history(page, 5, 0);
  await choose(Buffer.from((await imageData(page,'image/png',35,90)).split(',')[1],'base64'));
  await history(page, 6, 0);
  await chooseImage(page, data, 'other.png');
  await click(page, 'imageApply');
  await history(page, 7, 0);
  assert.deepEqual(await measure(), before);
  await click(page, 'imageDelete');
  await selectedSpace(page, 2);
  assert.deepEqual(await measure(), before);
});

test('204 空白の置換で周囲の色が変わる場合は中止し、選択と入力を維持する', async page => {
  const raw = html('<style>body{position:relative;width:600px;height:400px}p + #tail{color:red}</style>'+
    legacyAbsoluteSpace(20,100,180,80)+'<div id="tail">末尾</div>');
  await loadPayload(page, 'protected.html', raw);
  await click(page, 'spaceSelectNext');
  await selectedSpace(page, 1);
  await click(page, 'spaceText');
  await field(page, 'paragraphValue').fill('内容');
  await click(page, 'paragraphAdd');
  await status(page, 'paragraphError', /配置や表示/);
  assert.equal(await field(page, 'paragraphValue').inputValue(), '内容');
  await click(page, 'paragraphCancel');
  await selectedSpace(page, 1);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);

  // CSS conflicts must not be reported as text overflowing the frame.
  for(const [i,rule] of ['font-size:0','color:transparent','white-space:normal'].entries()){
    const protectedRaw=html('<style>body{position:relative;width:600px;height:400px}p{'+rule+' !important}</style>'+
      legacyAbsoluteSpace(20,100,180,80));
    await loadPayload(page, 'css-conflict-'+i+'.html', protectedRaw);
    await click(page, 'spaceSelectNext');
    await selectedSpace(page, 1);
    await click(page, 'spaceText');
    await field(page, 'paragraphValue').fill('内容');
    await click(page, 'paragraphAdd');
    await status(page, 'paragraphError', /資料のCSS.*置換を中止/);
    assert.equal(await field(page, 'paragraphValue').inputValue(), '内容');
    await click(page, 'paragraphCancel');
    await selectedSpace(page, 1);
    assert.equal(await source(page), protectedRaw);
    await history(page, 0, 0);
  }
});

async function flowPage(page, current, total) {
  await until(async () => {
    assert.equal(await field(page, 'pageNumber').innerText(), current + ' / ' + total);
    assert.equal(await page.locator('#slideList button').nth(current - 1).getAttribute('aria-current'), 'page');
  });
}

test('205 縦スクロール型スライド（#129再現例10枚）の一覧・サムネイル・スクロール同期・編集位置維持と保存', async page => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const slides = Array.from({ length: 10 }, (_, i) =>
    `<section id="s${i + 1}" class="slide" aria-roledescription="スライド" aria-label="${i + 1} / 10" data-menu="m${i + 1}">` +
    `<h2>ページ${i + 1}</h2><p id="p${i + 1}">本文${i + 1}</p></section>`).join('\n');
  const raw = '<!doctype html>\n<html lang="ja"><head><meta charset="utf-8"><style>' +
    '.viewport{width:1440px;margin:0 auto}.slide{width:1440px;height:810px;position:relative;overflow:hidden;background:#f8fafc}' +
    '.slide+.slide{margin-top:18px}.slide[aria-hidden=true]{display:none}' +
    'html.play .slide{margin-top:0}html.play .slide[aria-hidden=false]{display:block}' +
    '</style></head><body><div class="viewport"><main id="deck">' + slides + '</main></div>' +
    '<script>const slides=Array.from(document.querySelectorAll("#deck > section.slide"));' +
    'function show(i){slides.forEach((s,j)=>s.setAttribute("aria-hidden",String(j!==i)))}' +
    'document.documentElement.classList.add("play");show(0);</script></body></html>';
  await loadPayload(page, 'deck10.html', raw);
  await flowPage(page, 1, 10);
  assert.equal(await field(page, 'slideRail').isVisible(), true);
  assert.equal(await field(page, 'pageDelete').isVisible(), false);
  assert.equal(await preview(page).locator('section.slide:visible').count(), 10);

  // Check first, middle, and last thumbnails render without hitting the 4096px viewport cap.
  const cards = page.locator('#slideList button');
  assert.equal(await cards.count(), 10);
  const checkThumb = async (idx, heading) => {
    const card = cards.nth(idx);
    await card.scrollIntoViewIfNeeded();
    await until(async () => {
      assert.match(await card.getAttribute('aria-label'), new RegExp(heading + '$'));
      const info = await card.evaluate(btn => {
        const mini = btn.querySelector('iframe');
        const el = mini?.contentDocument?.querySelector('[data-hpe-thumb-target="1"]');
        if (!el || mini.style.visibility !== '') return null;
        const r = el.getBoundingClientRect();
        return { text: el.querySelector('h2')?.textContent, w: r.width, h: r.height };
      });
      assert.ok(info && info.text === heading && info.w > 0 && info.h > 0, 'Thumbnail not ready for ' + heading);
    });
  };
  await checkThumb(0, 'ページ1');
  await checkThumb(4, 'ページ5');
  await checkThumb(9, 'ページ10');

  // Click slide list items to jump to last, first, and middle slides without changing source/history.
  await clickStableNavigation(page, cards.nth(9), 'slide 10');
  await flowPage(page, 10, 10);
  const f = await frame(page);
  assert.ok(await f.evaluate(() => window.scrollY > 1000));
  await clickStableNavigation(page, cards.nth(0), 'slide 1');
  await flowPage(page, 1, 10);
  assert.ok(await f.evaluate(() => window.scrollY <= 16));
  await clickStableNavigation(page, cards.nth(4), 'slide 5');
  await flowPage(page, 5, 10);
  assert.equal(await source(page), raw);
  await history(page, 0, 0);

  // Manual scroll updates the active slide indicator without disrupting selection.
  await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await f.locator('#s7').evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
  await flowPage(page, 7, 10);
  await clickStableNavigation(page, cards.nth(4), 'slide 5');
  await flowPage(page, 5, 10);
  await pick(page, '#p5', '本文5');
  await manualText(page, '本文5の編集');
  await history(page, 1, 0);
  await flowPage(page, 5, 10);
  const yAfterEdit = await f.evaluate(() => window.scrollY);
  assert.ok(yAfterEdit > 500);

  // Undo/Redo preserves active page, scroll position, and source integrity.
  await click(page, 'undo');
  await history(page, 0, 1);
  await flowPage(page, 5, 10);
  assert.ok(Math.abs(await f.evaluate(() => window.scrollY) - yAfterEdit) <= 20);
  assert.equal(await source(page), raw);
  await click(page, 'redo');
  await history(page, 1, 0);
  await flowPage(page, 5, 10);
  assert.ok(Math.abs(await f.evaluate(() => window.scrollY) - yAfterEdit) <= 20);

  // Zoom / viewport height change re-syncs active flow page while preserving selection, draft, and history.
  await field(page, 'zoomLevel').selectOption('1');
  await pick(page, '#p5', '本文5の編集');
  await field(page, 'fontSize').fill('24');
  await f.evaluate(() => {
    const s5 = document.getElementById('s5');
    const vh = window.innerHeight;
    const targetY = window.scrollY + s5.getBoundingClientRect().bottom - Math.floor(vh * 0.55);
    window.scrollTo({ top: targetY, behavior: 'instant' });
  });
  await flowPage(page, 5, 10);
  await field(page, 'zoomLevel').selectOption('0.5');
  await flowPage(page, 6, 10);
  assert.equal(await page.evaluate(() => selected?.old ?? null), '本文5の編集');
  assert.equal(await field(page, 'fontSize').inputValue(), '24');
  assert.equal(await field(page, 'styleApply').isDisabled(), false);
  await click(page, 'styleClear');
  await history(page, 1, 0);

  const saved = await download(page, 'deck10_編集済.html');
  assert.match(saved.toString(), /本文5の編集/);
  assert.match(saved.toString(), /aria-roledescription="スライド"/);
  assert.match(saved.toString(), /html\.play \.slide\[aria-hidden=false\]/);
});

test('206 aria-hidden初期非表示方式と.slide.active方式の切替・サムネイル・一般UI非干渉・保存', async page => {
  const ariaRaw = html('<style>.slide{width:960px;height:540px;background:#fff}.slide[aria-hidden="true"]{display:none}.ui-hidden[aria-hidden="true"]{display:none}</style>' +
    '<main><section class="slide" aria-hidden="false"><h2>A1</h2><p id="a1">1枚目</p><span id="ui" class="ui-hidden" aria-hidden="true">非表示UI</span></section>' +
    '<section class="slide" aria-hidden="true"><h2>A2</h2><p id="a2">2枚目</p></section>' +
    '<section class="slide" aria-hidden="true"><h2>A3</h2><p id="a3">3枚目</p></section></main>');
  await loadPayload(page, 'aria-deck.html', ariaRaw);
  await staticPage(page, 1, 3);
  assert.equal(await field(page, 'pageDelete').isVisible(), false);
  const f = await frame(page);
  const bodyBefore = await f.evaluate(() => document.body.outerHTML);
  assert.equal(await preview(page).locator('#ui').isVisible(), false);
  await click(page, 'pageNext');
  await staticPage(page, 2, 3);
  assert.equal(await f.evaluate(() => document.body.outerHTML), bodyBefore);
  assert.equal(await preview(page).locator('#a2').isVisible(), true);
  assert.equal(await preview(page).locator('#a1').isVisible(), false);
  await pick(page, '#a2', '2枚目');
  await manualText(page, '2枚目改');
  await history(page, 1, 0);
  await staticPage(page, 2, 3);
  const savedAria = await download(page, 'aria-deck_編集済.html');
  assert.match(savedAria.toString(), /aria-hidden="false"><h2>A1<\/h2>/);
  assert.match(savedAria.toString(), /aria-hidden="true"><h2>A2<\/h2><p id="a2">2枚目改<\/p>/);

  // .slide.active class switching
  const activeRaw = html('<style>.slide{display:none;width:960px;height:540px}.slide.active{display:flex;flex-direction:column}</style>' +
    '<section class="slide"><h2>B1</h2><p id="b1">一</p></section>' +
    '<section class="slide active"><h2>B2</h2><p id="b2">二</p></section>' +
    '<section class="slide"><h2>B3</h2><p id="b3">三</p></section>');
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'active-deck.html', activeRaw)]);
  await staticPage(page, 2, 3);
  assert.equal(await field(page, 'pageDelete').isVisible(), false);
  await click(page, 'pagePrev');
  await staticPage(page, 1, 3);
  assert.equal(await preview(page).locator('#b1').isVisible(), true);
  assert.equal(await source(page), activeRaw);
});

test('207 .page縦スクロール型と非対応・誤認識防止（通常Webページ・入れ子・hidden属性・競合CSS）', async page => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const pageFlow = html('<style>.page{width:800px;height:500px;margin:16px auto;background:#f8fafc}</style>' +
    '<section class="page"><h2>P1</h2><p>1</p></section>' +
    '<section class="page"><h2>P2</h2><p>2</p></section>' +
    '<section class="page"><h2>P3</h2><p>3</p></section>');
  await loadPayload(page, 'page-flow.html', pageFlow);
  await flowPage(page, 1, 3);
  assert.equal(await field(page, 'pageDelete').isVisible(), false);
  await click(page, 'pageNext');
  await flowPage(page, 2, 3);

  // Plain web page -> no slide list
  await loadPayload(page, 'plain.html', html('<section><h2>記事1</h2><p>本文1</p></section><section><h2>記事2</h2><p>本文2</p></section>'));
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  assert.equal(await field(page, 'pageNext').isVisible(), false);

  // Nested pseudo slides -> rejected
  await loadPayload(page, 'nested.html', html('<section class="slide"><section class="slide"><p>入れ子</p></section></section>'));
  assert.equal(await field(page, 'slideRail').isVisible(), false);

  // hidden attribute slides -> rejected conservatively
  await loadPayload(page, 'hidden-attr.html', html('<section class="slide"><p>1</p></section><section class="slide" hidden><p>2</p></section>'));
  assert.equal(await field(page, 'slideRail').isVisible(), false);

  // Horizontal flex, multi-column grid, and clipped non-scrollable containers -> fall back to ordinary preview (#129 P2-01)
  await loadPayload(page, 'flex-row.html', html('<style>.deck{display:flex;flex-direction:row;gap:12px}.slide{width:300px;height:200px;flex:none}</style>' +
    '<div class="deck"><section class="slide"><h2>H1</h2><p>1</p></section><section class="slide"><h2>H2</h2><p>2</p></section></div>'));
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  assert.equal(await field(page, 'pageNext').isVisible(), false);

  await loadPayload(page, 'grid-2col.html', html('<style>.deck{display:grid;grid-template-columns:1fr 1fr;gap:12px}.slide{height:200px}</style>' +
    '<div class="deck"><section class="slide"><h2>G1</h2><p>1</p></section><section class="slide"><h2>G2</h2><p>2</p></section></div>'));
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  assert.equal(await field(page, 'pageNext').isVisible(), false);

  await loadPayload(page, 'clipped-deck.html', html('<style>.deck{height:250px;overflow:hidden}.slide{width:600px;height:300px}</style>' +
    '<div class="deck"><section class="slide"><h2>C1</h2><p>1</p></section><section class="slide"><h2>C2</h2><p>2</p></section></div>'));
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  assert.equal(await field(page, 'pageNext').isVisible(), false);

  // Conflicting aria-hidden CSS rules (direct and descendant selector without .slide) -> rejected safely (#129 P2-02)
  await loadPayload(page, 'aria-conflict.html', html('<style>.slide[aria-hidden="true"]{display:none}.slide[aria-hidden="true"] p{color:red}</style>' +
    '<section class="slide" aria-hidden="false"><p>1</p></section><section class="slide" aria-hidden="true"><p>2</p></section>'));
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  await status(page, 'status', /自動切替に対応していません/);

  await loadPayload(page, 'aria-desc-conflict.html', html('<style>.slide[aria-hidden="true"]{display:none}[aria-hidden="true"] p{display:none}</style>' +
    '<section class="slide" aria-hidden="false"><p>1</p></section><section class="slide" aria-hidden="true"><p>2</p></section>'));
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  await status(page, 'status', /自動切替に対応していません/);

  // Pseudo-element selector observing slide aria-hidden -> rejected safely (#129 review P2-01)
  await loadPayload(page, 'aria-pseudo-conflict.html', html('<style>.slide[aria-hidden="true"]{display:none}[aria-hidden="true"] p::before{content:"非表示時の文言"}</style>' +
    '<section class="slide" aria-hidden="false"><p>1</p></section><section class="slide" aria-hidden="true"><p>2</p></section>'));
  assert.equal(await field(page, 'slideRail').isVisible(), false);
  await status(page, 'status', /自動切替に対応していません/);

  // Inner scrollable container computes visible overlap against the scroller clip bounds (#129 review P2-02)
  await loadPayload(page, 'inner-scroll.html', html('<style>body{margin:0}#scroller{height:300px;overflow-y:auto}.slide{height:300px;box-sizing:border-box}</style>' +
    '<div id="scroller"><section class="slide"><h2>S1</h2><p>1</p></section><section class="slide"><h2>S2</h2><p>2</p></section><section class="slide"><h2>S3</h2><p>3</p></section></div>'));
  await flowPage(page, 1, 3);
  const innerFrame = await frame(page);
  await innerFrame.locator('#scroller').evaluate((el) => { el.scrollTop = 225; });
  await flowPage(page, 2, 3);
  await click(page, 'pageNext');
  await flowPage(page, 3, 3);
  assert.ok(await innerFrame.locator('#scroller').evaluate((el) => el.scrollTop >= 550));
});

test('142 段落の余白を維持して削除し、保存したスペースを再編集できる', async page => {
  const raw = html('<style>body{margin:24px}p{margin:16px 0 24px}#after::first-letter{color:red}#after::first-line{background-color:lime}</style>' +
    '<p id="before">前の段落</p>\n<p class="remove">取り除く段落</p>\n<p id="after">後の段落</p>');
  await loadPayload(page, 'flow-delete.html', raw);
  await field(page, 'zoomLevel').selectOption('0.75');
  const measure = () => deletionGeometry(page, ['body', '#before', '#after']);
  await page.keyboard.press('Delete');
  assert.equal(await source(page), raw);
  await clickPreviewPoint(page, '.remove', 0.75);
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), '取り除く段落'));
  const initial = await measure();
  await page.keyboard.press('Delete');
  await history(page, 1, 0);
  await selectedSpace(page, 1);
  assert.deepEqual(await measure(), initial);
  const deleted = await source(page);
  assert.doesNotMatch(deleted, /取り除く段落|class="remove"/);
  await click(page, 'undo');
  await history(page, 0, 1);
  assert.equal(await source(page), raw);
  await click(page, 'redo');
  await history(page, 1, 0);
  assert.equal(await source(page), deleted);
  const saved = await download(page, 'flow-delete_編集済.html');
  assert.equal(saved.toString(), deleted);
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'flow-reopened.html', saved)]);
  await field(page, 'zoomLevel').selectOption('0.75');
  await until(async () => assert.deepEqual(await measure(), initial));
  await click(page, 'spaceSelectNext');
  await selectedSpace(page, 1);
  await field(page, 'spaceHeight').fill('45');
  await click(page, 'spaceApply');
  await history(page, 1, 0);
  await selectedSpace(page, 1);
  assert.equal((await measure())[2][1] > initial[2][1], true);
  await click(page, 'spaceDelete');
  await history(page, 2, 0);
  assert.doesNotMatch(await source(page), /data-hpe-space/);
});

test('143 画像の削除ボタンとDeleteで行内・自由配置を処理する', async page => {
  const data = 'data:image/png;base64,' + (await fs.readFile(path.join(root, 'tests/field-test/replacement.png'))).toString('base64');
  const raw = html('<style>.slide{display:none;width:650px;height:400px;position:relative}.slide.on{display:block}' +
    '.absolute{position:absolute;left:260px;top:200px}</style>' +
    '<section class="slide on"><p>最初のページ</p></section><section class="slide"><p id="line">前' +
    '<img class="inline" src="' + data + '" width="48" height="36" style="margin:0 4px;vertical-align:middle">' +
    '<span id="after">後</span></p><img class="absolute" src="' + data + '" width="48" height="36"></section>');
  await loadPayload(page, 'image-delete.html', raw);
  await click(page, 'pageNext');
  await staticPage(page, 2, 2);
  const measure = () => deletionGeometry(page, ['.slide:nth-of-type(2)', '#line', '#after']);
  const before = await measure();
  await preview(page).locator('.inline').click();
  await until(async()=>{assert.equal(await field(page,'inspectorDelete').getAttribute('data-target'),'imageDelete');assert.equal(await field(page,'inspectorDelete').isEnabled(),true)});
  await field(page,'inspectorDelete').press('Enter');
  await history(page, 1, 0);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'inspectorHeading');
  await selectedSpace(page, 1);
  assert.deepEqual(await measure(), before);
  assert.equal((await source(page)).split(data).length - 1, 1);
  await preview(page).locator('.absolute').click();
  await until(async () => assert.equal(await field(page, 'imageDelete').isEnabled(), true));
  await page.keyboard.press('Delete');
  await history(page, 2, 0);
  await staticPage(page, 2, 2);
  assert.deepEqual(await measure(), before);
  assert.doesNotMatch(await source(page), /data:image\/png/);
  assert.equal(await preview(page).locator('[data-hpe-space="1"]').count(), 1);
  await click(page, 'undo');
  await history(page, 1, 1);
  await staticPage(page, 2, 2);
  assert.equal(await preview(page).locator('.absolute').count(), 1);
});

test('144 参照・段組み・CSSで配置や表示が変わる場合に削除を拒否する', async page => {
  const examples = [
    ['<p id="target">拒否する段落</p><a href="#target">参照</a>', /ID・参照/],
    ['<p>拒否する段落</p><script>document.querySelector("p")<\/script>', /JavaScript/],
    ['<div style="display:flex"><p>拒否する段落</p><p>隣</p></div>', /Flexbox/],
    ['<div style="display:grid"><p>拒否する段落</p><p>隣</p></div>', /Grid/],
    ['<style>'+qaFontCss+'p + #remaining{color:red}</style><p>拒否する段落</p><p id="remaining">隣</p>', /配置や表示/],
    ['<style>body{margin:0}p{margin:0;height:32px}p + #remaining::first-letter{color:red}</style>' +
     '<p>拒否する段落</p><div id="remaining">残す文章</div>', /配置や表示/],
    ['<style>body{margin:0}p{margin:0;height:32px}@media all{p + #remaining::first-line{background-color:lime}}</style>' +
     '<p>拒否する段落</p><div id="remaining">残す文章</div>', /配置や表示/],
    ['<style>body{margin:0}p{margin:0;height:32px}ul{contain:paint;margin:0;padding-left:40px}' +
     'p + ul li::marker{color:red}</style><p>拒否する段落</p><ul><li>残す項目</li></ul>', /配置や表示/],
    ['<style>p:has(+ #remaining){position:absolute;left:8px;top:16px;z-index:1}</style>' +
     '<p>拒否する段落</p><p id="remaining">隣</p>', /配置や表示/],
  ];
  for (const [i, [body, message]] of examples.entries()) {
    const raw = html(body);
    await loadPayload(page, 'blocked-delete-' + i + '.html', raw);
    await pick(page, 'p:first-of-type', '拒否する段落');
    await click(page, 'textDelete');
    await status(page, 'status', message);
    await history(page, 0, 0);
    assert.equal(await source(page), raw);
    assert.equal(await preview(page).getByText('拒否する段落').count(), 1);
  }
});

test('145 入力・IME・直接編集・処理中にはDeleteで選択要素を削除しない', async page => {
  const raw = html('<style>body{margin:0;width:600px;height:400px}p{margin:0;height:30px}</style>' +
    '<p class="first">編集中の文章</p><p class="second">次の文章</p>');
  await loadPayload(page, 'delete-guard.html', raw);
  await pick(page, '.first', '編集中の文章');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await page.keyboard.press('Home');
  await page.keyboard.press('Delete');
  assert.equal(await field(page, 'directTextValue').inputValue(), '集中の文章');
  assert.equal(await field(page, 'textDelete').isDisabled(), true);
  assert.equal(await source(page), raw);
  await field(page,'directTextValue').fill('編集中の文章');
  await field(page,'directTextValue').dispatchEvent('compositionstart');
  assert.equal(await field(page, 'textDelete').isDisabled(), true);
  assert.equal(await field(page, 'directTextApply').isDisabled(), true);
  await field(page,'directTextValue').dispatchEvent('compositionend');
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  await doubleClickText(page, '.first');
  await field(page, 'directTextDialog').waitFor();
  await page.keyboard.press('Delete');
  assert.equal(await source(page), raw);
  await click(page, 'directTextCancel');
  await field(page, 'directTextDialog').waitFor({ state: 'hidden' });
  await openDetails(page, 'codePanel');
  await field(page, 'code').fill(raw + '\n');
  await field(page, 'code').press('Delete');
  assert.equal(await field(page, 'textDelete').isDisabled(), true);
  assert.equal(await source(page), raw);
  await click(page, 'codeDiscard');
  await click(page, 'codeToggle');
  await pick(page, '.first', '編集中の文章');
  await chooseSpace(page);
  await dragPlacement(page, preview(page).locator('body'), 1, [100, 80], [140, 100]);
  await page.keyboard.press('Delete');
  assert.equal(await source(page), raw);
  assert.equal(await field(page, 'textDelete').isDisabled(), true);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await pick(page, '.first', '編集中の文章');
  await manualText(page, '編集を確定した文章');
  await history(page, 1, 0);
  await click(page, 'textDelete');
  await page.keyboard.down('Delete');
  try {
    await page.keyboard.down('Delete');
  } finally {
    await page.keyboard.up('Delete');
  }
  await history(page, 2, 0);
  assert.match(await source(page), /次の文章/);
});

test('146 現在倍率だけで一致する候補を拒否し、やり直し履歴を維持する', async page => {
  const raw = html('<style>#next{contain:paint}@media(max-width:1200px){.remove + #next::before{content:"確認用";color:red}}</style>' +
    '<p class="first">別の文章</p><p class="remove">取り除く段落</p><p id="next">後続要素</p>');
  await loadPayload(page, 'zoom-delete.html', raw);
  await field(page, 'zoomLevel').selectOption('0.5');
  await clickPreviewPoint(page, '.first', 0.5);
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), '別の文章'));
  await click(page, 'textDelete');
  await history(page, 1, 0);
  const deleted = await source(page);
  await click(page, 'undo');
  await history(page, 0, 1);
  await clickPreviewPoint(page, '.remove', 0.5);
  await until(async () => assert.equal(await page.evaluate(() => selected?.old ?? null), '取り除く段落'));
  assert.equal(await preview(page).locator('#next').evaluate(el => getComputedStyle(el, '::before').content), 'none');
  await click(page, 'textDelete');
  await status(page, 'status', /配置や表示/);
  await history(page, 0, 1);
  assert.equal(await source(page), raw);
  await click(page, 'redo');
  await history(page, 1, 0);
  assert.equal(await source(page), deleted);
});

test('147 先頭の段落を取り除いた後も既存のフロー型スペースを編集できる', async page => {
  const raw = html('<style>body{margin:0;width:640px;height:400px;overflow:hidden}p{margin:0;height:30px}</style>' +
    '<p class="anchor">先頭の文章</p><p id="next">後続の文章</p>');
  await loadPayload(page, 'space-anchor-deleted.html', raw);
  const body = preview(page).locator('body');
  await pick(page, '.anchor', '先頭の文章');
  await chooseSpace(page);
  await dragPlacement(page, body, 1, [100, 60], [170, 85]);
  await page.mouse.up();
  await selectedSpace(page, 1);
  const initial = await deletionGeometry(page, ['body', '#next']);
  await pick(page, '.anchor', '先頭の文章');
  await click(page, 'textDelete');
  await selectedSpace(page, 2);
  assert.deepEqual(await deletionGeometry(page, ['body', '#next']), initial);
  await click(page, 'spaceDelete');
  await history(page, 3, 0);
  await click(page, 'spaceSelectNext');
  await selectedSpace(page, 1);
  await field(page, 'spaceHeight').fill('50');
  await click(page, 'spaceApply');
  await history(page, 4, 0);
  await click(page, 'spaceDelete');
  await history(page, 5, 0);
  assert.equal(await source(page), raw.replace('<p class="anchor">先頭の文章</p>', ''));
});

test('148 削除で重なっていた装飾や疑似要素が露出する場合は中止する', async page => {
  const examples = [
    ['.decoration{background:lime}.remove{isolation:isolate}', false],
    ['.decoration::before{content:"";position:absolute;inset:0;background:lime;pointer-events:none}' +
     '.remove{position:absolute;top:0;left:0;z-index:1}', false],
    ['.decoration{top:140px;contain:paint}.decoration::before{content:"";position:absolute;inset:0;background:lime}', true],
  ];
  for (const [i, [css, allowed]] of examples.entries()) {
    const raw = html('<style>body{margin:0;position:relative;width:600px;height:400px}' +
      '.decoration{position:absolute;top:0;left:0;width:140px;height:50px}' +
      '.remove{width:140px;height:50px;margin:0;background:red}' + css + '</style>' +
      '<div class="decoration"></div><p class="remove">赤い段落</p>');
    await loadPayload(page, 'overlap-delete-' + i + '.html', raw);
    await pick(page, '.remove', '赤い段落');
    await click(page, 'textDelete');
    if (allowed) {
      await history(page, 1, 0);
      await selectedSpace(page, 1);
    } else {
      await status(page, 'status', /配置や表示/);
      await history(page, 0, 0);
      assert.equal(await source(page), raw);
      assert.equal(await preview(page).locator('.remove').textContent(), '赤い段落');
    }
  }
});

test('149 地の文に挟まれた置換スペースだけを削除して前後の文章を保持する', async page => {
  const data = 'data:image/png;base64,' + (await fs.readFile(path.join(root, 'tests/field-test/replacement.png'))).toString('base64');
  const image = '<img src="' + data + '" width="48" height="36">';
  const raw = html('<p id="line">前 &amp;' + image + ' 後 &lt;</p>');
  await loadPayload(page, 'inline-space-delete.html', raw);
  await preview(page).locator('img').click();
  await click(page, 'imageDelete');
  await history(page, 1, 0);
  await selectedSpace(page, 1);
  const withSpace = await source(page);
  await click(page, 'spaceDelete');
  await history(page, 2, 0);
  assert.equal(await source(page), raw.replace(image, ''));
  assert.equal(await preview(page).locator('#line').textContent(), '前 & 後 <');
  await click(page, 'undo');
  await history(page, 1, 1);
  assert.equal(await source(page), withSpace);
  await click(page, 'redo');
  await history(page, 2, 0);
  assert.equal(await source(page), raw.replace(image, ''));
});

test('150 自由配置要素の削除とUndo・Redoで前後のスクロール枠を維持する', async page => {
  const target = '<p class="remove">自由配置の段落</p>';
  const raw = html('<style>body{position:relative;min-height:400px}.scroll{width:180px;height:80px;overflow:auto}' +
    '.scroll div{height:400px}.remove{position:absolute;top:210px;left:300px;margin:0}</style>' +
    '<div class="scroll" id="before"><div>先行する枠</div></div>' + target +
    '<div class="scroll" id="after"><div>後続の枠</div></div>');
  await loadPayload(page, 'scroll-delete.html', raw);
  const scroll = async (id, top) => {
    await preview(page).locator('#' + id).evaluate((el, top) => { el.scrollTop = top; }, top);
    await until(async () => assert.ok(await page.evaluate(({ id, top }) =>
      previewScroll?.items.some(item => item.id === id && item.y === top), { id, top })));
  };
  const expectScroll = async (before, after) => {
    await until(async () => {
      assert.equal(await preview(page).locator('#before').evaluate(el => el.scrollTop), before);
      assert.equal(await preview(page).locator('#after').evaluate(el => el.scrollTop), after);
    });
  };
  await scroll('before', 50);
  await scroll('after', 140);
  await pick(page, '.remove', '自由配置の段落');
  await click(page, 'textDelete');
  await history(page, 1, 0);
  await expectScroll(50, 140);
  assert.equal(await source(page), raw.replace(target, ''));
  await scroll('after', 175);
  await click(page, 'undo');
  await history(page, 0, 1);
  await expectScroll(50, 175);
  assert.equal(await source(page), raw);
  await scroll('after', 195);
  await click(page, 'redo');
  await history(page, 1, 0);
  await expectScroll(50, 195);
  assert.equal(await source(page), raw.replace(target, ''));
});

test('151 SVGのはみ出す描画やリストのマーカーが露出する削除を拒否する', async page => {
  const cases = [
    '<svg width="20" height="60" style="position:absolute;top:0;left:0;overflow:visible">' +
     '<rect x="95" y="5" width="75" height="45" fill="lime"></rect></svg>',
    '<ol style="position:absolute;left:190px;top:0;margin:0;padding:0"><li class="marker"></li></ol>',
    '<svg width="20" height="60" style="position:absolute;top:0;left:0;overflow:hidden">' +
     '<rect x="95" y="5" width="75" height="45" fill="lime"></rect></svg>',
  ];
  for (const [i, decoration] of cases.entries()) {
    const raw = html('<style>body{margin:0;position:relative;width:600px;height:400px}' +
      '.remove{position:absolute;left:90px;top:0;z-index:1;width:94px;height:60px;margin:0;background:red}' +
      '.marker{height:45px;width:40px}.marker::marker{content:"MMMMMMMM";font:20px monospace;color:lime}' +
      '</style>' + decoration + '<p class="remove">赤い段落</p>');
    await loadPayload(page, 'delete-paint-' + i + '.html', raw);
    await pick(page, '.remove', '赤い段落');
    await click(page, 'textDelete');
    if (i === 2) {
      await history(page, 1, 0);
      assert.doesNotMatch(await source(page), /赤い段落/);
    } else {
      await status(page, 'status', /配置や表示/);
      await history(page, 0, 0);
      assert.equal(await source(page), raw);
    }
  }
});

test('152 既存の自由配置スペースの削除・Undo・Redoでスクロール位置を維持する', async page => {
  const space = await page.evaluate(() => createSpace(document, {
    mode: 'absolute', left: 300, top: 180, width: 60, height: 30,
  }).outerHTML);
  const raw = html('<style>body{margin:0;position:relative;width:600px;height:400px}' +
    '#scroller{width:180px;height:80px;overflow:auto}#scroller div{height:400px}</style>' +
    space + '<div id="scroller"><div>後続のスクロール枠</div></div>');
  await loadPayload(page, 'absolute-space-scroll.html', raw);
  const scroller = preview(page).locator('#scroller');
  await scroller.evaluate(el => { el.scrollTop = 140; });
  await until(async () => assert.ok(await page.evaluate(() =>
    previewScroll?.items.some(item => item.id === 'scroller' && item.y === 140))));
  await click(page, 'spaceSelectNext');
  await selectedSpace(page, 1);
  await click(page, 'spaceDelete');
  await history(page, 1, 0);
  assert.equal(await source(page), raw.replace(space, ''));
  const expectScroll = () => until(async () => assert.equal(await scroller.evaluate(el => el.scrollTop), 140));
  await expectScroll();
  await click(page, 'undo');
  await history(page, 0, 1);
  await expectScroll();
  await click(page, 'redo');
  await history(page, 1, 0);
  await expectScroll();
});

test('153 標準の箇条書きマーカーの露出を拒否し、安全なケースでは削除できる', async page => {
  const examples = [
    ['ul', '', false],
    ['ol', '', false],
    ['ul', 'li{list-style:none}', true],
    ['ul', 'li::marker{content:none}', true],
    ['ul', 'ul{position:absolute;top:150px;left:0;width:150px;contain:paint}', true],
  ];
  for (const [i, [tag, extra, allowed]] of examples.entries()) {
    const raw = html('<style>body{margin:0;position:relative;width:600px;height:400px}' +
      'ul,ol{margin:0;padding-left:40px}li{line-height:24px}' +
      '.remove{position:absolute;z-index:1;left:10px;top:0;width:26px;height:24px;margin:0;background:red;color:white;font-size:10px;line-height:24px}' +
      extra + '</style><' + tag + '><li>残す項目</li></' + tag + '><p class="remove">削除</p>');
    const name = 'native-marker-delete-' + i + '.html';
    // A successful deletion in the previous fixture leaves unsaved changes.
    if (i > 0 && examples[i - 1][2]) {
      await Promise.all([answer(page, true, /破棄/), loadPayload(page, name, raw)]);
    } else {
      await loadPayload(page, name, raw);
    }
    await pick(page, '.remove', '削除');
    await click(page, 'textDelete');
    if (allowed) {
      await history(page, 1, 0);
      assert.equal(await source(page), raw.replace('<p class="remove">削除</p>', ''));
    } else {
      await status(page, 'status', /配置や表示/);
      await history(page, 0, 0);
      assert.equal(await source(page), raw);
    }
  }
});

test('154 保存時だけ成立するCSSがある場合は削除を拒否する', async page => {
  const examples = [
    ['p + a[href]{color:red}', '<a href="#dest">残すリンク</a>', false],
    ['p + a:any-link{color:red}', '<a href="#dest">残すリンク</a>', false],
    ['p + a[href]{color:red}', '<a>残すリンク</a>', true],
    // Inert JSON is accepted by input validation but removed in the safe preview.
    // Unlike noscript, it reaches the deletion guard rather than failing to load.
    ['p + script + a{color:red}', '<script type="application/json">{}</script><a>残すリンク</a>', false],
    ['a{text-decoration:none}', '<a href="https://example.invalid/">残すリンク</a>', true],
    ['a{text-decoration:none}p + a[href]{color:red}', '<a href="https://example.invalid/">残すリンク</a>', false],
    ['a{text-decoration:none}p + a:any-link{color:red}', '<a href="https://example.invalid/">残すリンク</a>', false],
    ['', '<a href="https://example.invalid/">残すリンク</a>', false],
  ];
  for (const [i, [css, after, allowed]] of examples.entries()) {
    const raw = html('<style>body{margin:0}p{margin:0;height:32px}a{display:block;color:black}' +
      css + '</style><p class="remove">削除する段落</p>' + after + '<div id="dest">終点</div>');
    const name = 'sanitized-delete-' + i + '.html';
    // A successful deletion in the previous fixture leaves unsaved changes.
    if (i > 0 && examples[i - 1][2]) {
      await Promise.all([answer(page, true, /破棄/), loadPayload(page, name, raw)]);
    } else {
      await loadPayload(page, name, raw);
    }
    await pick(page, '.remove', '削除する段落');
    await click(page, 'textDelete');
    if (allowed) {
      await history(page, 1, 0);
      await selectedSpace(page, 1);
      assert.doesNotMatch(await source(page), /削除する段落/);
    } else {
      await status(page, 'status', /保存後の表示を確認できず/);
      await history(page, 0, 0);
      assert.equal(await source(page), raw);
    }
  }
});

// Find real pointer coordinates that Chrome maps to the requested caret.
async function formatBoundary(page, selector, nodeIndex, offset, inward=0) {
  const target=preview(page).locator(selector);
  await target.scrollIntoViewIfNeeded();
  const local=await target.evaluate((el,{nodeIndex,offset,inward})=>{
    const node=el.childNodes[nodeIndex],range=document.createRange();
    if(node?.nodeType!==3)throw Error('Expected a text node');
    range.setStart(node,offset);range.collapse(true);
    const rect=range.getBoundingClientRect(),y=(rect.top+rect.bottom)/2;
    // A drag that ends exactly on the edge of a line can collapse the native
    // selection on some platforms, so the end point prefers the inside of the
    // last selected character when one maps to the same boundary.
    const order=inward<0?[-1,-2,-3,0,1,2,3]:inward>0?[1,2,3,0,-1,-2,-3]:[0,1,-1,2,-2,3,-3];
    for(const dx of order){
      const x=rect.left+dx,caret=document.caretRangeFromPoint(x,y);
      if(caret?.startContainer===node&&caret.startOffset===offset)return {x,y};
    }
    throw Error('No pointer position for the requested text boundary');
  },{nodeIndex,offset,inward});
  return previewClientPoint(page,local);
}
async function dragFormatRange(page, start, end) {
  const a=await formatBoundary(page,...start);
  let b=await formatBoundary(page,...end);
  const forward=b.y>a.y+1||Math.abs(b.y-a.y)<=1&&b.x>a.x;
  b=await formatBoundary(page,...end,forward?-1:1);
  await page.mouse.move(a.x,a.y);
  await page.mouse.down();
  await page.mouse.move(b.x,b.y,{steps:8});
  await page.mouse.up();
}
const rangeButton=(page,property)=>field(page,'rangeFormat').locator('button[data-range-style="'+property+'"]');
async function expectRangeFormat(page,property,pressed){
  await until(async()=>{
    assert.equal(await field(page,'stylePanelLabel').innerText(),'選択文字の書式',await field(page,'status').innerText());
    assert.equal(await field(page,'backgroundLayout').isVisible(),false);
    assert.equal(await field(page,'borderLayout').isVisible(),false);
    assert.equal(await rangeButton(page,property).isEnabled(),true);
    assert.equal(await rangeButton(page,property).getAttribute('aria-pressed'),String(pressed));
  });
}

test('155 文字範囲の4種類の書式・履歴・保存と再読込',async page=>{
  const text='XX & 日本語 👩‍💻 YY';
  const raw=html('<style>'+qaFontCss+'p {font: 20px/1.5 QA}</style>'+
   '<p id="first">XX &amp; 日本語 👩‍💻 YY</p><p id="second">XX &amp; 日本語 👩‍💻 YY</p>'+
   '<script>document.body.dataset.rangeScript = "ran";</script>');
  await paste(page,raw);
  assert.equal(await preview(page).locator('body').getAttribute('data-range-script'),null);
  await dragFormatRange(page,['#second',0,3],['#second',0,text.indexOf(' YY')]);
  await expectRangeFormat(page,'font-weight',false);
  await field(page,'fontColor').fill('#113366');
  await field(page,'fontColor').dispatchEvent('compositionstart');
  assert.equal(await field(page,'fontColor').isEnabled(),true);
  assert.equal(await field(page,'fontColor').evaluate(el=>el===document.activeElement),true);
  assert.equal(await field(page,'styleApply').isEnabled(),false);
  assert.equal(await rangeButton(page,'font-weight').isEnabled(),false);
  assert.equal(await source(page),raw);
  await field(page,'fontColor').dispatchEvent('compositionend');
  assert.equal(await field(page,'styleApply').isEnabled(),true);
  await click(page,'styleClear');
  await rangeButton(page,'font-weight').click();
  await expectRangeFormat(page,'font-weight',true);
  await rangeButton(page,'font-style').click();
  await expectRangeFormat(page,'font-style',true);
  await rangeButton(page,'text-decoration-line').click();
  await expectRangeFormat(page,'text-decoration-line',true);
  await field(page,'fontColor').fill('#113366');
  await click(page,'styleClear');
  await history(page,3,0);
  await field(page,'fontColor').fill('#113366');
  await click(page,'styleApply');
  await history(page,4,0);
  await expectRangeFormat(page,'text-decoration-line',true);
  const decorated=await source(page);
  assert.ok(decorated.includes('<p id="first">XX &amp; 日本語 👩‍💻 YY</p>'));
  assert.ok(decorated.includes('<script>document.body.dataset.rangeScript = "ran";</script>'));
  assert.equal(await preview(page).locator('body').getAttribute('data-range-script'),null);
  assert.match(decorated,/<p id="second">XX <span style="[^"]+">&amp; 日本語 👩‍💻<\/span> YY<\/p>/u);
  assert.doesNotMatch(decorated,/data-hpe-|hpe-format-range/);
  assert.deepEqual(await preview(page).locator('#second > span').evaluate(el=>{
    const css=getComputedStyle(el);
    return [css.fontWeight,css.fontStyle,css.textDecorationLine,css.color];
  }),['700','italic','underline','rgb(17, 51, 102)']);
  await rangeButton(page,'text-decoration-line').click();
  await expectRangeFormat(page,'text-decoration-line',false);
  await history(page,5,0);
  await click(page,'undo');
  await until(async()=>assert.equal(await source(page),decorated));
  const undoState=await source(page);
  await click(page,'redo');
  await history(page,5,0);
  assert.notEqual(await source(page),undoState);
  const saved=await download(page,'pasted_編集済.html');
  assert.equal(saved.toString('utf8'),await source(page));
  page.once('dialog',dialog=>dialog.accept());
  await loadPayload(page,'format-saved.html',saved);
  await history(page,0,0);
  assert.equal(await preview(page).locator('#second > span').textContent(),'& 日本語 👩‍💻');

  const word='mmmmmmmm', tail=' tail';
  // Pick a width between the normal and bold advances for this browser/font.
  const {normal,bold}=await page.evaluate(({word,tail})=>{
    const ctx=document.createElement('canvas').getContext('2d');
    ctx.font='24px Arial';
    const normal=ctx.measureText(word+tail).width, tailWidth=ctx.measureText(tail).width;
    ctx.font='bold 24px Arial';
    return {normal,bold:ctx.measureText(word).width+tailWidth};
  },{word,tail});
  const width=Math.ceil((normal+bold)/2);
  assert.ok(normal<width&&width<bold,'Expected a width that wraps only when bold');
  const wrapping=html('<style>p{font:24px/32px Arial;margin:0}.wrap{width:'+width+
   'px}#clip-box{height:32px;overflow:hidden}#flow-box{margin-top:80px}</style>'+
   '<div class="wrap" id="clip-box"><p id="clip">'+word+tail+'</p></div>'+
   '<div class="wrap" id="flow-box"><p id="flow">'+word+tail+'</p></div>');
  await paste(page,wrapping);
  const paragraphHeight=selector=>preview(page).locator(selector).evaluate(el=>el.getBoundingClientRect().height);
  assert.equal(await paragraphHeight('#clip'),32);
  assert.equal(await paragraphHeight('#flow'),32);
  await dragFormatRange(page,['#clip',0,0],['#clip',0,word.length]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await status(page,'styleStatus',/配置を安全に維持できない/);
  await history(page,0,0);
  assert.equal(await source(page),wrapping);
  assert.equal(await paragraphHeight('#clip'),32);
  await dragFormatRange(page,['#flow',0,0],['#flow',0,word.length]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await expectRangeFormat(page,'font-weight',true);
  await history(page,1,0);
  assert.equal(await paragraphHeight('#flow'),64);
});

test('156 段落の再選択と既存書式・CSSで安全に変更できない範囲の拒否',async page=>{
  const raw=html('<style>p {font: 20px/1.5 monospace} #risk:has(span) {color: red} #under {text-decoration: underline}'+
   '#stroke span {-webkit-text-stroke: 1px red} #stroke-color {-webkit-text-stroke: 1px green}'+
   '#stroke-color span {-webkit-text-stroke-color: red} #indent:has(span) {text-indent: 30px}'+
   '#sizing,#offset {width:360px;position:relative} #sizing:has(span) {width:240px} #offset:has(span) {left:20px}</style>'+
   '<p id="mix"><strong id="keep">HEAD</strong>middle<em>tail</em></p>'+
   '<p id="risk">before risky after</p><p id="stroke">before words after</p>'+
   '<p id="stroke-color">before words after</p><p id="indent">before words after</p>'+
   '<p id="sizing">before words after</p><p id="offset">before words after</p>'+
   '<p id="under">before underline after</p>');
  await paste(page,raw);
  await dragFormatRange(page,['#keep',0,1],['#mix',1,3]);
  await status(page,'status',/同じひとまとまり/);
  assert.equal(await source(page),raw);
  await dragFormatRange(page,['#keep',0,1],['#keep',0,3]);
  await expectRangeFormat(page,'font-weight',true);
  await field(page,'fontColor').fill('#113366');
  await click(page,'styleApply');
  await expectRangeFormat(page,'font-weight',true);
  assert.match(await source(page),/<strong id="keep">H<span style="[^"]+">EA<\/span>D<\/strong>/);
  await dragFormatRange(page,['#mix',1,0],['#mix',1,6]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await expectRangeFormat(page,'font-weight',true);
  await openSelectionPath(page); await field(page,'selectionPath').getByRole('button',{name:'段落',exact:true}).click();
  await status(page,'stylePanelLabel',/^文字書式$/);
  await page.locator('#textAlignSeg button[data-value="center"]').click();
  await click(page,'styleApply');
  await history(page,3,0);
  assert.equal(await preview(page).locator('#mix').evaluate(el=>getComputedStyle(el).textAlign),'center');
  const beforeRejection=await source(page);
  await dragFormatRange(page,['#risk',0,7],['#risk',0,12]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await status(page,'styleStatus',/中止|適用できません/);
  await history(page,3,0);
  assert.equal(await source(page),beforeRejection);
  assert.equal(await preview(page).locator('#risk').evaluate(el=>getComputedStyle(el).color),'rgb(0, 0, 0)');
  for(const [selector,message] of [
    ['#stroke',/指定した書式を選択範囲だけに適用できません/],
    ['#stroke-color',/指定した書式を選択範囲だけに適用できません/],
    ['#indent',/選択していない部分の表示が変わる/],
    ['#sizing',/選択していない部分の表示が変わる/],
    ['#offset',/選択していない部分の表示が変わる/]
  ]){
    await dragFormatRange(page,[selector,0,7],[selector,0,12]);
    await expectRangeFormat(page,'font-weight',false);
    await rangeButton(page,'font-weight').click();
    await status(page,'styleStatus',message);
    await history(page,3,0);
    assert.equal(await source(page),beforeRejection);
    assert.equal(await preview(page).locator(selector+' span').count(),0);
  }
  assert.equal(await preview(page).locator('#indent').evaluate(el=>getComputedStyle(el).textIndent),'0px');
  await dragFormatRange(page,['#under',0,7],['#under',0,16]);
  await expectRangeFormat(page,'text-decoration-line',true);
  await rangeButton(page,'text-decoration-line').click();
  await status(page,'styleStatus',/適用できません/);
  await history(page,3,0);
  assert.equal(await source(page),beforeRejection);
  await doubleClickText(page,'#under');
  await until(async()=>assert.equal(await field(page,'directTextValue').inputValue(),'before underline after'));
  await click(page,'directTextCancel');
  const sourceMarkupCases=[
    ['p:has(span) + a[href] {color:red}','<a href="#dest">リンク</a><div id="dest">終点</div>'],
    ['p:has(span) + script + p {color:red}', '<script>void 0;</script><p>次の段落</p>']
  ];
  for(const [i,[css,after]] of sourceMarkupCases.entries()){
    const fixture=html('<style>p {font:20px monospace} '+css+'</style><p id="markup">before words after</p>'+after);
    if(i===0)await Promise.all([answer(page,true,/破棄/),paste(page,fixture)]);
    else await paste(page,fixture);
    await dragFormatRange(page,['#markup',0,7],['#markup',0,12]);
    await expectRangeFormat(page,'font-weight',false);
    await rangeButton(page,'font-weight').click();
    await status(page,'styleStatus',/保存後の表示を確認できず/);
    await history(page,0,0);
    assert.equal(await source(page),fixture);
    assert.equal(await preview(page).locator('#markup span').count(),0);
  }
  const slides=html('<style>.slide {display:none;width:680px;height:200px}.slide.on {display:block} p {font:20px monospace}'+
   '.slide:has(#first-page span) + .slide p {color:red}</style>'+
   '<section class="slide on"><p id="first-page">before words after</p></section>'+
   '<section class="slide"><p id="next-page">page two</p></section>');
  await paste(page,slides);
  await dragFormatRange(page,['#first-page',0,7],['#first-page',0,12]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await status(page,'styleStatus',/選択していない部分の表示が変わる/);
  await history(page,0,0);
  assert.equal(await source(page),slides);
  await click(page,'pageNext');
  await status(page,'pageNumber',/2 \/ 2/);
  assert.equal(await field(page,'rangeFormat').isVisible(),false);
  assert.equal(await preview(page).locator('#next-page').evaluate(el=>getComputedStyle(el).color),'rgb(0, 0, 0)');
  await dragFormatRange(page,['#next-page',0,5],['#next-page',0,8]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await expectRangeFormat(page,'font-weight',true);
  await history(page,1,0);
});

async function fullscreenState(page, active) {
  await until(async()=>assert.deepEqual(await page.evaluate(()=>[
    document.fullscreenElement?.id ?? null,
    document.activeElement.id
  ]),active?['stageWrap','fullscreenExit']:[null,'fullscreenOpen']));
}

async function assertSlideFitsFullscreen(page){
  const slide=preview(page).locator('section.slide:visible');
  await until(async()=>{
    // Map the local bounds through the CSS scale, including in a separate renderer.
    const rect=await slide.evaluate(el=>el.getBoundingClientRect().toJSON());
    const [view,start,end]=await Promise.all([
      field(page,'stage').boundingBox(),
      previewClientPoint(page,{x:rect.left,y:rect.top}),
      previewClientPoint(page,{x:rect.right,y:rect.bottom})
    ]);
    const detail=JSON.stringify({view,start,end,rect});
    assert.ok(Math.abs((end.x-start.x)/(end.y-start.y)-16/9)<.01,detail);
    assert.ok(start.x>=view.x-1&&start.y>=view.y-1,detail);
    assert.ok(end.x<=view.x+view.width+1&&end.y<=view.y+view.height+1,detail);
  });
}

test('157 全画面の静的ページ切替・等比表示・編集状態の復帰',async page=>{
  await page.setViewportSize({width:1093,height:700});
  const deck=staticDeck('<p id="p2">2枚目</p>','<style>html,body,p{margin:0}'+
    '.slide{display:none;width:1600px;height:900px;background:#def}.slide.on{display:block}'+
    '.slide p{width:max-content;font:20px sans-serif}</style>');
  await paste(page,deck);
  await staticPage(page,1,3);
  await field(page,'pageNext').press('Enter');
  await staticPage(page,2,3);
  await field(page,'zoomLevel').selectOption('1');
  await pick(page,'#p2','2枚目');
  await manualText(page,'編集後の2枚目');
  const edited=deck.replace('2枚目</p>','編集後の2枚目</p>');
  const srcdoc=await renderSource(page);
  await field(page,'zoomLevel').selectOption('0.5');
  await click(page,'codeToggle');
  await click(page,'fullscreenOpen');
  await fullscreenState(page,true);
  await staticPage(page,2,3);
  assert.equal(await field(page,'safe').isVisible(),false);
  assert.equal(await field(page,'trusted').isVisible(),false);
  await status(page,'referenceCaption',/参考表示/);
  await assertSlideFitsFullscreen(page);
  await until(async()=>assert.equal(await preview(page).locator('hpe-mark:visible').count(),0));
  await doubleClickText(page,'#p2');
  assert.equal(await field(page,'directTextDialog').isVisible(),false);
  await page.keyboard.press('ArrowRight');
  await staticPage(page,3,3);
  assert.equal(await field(page,'pageNext').isDisabled(),true);
  await click(page,'pagePrev');
  await staticPage(page,2,3);
  const textPoint=await directTextPoint(page,'#p2');
  await page.mouse.click(textPoint.x,textPoint.y);
  await page.keyboard.press('ArrowRight');
  await staticPage(page,3,3);
  await page.keyboard.press('Escape');
  await fullscreenState(page,false);
  await staticPage(page,3,3);
  assert.equal(await field(page,'zoomLevel').inputValue(),'0.5');
  assert.equal(await field(page,'codePanel').evaluate(el=>el.open),true);
  assert.equal(await field(page,'inspector').isVisible(),true);
  assert.equal(await field(page,'slideRail').isVisible(),true);
  assert.equal(await renderSource(page),srcdoc);
  assert.equal(await source(page),edited);
  await history(page,1,0);
  assert.deepEqual(await download(page,'pasted_編集済.html'),Buffer.from(edited));

  // When the fullscreen viewport hides the next page, leaving it must still
  // restore the current page and allow navigation at the editor's viewport.
  const responsive=deck.replace('</style>','@media (min-width:1000px){#deck > :last-child{visibility:hidden}}</style>');
  await Promise.all([answer(page,true,/原本との差分/),paste(page,responsive)]);
  await field(page,'zoomLevel').selectOption('1');
  // Start from page 2 without relying on pointer routing immediately after loading.
  await field(page,'pageNext').press('Enter');
  await staticPage(page,2,3);
  await click(page,'fullscreenOpen');
  await fullscreenState(page,true);
  await click(page,'pageNext');
  await status(page,'referenceNotice',/ページを切り替えられませんでした/);
  await staticPage(page,2,3);
  await click(page,'fullscreenExit');
  await fullscreenState(page,false);
  await staticPage(page,2,3);
  await field(page,'pageNext').press('Enter');
  await staticPage(page,3,3);
  assert.equal(await source(page),responsive);

  const reverse=deck.replace('</style>',
    '@media(max-width:999px){#deck > :last-child{visibility:hidden}}'+
    '@media(min-width:1000px){#deck > :nth-child(2){visibility:hidden}}</style>');
  await paste(page,reverse);
  await field(page,'zoomLevel').selectOption('1');
  await field(page,'pageNext').press('Enter');
  await staticPage(page,2,3);
  await click(page,'fullscreenOpen');
  await fullscreenState(page,true);
  await status(page,'referenceFitNotice',/現在のページを表示できません/);
  await field(page,'pageNext').press('Enter');
  await staticPage(page,3,3);
  assert.equal(await preview(page).locator('#p3').isVisible(),true);
  await click(page,'fullscreenExit');
  await fullscreenState(page,false);
  await staticPage(page,2,3);
  await status(page,'status',/編集画面で表示できないため、2ページ目に戻りました/);
  assert.equal(await preview(page).locator('#p2').isVisible(),true);
  assert.equal(await source(page),reverse);
  await history(page,0,0);

  const wide=deck.replace('width:1600px;height:900px','width:5120px;height:2880px')
    .replace('</style>','html,body{overflow:hidden}#deck > :nth-child(2){width:18000px;height:10125px}'+
      '#deck > :last-child{position:relative;left:10vw}</style>');
  await paste(page,wide);
  await field(page,'zoomLevel').selectOption('0.5');
  await click(page,'fullscreenOpen');
  await fullscreenState(page,true);
  await assertSlideFitsFullscreen(page);
  assert.ok(await page.evaluate(()=>referenceZoom<.25));
  await field(page,'pageNext').press('Enter');
  await staticPage(page,2,3);
  await status(page,'referenceFitNotice',/ページ全体を画面内に表示できません/);
  const dimensions=await field(page,'preview').evaluate(el=>[el.clientWidth,el.clientHeight]);
  assert.ok(dimensions.every(n=>n<=8192));
  assert.ok(dimensions[0]*dimensions[1]<=32*1024*1024);
  await field(page,'pageNext').press('Enter');
  await staticPage(page,3,3);
  await status(page,'referenceFitNotice',/資料のレイアウトにより、ページ全体が画面内に収まりません/);
  await click(page,'fullscreenExit');
  await fullscreenState(page,false);
  await staticPage(page,3,3);
  assert.equal(await field(page,'zoomLevel').inputValue(),'0.5');
  assert.equal(await source(page),wide);
  await history(page,0,0);
});

test('158 全画面の未反映入力保護・拒否時の復帰・スクロールとJSモード維持',async page=>{
  const raw=html('<p id="lead">先頭の文章</p><div style="height:3200px"></div><p id="end">末尾の文章</p>'+
    '<script>document.getElementById("end").textContent="JS実行中の文章"</script>');
  await paste(page,raw);
  await pick(page,'#lead','先頭の文章');
  await field(page,'fontSize').fill('24');
  await click(page,'fullscreenOpen');
  await status(page,'status',/入力を反映するか取り消してから/);
  assert.equal(await page.evaluate(()=>document.fullscreenElement),null);
  assert.equal(await field(page,'fontSize').inputValue(),'24');
  await click(page,'styleClear');

  const stageWrap=field(page,'stageWrap');
  await stageWrap.evaluate(el=>{el.requestFullscreen=()=>Promise.reject(new DOMException('denied','NotAllowedError'))});
  await click(page,'fullscreenOpen');
  await status(page,'status',/全画面プレビューを開始できません/);
  await fullscreenState(page,false);
  assert.equal(await page.evaluate(()=>selected?.old ?? null),'先頭の文章');
  await stageWrap.evaluate(el=>{delete el.requestFullscreen});

  const srcdoc=await renderSource(page);
  await click(page,'fullscreenOpen');
  await fullscreenState(page,true);
  assert.equal(await field(page,'pageNext').isVisible(),false);
  assert.equal(await field(page,'referenceJs').isVisible(),false);
  assert.equal(await preview(page).locator('#end').textContent(),'末尾の文章');
  const view=await field(page,'stage').boundingBox(),f=await frame(page);
  await page.mouse.move(view.x+view.width/2,view.y+view.height/2);
  await page.mouse.wheel(0,800);
  await until(async()=>assert.ok(await f.evaluate(()=>scrollY)>0));
  await page.evaluate(()=>document.exitFullscreen());
  await fullscreenState(page,false);
  assert.equal(await renderSource(page),srcdoc);
  assert.equal(await page.evaluate(()=>selected?.old ?? null),'先頭の文章');

  await Promise.all([answer(page,true,/信頼できる資料/),click(page,'trusted')]);
  await ready(page);
  await interaction(page,'operate');
  const trustedSrcdoc=await renderSource(page);
  await click(page,'fullscreenOpen');
  await fullscreenState(page,true);
  assert.equal(await field(page,'referenceJs').isVisible(),true);
  assert.equal(await preview(page).locator('#end').textContent(),'JS実行中の文章');
  assert.equal(await field(page,'pageNext').isVisible(),false);
  await click(page,'fullscreenExit');
  await fullscreenState(page,false);
  assert.equal(await field(page,'interactionOperate').getAttribute('aria-pressed'),'true');
  assert.equal(await renderSource(page),trustedSrcdoc);
  assert.equal(await source(page),raw);
  await history(page,0,0);
});

test('159 箇条書きの部分装飾・入れ子・マーカーの保護',async page=>{
  const raw=html('<style>'+qaFontCss+'li {font:20px/1.5 QA} #risk:has(span)::marker {color:red}'+
   '#counter span {counter-increment:list-item 5}</style>'+
   '<ul><li id="plain">before words after</li><li id="sibling">other item</li></ul>'+
   '<ol start="3"><li id="outer">outer words after<ul><li id="inner"><strong>HEAD</strong> tail</li></ul></li>'+
   '<li id="risk">before words after</li><li id="counter">before words after</li>'+
   '<li id="whole">whole item<ul><li id="child">nested item</li></ul></li></ol>');
  await paste(page,raw);
  await dragFormatRange(page,['#plain',0,7],['#sibling',0,3]);
  await status(page,'status',/同じひとまとまり/);
  await history(page,0,0);
  assert.equal(await source(page),raw);
  await dragFormatRange(page,['#plain',0,7],['#plain',0,12]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await expectRangeFormat(page,'font-weight',true);
  await rangeButton(page,'font-style').click();
  await expectRangeFormat(page,'font-style',true);
  await rangeButton(page,'text-decoration-line').click();
  await expectRangeFormat(page,'text-decoration-line',true);
  await field(page,'fontColor').fill('#113366');
  await click(page,'styleApply');
  await history(page,4,0);
  assert.deepEqual(await preview(page).locator('#plain > span').evaluate(el=>{
    const css=getComputedStyle(el);
    return [css.fontWeight,css.fontStyle,css.textDecorationLine,css.color];
  }),['700','italic','underline','rgb(17, 51, 102)']);
  await dragFormatRange(page,['#outer',0,6],['#outer',0,11]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await expectRangeFormat(page,'font-weight',true);
  await dragFormatRange(page,['#inner strong',0,1],['#inner strong',0,3]);
  await expectRangeFormat(page,'font-weight',true);
  await field(page,'fontColor').fill('#113366');
  await click(page,'styleApply');
  await history(page,6,0);
  const edited=await source(page);
  assert.match(edited,/<li id="plain">before <span style="[^"]+">words<\/span> after<\/li>/);
  assert.match(edited,/<ol start="3"><li id="outer">outer <span style="[^"]+">words<\/span> after<ul><li id="inner"><strong>H<span style="[^"]+">EA<\/span>D<\/strong> tail<\/li><\/ul><\/li>/);
  assert.ok(edited.includes('<li id="sibling">other item</li>'));
  assert.doesNotMatch(edited,/data-hpe-|hpe-format-range/);
  await click(page,'undo');
  await history(page,5,1);
  await click(page,'redo');
  await history(page,6,0);
  assert.equal(await source(page),edited);
  for(const [selector,message] of [['#risk',/選択していない部分の表示が変わる/],['#counter',/指定した書式を選択範囲だけに適用できません/]]){
    await dragFormatRange(page,[selector,0,7],[selector,0,12]);
    await expectRangeFormat(page,'font-weight',false);
    await rangeButton(page,'font-weight').click();
    await status(page,'styleStatus',message);
    await history(page,6,0);
    assert.equal(await source(page),edited);
    assert.equal(await preview(page).locator(selector+' span').count(),0);
  }
  const saved=await download(page,'pasted_編集済.html');
  assert.equal(saved.toString('utf8'),edited);
  page.once('dialog',dialog=>dialog.accept());
  await loadPayload(page,'list-format-saved.html',saved);
  await history(page,0,0);
  assert.equal(await preview(page).locator('#plain > span').textContent(),'words');
  assert.equal(await preview(page).locator('#inner strong > span').textContent(),'EA');
  assert.equal(await preview(page).locator('ol').getAttribute('start'),'3');
  // Wrapping all of the parent's own text must not remove its existing
  // whole-item selection path just because it also has a nested list.
  await dragFormatRange(page,['#whole',0,0],['#whole',0,'whole item'.length]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await expectRangeFormat(page,'font-weight',true);
  await history(page,1,0);
  assert.match(await source(page),/<li id="whole"><span style="[^"]+">whole item<\/span><ul><li id="child">nested item<\/li><\/ul><\/li>/);
  await openSelectionPath(page); await field(page,'selectionPath').getByRole('button',{name:'箇条書き',exact:true}).click();
  await status(page,'stylePanelLabel',/^文字書式$/);
  assert.equal(await preview(page).locator('#child').evaluate(el=>getComputedStyle(el).fontWeight),'400');
  await history(page,1,0);
});

clipboardTest('160 複数のフロー型ページで画像と段落後の空白を範囲指定できる', async page => {
  const raw = html('<style>body{margin:0}.page{box-sizing:border-box;width:640px;height:800px;margin:16px auto;padding:20px}' +
    'p{height:30px;margin:0}</style><section class="page" id="first"><p>1ページ目</p></section>' +
    '<section class="page" id="second"><p id="anchor">2ページ目</p><p>後続の段落</p></section>');
  await loadPayload(page, 'flow-placement.html', raw);
  const p = preview(page), first = p.locator('#first'), second = p.locator('#second');

  await choosePlacementImage(page, 40, 20);
  // Scroll while placement is armed. Both pages are visible at the start of the drag.
  const doc = await frame(page);
  const scrollTo = async y => {
    await doc.evaluate(y => window.scrollTo(0, y), y);
    await until(async () => assert.equal(await doc.evaluate(() => window.scrollY), y));
  };
  await scrollTo(600);
  for (const changeLayout of [() => scrollTo(560), () => page.setViewportSize({ width: 1440, height: 1120 })]) {
    await dragPlacement(page, second, 1, [120, 100], [320, 240]);
    await changeLayout();
    await status(page, 'status', /スライド内で画像を置く範囲/);
    await p.locator('hpe-image-placement').waitFor({ state: 'hidden' });
    await page.mouse.up();
    assert.equal(await source(page), raw);
    await history(page, 0, 0);
    await scrollTo(600);
  }
  await dragPlacement(page, second, 1, [120, 100], [320, 240]);
  await page.mouse.up();
  await insertedImage(page);
  await history(page, 1, 0);
  assert.equal(await second.locator(':scope > img').count(), 1);
  assert.equal(await first.locator('img').count(), 0);
  assert.equal(await (await frame(page)).evaluate(() => window.scrollY), 600);

  const space = '[data-hpe-space="1"]';

  await pick(page, '#anchor', '2ページ目');
  await chooseSpace(page);
  await first.click({ position: { x: 60, y: 660 } });
  await status(page, 'status', /選択した段落があるページ内で範囲を指定/);
  await history(page, 1, 0);
  await dragPlacement(page, second, 1, [120, 300], [220, 360]);
  await page.mouse.up();
  await selectedSpace(page, 1);
  assert.equal(await first.locator(space).count(), 0);
  await history(page, 2, 0);
  assert.deepEqual((await spaceRect(second.locator('#anchor + ' + space))).slice(2), [100, 60]);

  await copyImageToClipboard(page, 40, 20);
  await p.locator('html').click({ position: { x: 5, y: 140 } });
  await status(page, 'selKindText', /未選択/);
  await page.keyboard.press('Control+v');
  await status(page, 'status', /範囲をスライド上でドラッグ/);
  await dragPlacement(page, first, 1, [120, 660], [220, 720]);
  await page.mouse.up();
  await insertedImage(page);
  await history(page, 3, 0);
  assert.equal(await first.locator(':scope > img').count(), 1);
  assert.equal(await second.locator(':scope > img').count(), 1);
});

test('161 重なった非対応ページの背後への誤配置を防止する',async page=>{
  const raw=html('<style>body{margin:0}.page{box-sizing:border-box}'+
    '#back{width:640px;height:400px;padding:20px}'+
    '#front{position:absolute;left:120px;top:100px;width:200px;height:120px;transform:translateX(1px);background:#ddd;z-index:2}'+
    'p{height:30px;margin:0}</style>'+
    '<section class="page" id="back"><p id="anchor">背景ページ</p></section>'+
    '<section class="page" id="front"><p>前面ページ</p></section>');
  await loadPayload(page,'overlapping-placement.html',raw);
  const p=preview(page),back=p.locator('#back'),front=p.locator('#front');
  async function dragAcrossFront(){
    const points=await front.evaluate(el=>{
      const r=el.getBoundingClientRect(),a={x:r.left+20,y:r.top+45},b={x:r.left+100,y:r.top+80};
      if(document.elementFromPoint(a.x,a.y)?.closest('.page')!==el)throw Error('Expected front page at pointer');
      return [a,b];
    });
    const a=await previewClientPoint(page,points[0]),b=await previewClientPoint(page,points[1]);
    await page.mouse.move(a.x,a.y);await page.mouse.down();
    await page.mouse.move(b.x,b.y,{steps:4});await page.mouse.up();
  }
  await choosePlacementImage(page, 40, 20);
  await dragAcrossFront();
  await status(page,'status',/スライド内で画像を置く範囲/);
  await history(page,0,0);
  assert.equal(await source(page),raw);
  assert.equal(await p.locator('img').count(),0);
  await dragPlacement(page,back,1,[40,260],[140,320]);
  await page.mouse.up();
  await insertedImage(page);
  await history(page,1,0);
  assert.equal(await back.locator(':scope > img').count(),1);
  assert.equal(await front.locator('img').count(),0);
  const edited=await source(page);
  await pick(page,'#anchor','背景ページ');
  await chooseSpace(page);
  await dragAcrossFront();
  await status(page,'status',/選択した段落があるページ内で範囲を指定/);
  await history(page,1,0);
  assert.equal(await source(page),edited);
  await page.keyboard.press('Escape');
  await status(page,'status',/範囲指定を取り消しました/);
});

test('162 複数のフロー型ページで表示中のスペースを選び直して編集できる', async page => {
  const raw = html('<style>body{margin:0}.page{box-sizing:border-box;width:640px;height:800px;margin:16px auto;padding:20px}' +
    '#second{height:1050px}p{height:30px;margin:0}</style><section class="page" id="first" style="position:relative"><p>1ページ目</p>'+legacyAbsoluteSpace(120,660,100,60)+'</section>' +
    '<section class="page" id="second"><p id="anchor">2ページ目</p><p id="following">後続の段落</p></section>');
  await loadPayload(page, 'flow-space-edit.html', raw);
  const p = preview(page), first = p.locator('#first'), second = p.locator('#second');
  const space = '[data-hpe-space="1"]';
  const firstSpace = first.locator(space), secondSpace = second.locator(space);
  const scrollTo = async y => {
    const doc = await frame(page);
    await doc.evaluate(y => window.scrollTo(0, y), y);
    await until(async () => assert.equal(await doc.evaluate(() => window.scrollY), y));
  };
  const dimensions = () => p.locator('.page').evaluateAll(pages =>
    pages.map(el => [el.offsetWidth, el.offsetHeight]));
  const pageMarkup = id => page.evaluate(id => new DOMParser()
    .parseFromString(document.getElementById('source').textContent, 'text/html').getElementById(id).outerHTML, id);
  const followingGeometry = () => deletionGeometry(page, ['#following']);
  const originalDimensions = await dimensions();

  await scrollTo(600);
  assert.deepEqual((await spaceRect(firstSpace)).slice(2), [100, 60]);
  await history(page, 0, 0);
  await pick(page, '#anchor', '2ページ目');
  await chooseSpace(page);
  await dragPlacement(page, second, 1, [120, 300], [240, 370]);
  await page.mouse.up();
  await selectedSpace(page, 2);
  await history(page, 1, 0);

  // Keep the bottom of the first page visible, with its space above the viewport.
  await scrollTo(750);
  await pick(page, '#anchor', '2ページ目');
  assert.ok(await firstSpace.evaluate(el => el.getBoundingClientRect().bottom <= 0 &&
    el.parentElement.getBoundingClientRect().bottom > 0));
  const marks = p.locator('hpe-space-marks span');
  await showSpaceMarks(page);
  await until(async () => assert.equal(await marks.count(), 1));
  await click(page, 'spaceSelectNext');
  await status(page, 'spaceCurrent', /120 × 70 px/);

  await scrollTo(600);
  await until(async () => assert.equal(await marks.count(), 2));
  await click(page, 'spaceSelectNext');
  await status(page, 'spaceCurrent', /100 × 60 px/);
  const secondBefore = await pageMarkup('second'), followingBefore = await followingGeometry();
  const point = await beginResize(page, 'se', 1, 'hpe-space-resize');
  await page.mouse.move(point.x + 20, point.y + 10, { steps: 4 });
  await p.locator('hpe-space-resize [data-ghost]').waitFor({ state: 'visible' });
  await until(async () => assert.ok(await page.evaluate(() => resizePermit?.operation != null)));
  await page.mouse.up();
  await history(page, 2, 0);
  assert.deepEqual((await spaceRect(firstSpace)).slice(2), [120, 70]);
  assert.equal(await pageMarkup('second'), secondBefore);
  assert.deepEqual(await followingGeometry(), followingBefore);
  assert.deepEqual(await dimensions(), originalDimensions);

  const firstBefore = await pageMarkup('first'), beforeDelete = await source(page);
  await scrollTo(770);
  await click(page, 'spaceSelectNext');
  await until(async () => assert.equal(await page.evaluate(() => selected?.space?.mode), 'flow'));
  await click(page, 'spaceDelete');
  await history(page, 3, 0);
  assert.equal(await pageMarkup('first'), firstBefore);
  assert.equal(await secondSpace.count(), 0);
  assert.deepEqual(await dimensions(), originalDimensions);
  const afterDelete = await source(page);
  const noSpaces=/表示範囲内に空白がありません。/;
  const toggle=field(page,'spaceShowToggle');
  await scrollTo(770);
  await until(async()=>assert.equal(await marks.count(),0));
  await status(page,'status',/空白を削除しました。/);
  await scrollTo(600);
  await until(async()=>{
    assert.equal(await marks.count(),1);
    assert.doesNotMatch(await field(page,'status').innerText(),noSpaces);
  });
  await scrollTo(770);
  await status(page,'status',noSpaces);
  await toggle.click();
  await until(async()=>assert.doesNotMatch(await field(page,'status').innerText(),noSpaces));
  await toggle.click();
  await status(page,'status',noSpaces);
  await click(page,'spaceSelectNext');
  const selectionNotice=/表示範囲内に選択できる空白がありません。/;
  await status(page,'status',selectionNotice);
  await toggle.click();
  await status(page,'status',selectionNotice);
  await toggle.click();
  await status(page,'status',noSpaces);
  await click(page, 'undo');
  await history(page, 2, 1);
  assert.equal(await source(page), beforeDelete);
  assert.equal(await secondSpace.count(), 1);
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  await until(async()=>assert.equal(await marks.count(),1));
  await click(page, 'redo');
  await history(page, 3, 0);
  assert.equal(await source(page), afterDelete);
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  await until(async()=>assert.equal(await marks.count(),0));
  assert.equal(await secondSpace.count(), 0);
  await click(page, 'undo');
  await history(page, 2, 1);

  const saved = await download(page, 'flow-space-edit_編集済.html');
  assert.equal(saved.toString(), beforeDelete);
  await Promise.all([answer(page, true, /破棄/), loadPayload(page, 'flow-space-reopened.html', saved)]);
  await scrollTo(770);
  assert.equal(await field(page,'spaceShowToggle').getAttribute('aria-pressed'),'false');
  assert.equal(await marks.count(),0);
  await click(page, 'spaceSelectNext');
  await status(page, 'spaceCurrent', /120 × 70 px/);
  await field(page, 'spaceHeight').fill('80');
  await click(page, 'spaceApply');
  await history(page, 1, 0);
  assert.deepEqual((await spaceRect(secondSpace)).slice(2), [120, 80]);
  assert.deepEqual((await spaceRect(firstSpace)).slice(2), [120, 70]);
  assert.deepEqual(await dimensions(), originalDimensions);
});

test('163 選択文字のフォント・サイズ・背景色をまとめて反映して保存する',async page=>{
  const raw=html('<style>p,h2{font:20px/1.5 monospace}</style>'+
    '<h2 id="heading">before heading after</h2>'+
    '<p id="paragraph" style="background-color:#eef"><strong><em id="word" style="color:#123456">before A&amp;B after</em></strong></p>');
  await paste(page,raw);
  await dragFormatRange(page,['#word',0,7],['#word',0,10]);
  await expectRangeFormat(page,'font-weight',true);
  assert.equal(await field(page,'fontSize').getAttribute('placeholder'),'20');
  const font=field(page,'rangeFontFamily'),background=field(page,'rangeBgColor'),picker=field(page,'rangeBgColorPick');
  assert.equal(await font.inputValue(),'');
  await font.selectOption({label:'BIZ UDゴシック'});
  await field(page,'fontSize').fill('28');
  // Moving focus to the picker and an unconfirmed input keep the text range and draft intact.
  await field(page,'fontColor').focus();
  await page.keyboard.press('Tab');
  assert.equal(await picker.evaluate(el=>el===document.activeElement),true);
  await picker.evaluate(el=>{
    const before=el.value;
    el.value='#ffeeaa';
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.value=before;
  });
  assert.equal(await background.inputValue(),'');
  assert.equal(await source(page),raw);
  await picker.fill('#ffeeaa');
  assert.equal(await background.inputValue(),'#ffeeaa');
  await background.focus();
  await background.dispatchEvent('compositionstart');
  assert.equal(await field(page,'styleApply').isEnabled(),false);
  assert.equal(await rangeButton(page,'line-through').isEnabled(),false);
  assert.equal(await background.isEnabled(),true);
  await background.dispatchEvent('compositionend');
  await click(page,'styleApply');
  await history(page,1,0);
  await expectRangeFormat(page,'font-style',true);
  assert.equal(await field(page,'fontSize').getAttribute('placeholder'),'28');
  const first=await source(page);
  assert.match(first,/<em id="word" style="color:#123456">before <span style="[^"]+">A&amp;B<\/span> after<\/em>/);
  const colorsAndFont=()=>preview(page).locator('#word > span').evaluate(el=>{
    const css=getComputedStyle(el);
    return {font:css.fontFamily,style:css.fontStyle,weight:css.fontWeight,size:css.fontSize,
      color:css.color,background:css.backgroundColor,paragraph:getComputedStyle(el.closest('p')).backgroundColor};
  });
  const appearance=await colorsAndFont();
  assert.match(appearance.font,/BIZ UDGothic.*Yu Gothic.*Meiryo.*sans-serif/);
  assert.deepEqual(appearance,{font:appearance.font,style:'italic',weight:'700',size:'28px',
    color:'rgb(18, 52, 86)',background:'rgb(255, 238, 170)',paragraph:'rgb(238, 238, 255)'});
  await field(page,'fontSize').fill('28');
  await click(page,'styleApply');
  await status(page,'styleStatus',/現在の値と同じ/);
  await history(page,1,0);
  assert.equal(await source(page),first);
  await click(page,'undo');
  await history(page,0,1);
  assert.equal(await source(page),raw);
  await click(page,'redo');
  await history(page,1,0);
  assert.equal(await source(page),first);
  await dragFormatRange(page,['#heading',0,7],['#heading',0,14]);
  await expectRangeFormat(page,'line-through',false);
  await font.selectOption({label:'Times New Roman'});
  await field(page,'fontSize').fill('23.5');
  await field(page,'fontColor').fill('#112233');
  await background.fill('#eeffcc');
  await click(page,'styleApply');
  await history(page,2,0);
  await rangeButton(page,'line-through').click();
  await expectRangeFormat(page,'line-through',true);
  await history(page,3,0);
  assert.equal(await preview(page).locator('#heading span').count(),1);
  assert.deepEqual(await preview(page).locator('#heading > span').evaluate(el=>{
    const css=getComputedStyle(el);return [css.textDecorationLine,css.fontSize,css.color,css.backgroundColor];
  }),['line-through','23.5px','rgb(17, 34, 51)','rgb(238, 255, 204)']);
  const edited=await source(page);
  assert.doesNotMatch(edited,/data-hpe-|hpe-format-range|@font-face/);
  const saved=await download(page,'pasted_編集済.html');
  assert.equal(saved.toString('utf8'),edited);
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'range-font-saved.html',saved)]);
  await history(page,0,0);
  assert.deepEqual(await colorsAndFont(),appearance);
  assert.equal(await preview(page).locator('#heading > span').textContent(),'heading');
});

test('164 箇条書きの下線と取り消し線を独立して切り替える',async page=>{
  const raw=html('<style>p,li{font:20px/1.5 monospace}#inherited{text-decoration:underline line-through}'+
    '#item::marker{color:#345}</style>'+
    '<ol start="4"><li id="item">before words after</li><li>next item</li></ol>'+
    '<p id="inherited">before words after</p>');
  await paste(page,raw);
  const marker=()=>preview(page).locator('#item').evaluate(el=>{
    const css=getComputedStyle(el,'::marker');return [css.content,css.color,css.fontSize];
  });
  const originalMarker=await marker();
  const underline='text-decoration-line',strike='line-through';
  await dragFormatRange(page,['#item',0,7],['#item',0,12]);
  await expectRangeFormat(page,strike,false);
  await field(page,'rangeBgColor').fill('#ffdd99');
  await rangeButton(page,strike).click();
  await expectRangeFormat(page,strike,true);
  assert.equal(await field(page,'rangeBgColor').inputValue(),'#ffdd99');
  assert.doesNotMatch(await source(page),/background-color/);
  await click(page,'styleClear');
  await rangeButton(page,underline).click();
  await expectRangeFormat(page,underline,true);
  await expectRangeFormat(page,strike,true);
  const both=await source(page);
  await rangeButton(page,underline).click();
  await expectRangeFormat(page,underline,false);
  await expectRangeFormat(page,strike,true);
  await rangeButton(page,underline).click();
  await expectRangeFormat(page,underline,true);
  await rangeButton(page,strike).click();
  await expectRangeFormat(page,strike,false);
  await expectRangeFormat(page,underline,true);
  await history(page,5,0);
  const onlyUnderline=await source(page);
  assert.match(onlyUnderline,/<ol start="4"><li id="item">before <span style="text-decoration-line: underline;">words<\/span> after<\/li><li>next item<\/li><\/ol>/);
  assert.deepEqual(await marker(),originalMarker);
  await click(page,'undo');
  await history(page,4,1);
  assert.equal(await source(page),both);
  await click(page,'redo');
  await history(page,5,0);
  assert.equal(await source(page),onlyUnderline);
  await dragFormatRange(page,['#inherited',0,7],['#inherited',0,12]);
  for(const property of [underline,strike]){
    await expectRangeFormat(page,property,true);
    await rangeButton(page,property).click();
    await status(page,'styleStatus',/適用できません/);
    await history(page,5,0);
    assert.equal(await source(page),onlyUnderline);
  }
});

test('165 部分装飾の折り返し・はみ出し・選択変更時の入力保護',async page=>{
  const raw=html('<style>'+qaFontCss+'.slide{display:none;width:720px;height:420px}.slide.on{display:block}'+
    'p{font:12px/30px QA;margin:0;width:210px}.sample{margin:0 0 25px}'+
    '#clipped{height:30px;overflow:hidden}#shared{position:relative;height:90px}'+
    '#overlaps{height:90px}#overlay{position:absolute;top:28px;left:150px;width:55px;height:15px;background:#ddd}'+
    '#push-box{height:100px;overflow:hidden}#footer{height:46px}</style>'+
    '<section class="slide on"><div id="clipped" class="sample"><p id="clip">before words end</p></div>'+
    '<div id="shared" class="sample"><p id="overlaps">before words end</p><div id="overlay"></div></div>'+
    '<div id="push-box" class="sample"><p id="pusher">before words end</p><p id="footer">Footer</p></div>'+
    '<p id="flow">before words end</p></section>'+
    '<section class="slide"><p id="next">other words here</p></section>');
  await paste(page,raw);
  await staticPage(page,1,2);
  for(const selector of ['#clip','#overlaps','#pusher']){
    await dragFormatRange(page,[selector,0,7],[selector,0,12]);
    await expectRangeFormat(page,'line-through',false);
    await field(page,'fontSize').fill('301');
    await field(page,'rangeBgColor').fill('#ffeedd');
    await click(page,'styleApply');
    await status(page,'styleStatus',/範囲外/);
    assert.equal(await source(page),raw);
    await field(page,'fontSize').fill('38');
    await click(page,'styleApply');
    await status(page,'styleStatus',/配置を安全に維持できない/);
    assert.equal(await source(page),raw);
    assert.equal(await field(page,'rangeBgColor').inputValue(),'#ffeedd');
    assert.equal(await preview(page).locator(selector+' span').count(),0);
    await click(page,'styleClear');
    await history(page,0,0);
  }
  const flow=preview(page).locator('#flow');
  const height=()=>flow.evaluate(el=>el.getBoundingClientRect().height);
  const before=await height();
  await dragFormatRange(page,['#flow',0,7],['#flow',0,12]);
  await expectRangeFormat(page,'line-through',false);
  await field(page,'fontSize').fill('38');
  await click(page,'styleApply');
  await history(page,1,0);
  assert.ok(await height()>before);
  assert.equal(await flow.locator('span').textContent(),'words');
  const edited=await source(page);
  await field(page,'rangeFontFamily').selectOption({label:'Arial'});
  await Promise.all([answer(page,true,/まだ反映していない/),click(page,'pageNext')]);
  await staticPage(page,2,2);
  assert.equal(await field(page,'rangeFormat').isVisible(),false);
  await dragFormatRange(page,['#next',0,6],['#next',0,11]);
  await expectRangeFormat(page,'line-through',false);
  assert.equal(await field(page,'rangeFontFamily').inputValue(),'');
  assert.equal(await field(page,'styleApply').isEnabled(),false);
  assert.equal(await source(page),edited);
  await history(page,1,0);
});

const moveHandle=(page,tag)=>preview(page).locator(tag+' button[data-axis="move"]');
async function dragMove(page,target,tag,zoom,dx,dy){
  const start=await beginResize(page,'move',zoom,tag,target);
  await until(async()=>assert.equal(await page.evaluate(()=>resizePermit?.axis),'move'));
  await page.mouse.move(start.x+dx*zoom,start.y+dy*zoom,{steps:6});
}
const moveBounds=locator=>locator.evaluate(el=>{
  const {left,top,width,height}=el.getBoundingClientRect();
  return [left,top,width,height];
});
async function assertMoved(locator,before,dx,dy,zoom=1){
  const expected=[before[0]+dx,before[1]+dy,before[2],before[3]],actual=await moveBounds(locator);
  assert.ok(actual.every((n,i)=>Math.abs(n-expected[i])<=1/zoom),JSON.stringify({actual,expected,zoom}));
}

test('166 範囲を指定したテキストの配置・移動・編集と保存',async page=>{
  const css='<style>'+qaFontCss+'.slide{display:none;width:680px;height:430px;padding:12px;border:4px solid #def;box-sizing:border-box;overflow:hidden}'+
    '.slide.on{display:block}p{margin:0;font:20px/1.4 QA}</style>';
  const raw=staticDeck('<p id="keep">既存の文章</p>',css);
  await loadPayload(page,'text-placement.html',raw);
  await staticPage(page,1,3);
  await click(page,'pageNext');
  await staticPage(page,2,3);
  await field(page,'zoomLevel').selectOption('0.5');
  const boxSelector='#deck section:nth-of-type(2) p:not(#keep)';
  const p=preview(page),slide=p.locator('.slide').nth(1),box=p.locator(boxSelector);
  const keep=await moveBounds(p.locator('#keep'));
  const draw=async (end)=>{
    await click(page,'textPlacementPick');
    await status(page,'status',/テキストボックスの範囲/);
    await p.locator('hpe-image-placement').waitFor({state:'attached'});
    await dragPlacement(page,slide,0.5,[200,80],end);
    await page.mouse.up();
    await status(page,'paragraphTitle',/テキストボックス/);
  };
  await draw([420,100]);
  await field(page,'paragraphValue').fill('高さを超える\n二行目');
  await click(page,'paragraphAdd');
  await status(page,'paragraphError',/テキストが枠に収まりません/);
  assert.equal(await field(page,'paragraphValue').inputValue(),'高さを超える\n二行目');
  assert.equal(await source(page),raw);
  await click(page,'paragraphCancel');
  await history(page,0,0);

  const value='先頭 & <確認>\n二行目';
  await draw([420,170]);
  await field(page,'paragraphValue').fill(value);
  await click(page,'paragraphAdd');
  await status(page,'status',/テキストボックスを配置しました/);
  await history(page,1,0);
  assert.equal(await box.textContent(),value);
  assert.equal(await box.evaluate(el=>getComputedStyle(el).whiteSpace),'pre-wrap');
  assert.deepEqual(await moveBounds(p.locator('#keep')),keep);
  const inserted=await source(page),initial=await moveBounds(box);
  assert.match(inserted,/先頭 &amp; &lt;確認&gt;\n二行目/);
  assert.equal(await p.locator('.slide').nth(0).locator('p').count(),1);
  await dragMove(page,box,'hpe-text-move',0.5,70,60);
  await page.mouse.up();
  await status(page,'status',/テキストボックスを移動しました/);
  await history(page,2,0);
  await assertMoved(box,initial,70,60,0.5);
  assert.equal(await page.evaluate(()=>selected?.old ?? null),value);
  const moved=await source(page);
  await click(page,'undo');
  await staticPage(page,2,3);
  assert.equal(await source(page),inserted);
  await history(page,1,1);
  await click(page,'redo');
  await staticPage(page,2,3);
  assert.equal(await source(page),moved);
  await clickPreviewPoint(page,boxSelector,0.5);
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.old),value));
  await manualText(page,'済');
  await history(page,3,0);
  assert.equal(await box.textContent(),'済');
  const committed=await source(page);
  await doubleClickText(page,boxSelector);
  await field(page,'directTextValue').fill('長い文章\n'.repeat(8)+'末尾');
  await click(page,'directTextApply');
  await status(page,'directTextError',/テキストが枠に収まりません/);
  assert.match(await field(page,'directTextValue').inputValue(),/末尾/);
  assert.equal(await page.evaluate(()=>selected?.old ?? null),'済');
  assert.equal(await box.textContent(),'済');
  await click(page,'directTextCancel');
  await history(page,3,0);
  assert.equal(await source(page),committed);
  assert.equal(await box.textContent(),'済');
  assert.equal(await field(page,'copyCode').isEnabled(),true);

  const fontSize=await box.evaluate(el=>getComputedStyle(el).fontSize);
  await field(page,'fontSize').fill('240');
  await click(page,'styleApply');
  await status(page,'styleStatus',/文字が枠に収まりません/);
  assert.equal(await field(page,'fontSize').inputValue(),'240');
  assert.equal(await box.evaluate(el=>getComputedStyle(el).fontSize),fontSize);
  assert.equal(await source(page),committed);
  await field(page,'fontSize').fill('18');
  await click(page,'styleApply');
  await status(page,'styleStatus',/デザインを反映しました/);
  assert.equal(await box.evaluate(el=>getComputedStyle(el).fontSize),'18px');
  await history(page,4,0);
  const saved=await download(page,'text-placement_編集済.html');
  assert.equal(saved.toString('utf8'),await source(page));
  assert.doesNotMatch(saved.toString('utf8'),/data-hpe-|hpe-text-move/);
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'text-reopened.html',saved)]);
  await staticPage(page,1,3);
  assert.equal(await source(page),saved.toString('utf8'));
  await history(page,0,0);
  await click(page,'pageNext');
  await staticPage(page,2,3);
  await assertMoved(box,initial,70,60,0.5);
  await clickPreviewPoint(page,boxSelector,Number(await field(page,'zoomLevel').inputValue()));
  await moveHandle(page,'hpe-text-move').waitFor({state:'visible'});
  await doubleClickText(page,boxSelector);
  await until(async()=>assert.equal(await field(page,'directTextValue').inputValue(),'済'));
  await click(page,'directTextCancel');
});

test('167 範囲指定で挿入した画像と元からある自由配置画像を移動する',async page=>{
  const png=await imageData(page,'image/png',40,20);
  const css='<style>.slide{display:none;position:relative;width:650px;height:400px;overflow:hidden}.slide.on{display:block}'+
    '#existing{position:absolute;left:420px;top:65px;width:100px;height:50px;border:4px solid navy;overflow:hidden}p{margin:0}</style>';
  const raw=staticDeck('<p id="keep">変えない本文</p><img id="existing" src="'+png+'" alt="元の画像">',css);
  await paste(page,raw);
  await staticPage(page,1,3);
  await click(page,'pageNext');
  await staticPage(page,2,3);
  const p=preview(page),slide=p.locator('.slide').nth(1),existing=p.locator('#existing'),added=slide.locator('img:not(#existing)');
  const keep=await moveBounds(p.locator('#keep'));
  const beforeExisting=await moveBounds(existing);
  await choosePlacementImage(page,40,20);
  await dragPlacement(page,slide,1,[150,100],[310,200]);
  await page.mouse.up();
  await insertedImage(page);
  const beforeAdded=await moveBounds(added);
  const inserted=await source(page),addedSrc=await added.getAttribute('src');
  await dragMove(page,added,'hpe-image-resize',1,35,50);
  await page.mouse.up();
  await status(page,'status',/画像を移動しました/);
  await history(page,2,0);
  await assertMoved(added,beforeAdded,35,50);
  assert.equal(await added.getAttribute('src'),addedSrc);
  assert.deepEqual(await moveBounds(existing),beforeExisting);
  await p.locator('hpe-image-resize button[data-axis="both"]').waitFor({state:'visible'});
  await existing.click({position:{x:50,y:25}});
  await dragMove(page,existing,'hpe-image-resize',1,40,38);
  await page.mouse.up();
  await status(page,'status',/画像を移動しました/);
  await history(page,3,0);
  await assertMoved(existing,beforeExisting,40,38);
  assert.equal(await existing.getAttribute('src'),png);
  assert.equal(await existing.getAttribute('alt'),'元の画像');
  assert.deepEqual(await moveBounds(p.locator('#keep')),keep);
  await click(page,'undo');
  await staticPage(page,2,3);
  assert.deepEqual(await moveBounds(existing),beforeExisting);
  await click(page,'undo');
  await staticPage(page,2,3);
  assert.equal(await source(page),inserted);
  assert.deepEqual(await moveBounds(added),beforeAdded);
  await history(page,1,2);
});

test('168 別ページ・重なり・位置を上書きするCSSで移動を取り消す',async page=>{
  const png=await imageData(page,'image/png',60,30);
  const raw=html('<style>.page{position:relative;width:640px;height:350px;margin:12px;overflow:hidden}'+
    '#target,#fixed{position:absolute;width:80px;height:40px}#target{left:150px;top:100px}#fixed{left:430px!important;top:240px}'+
    '#blocker{position:absolute;left:310px;top:124px;font:22px monospace;margin:0}</style>'+
    '<div class="page" id="first"><img id="flow" src="'+png+'"><img id="target" src="'+png+'">'+
    '<img id="fixed" src="'+png+'"><p id="blocker">Blocked here</p></div>'+
    '<div class="page" id="second"><p>別ページ</p></div>');
  await paste(page,raw);
  const p=preview(page),image=p.locator('#target');
  await p.locator('#flow').click();
  assert.equal(await field(page,'moveStatus').isVisible(),false);
  assert.equal(await moveHandle(page,'hpe-image-resize').isVisible(),false);
  await image.click({position:{x:50,y:20}});
  const before=await moveBounds(image);
  await dragMove(page,image,'hpe-image-resize',1,160,20);
  await page.mouse.up();
  await status(page,'status',/重なるため/);
  await dragMove(page,image,'hpe-image-resize',1,0,360);
  await page.mouse.up();
  await status(page,'status',/同じページの表示範囲/);
  await dragMove(page,image,'hpe-image-resize',1,40,35);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await dragMove(page,image,'hpe-image-resize',1,2,1);
  await page.mouse.up();
  assert.deepEqual(await moveBounds(image),before);
  assert.equal(await source(page),raw);
  await history(page,0,0);

  const fixed=p.locator('#fixed'),fixedBounds=await moveBounds(fixed);
  await fixed.click({position:{x:50,y:20}});
  await dragMove(page,fixed,'hpe-image-resize',1,-60,0);
  await page.mouse.up();
  await status(page,'status',/寸法を保てないため、移動を中止/);
  assert.deepEqual(await moveBounds(fixed),fixedBounds);
  assert.equal(await source(page),raw);
  await history(page,0,0);
});

test('169 疑似要素の描画範囲を確認できないページでは画像を移動しない',async page=>{
  const png=await imageData(page,'image/png',60,30);
  const css='<style>.slide{display:none;position:relative;width:640px;height:350px;overflow:hidden}.slide.on{display:block}'+
    '#target{position:absolute;left:100px;top:100px;width:80px;height:40px}'+
    '#decoration::before{content:"";position:absolute;left:260px;top:120px;width:80px;height:40px;background:navy;pointer-events:none}'+
    '.hidden{display:none}</style>';
  const raw=staticDeck('<img id="target" src="'+png+'"><span id="decoration"></span>',css);
  await paste(page,raw);
  await staticPage(page,1,3);
  await click(page,'pageNext');
  await staticPage(page,2,3);
  const image=preview(page).locator('#target'),before=await moveBounds(image);
  await image.click();
  const start=await beginResize(page,'move',1,'hpe-image-resize',image);
  await status(page,'moveStatus',/疑似要素の表示範囲/);
  await page.mouse.move(start.x+160,start.y+20,{steps:6});
  await page.mouse.up();
  await status(page,'moveStatus',/疑似要素の表示範囲/);
  assert.equal(await moveHandle(page,'hpe-image-resize').isVisible(),true);
  assert.equal(await source(page),raw);
  assert.deepEqual(await moveBounds(image),before);
  await history(page,0,0);

  await paste(page,raw.replace('id="decoration"','id="decoration" class="hidden"'));
  await staticPage(page,1,3);
  await click(page,'pageNext');
  await staticPage(page,2,3);
  await image.click();
  await dragMove(page,image,'hpe-image-resize',1,160,20);
  await page.mouse.up();
  await status(page,'status',/画像を移動しました/);
  await assertMoved(image,before,160,20);
  await history(page,1,0);
});

test('170 枠線付きテキストを移動し、CSSトランジションで収まりを測れない変更は取り消す',async page=>{
  const raw=html('<style>'+qaFontCss+'.page{position:relative;width:500px;height:300px}'+
    '#box{transition:font-size 2s;border:3px solid navy;overflow:hidden}</style><div class="page"><p id="box" '+
    'style="position:absolute;left:56px;top:56px;width:120px;height:50px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:20px">Text</p></div>');
  await paste(page,raw);
  const box=preview(page).locator('#box');
  await doubleClickText(page,'#box');
  await click(page,'directTextCancel');
  await field(page,'fontSize').fill('120');
  await click(page,'styleApply');
  await status(page,'styleStatus',/アニメーションで文字の収まりを確認できない/);
  assert.equal(await box.evaluate(el=>getComputedStyle(el).fontSize),'20px');
  assert.equal(await source(page),raw);
  await click(page,'styleClear');
  await history(page,0,0);
  const before=await moveBounds(box);
  await dragMove(page,box,'hpe-text-move',1,120,35);
  await page.mouse.up();
  await status(page,'status',/テキストボックスを移動しました/);
  await assertMoved(box,before,120,35);
  assert.equal(await box.evaluate(el=>getComputedStyle(el).borderTopWidth),'3px');
  await history(page,1,0);
});

const deletionSlideCss='<style>body,p,h1{margin:0}.slide{display:none;width:640px;height:240px}.slide.on{display:block}</style>';
const deletionSlide=(id,active=false,body='')=>'<SECTION id="'+id+'" CLASS='+ (active?'"slide on"':'slide')+
 '><h1>共通の見出し</h1><p>'+id+'</p>'+body+'</SECTION>';
function deletionDeck(slides,common='',css=''){
  return '<!DOCTYPE html>\r\n<html lang="ja"><head><meta charset="utf-8">'+deletionSlideCss+css+
   '</head><body><header id="common">共通領域</header><main>\r\n'+slides.join('\r\n')+
   '\r\n</main>'+common+'</body></html>\r\n';
}
async function confirmSlideDeletion(page,index,count) {
  await click(page,'pageDelete');
  await status(page,'pageDeletePrompt',new RegExp(index+' / '+count+'ページ「共通の見出し」'));
  await click(page,'pageDeleteConfirm');
}
async function deletedSlideShown(page,index,ids){
  await staticPage(page,index,ids.length);
  assert.deepEqual(await preview(page).locator('section.slide').evaluateAll(slides=>slides.map(slide=>slide.id)),ids);
  assert.equal(await page.locator('#slideList button[aria-current="page"]').getAttribute('data-index'),String(index-1));
  assert.equal(await page.locator('#slideList button').count(),ids.length);
  assert.equal(await field(page,'pagePrev').isDisabled(),index===1);
  assert.equal(await field(page,'pageNext').isDisabled(),index===ids.length);
}

test('171 静的ページの削除・初期表示・履歴と1枚の再読み込み',async (page,tmp)=>{
  const first=deletionSlide('first',true),middle=deletionSlide('middle',false,
    '<!-- </section> --><section><p>入れ子の節</p></section><script type="application/json">{"tag":"</SECTION>"}</script>');
  const last=deletionSlide('last');
  const raw=deletionDeck([first,middle,last],'<a href="#first">残すリンク</a>');
  await loadPayload(page,'slide-delete.html',raw);
  await staticPage(page,1,3);
  await clickStableNavigation(page,page.locator('#slideList button').nth(1),'slide 2');
  await staticPage(page,2,3);
  const retainedRect=await preview(page).locator('#middle').boundingBox();
  assert.ok(retainedRect?.width);
  await confirmSlideDeletion(page,2,3);
  await deletedSlideShown(page,2,['first','last']);
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.index),'1');
  assert.equal(await preview(page).locator('#last').evaluate(el=>getComputedStyle(el).width),'640px');
  assert.equal(await source(page),raw.replace(middle,''));
  await history(page,1,0);
  await click(page,'fullscreenOpen');await fullscreenState(page,true);
  await staticPage(page,2,2);
  await click(page,'fullscreenExit');await fullscreenState(page,false);
  await click(page,'pagePrev');await staticPage(page,1,2);
  await click(page,'undo');await deletedSlideShown(page,2,['first','middle','last']);
  assert.equal(await source(page),raw);
  await click(page,'pageNext');await staticPage(page,3,3);
  await click(page,'redo');await deletedSlideShown(page,2,['first','last']);
  await confirmSlideDeletion(page,2,2);
  await deletedSlideShown(page,1,['first']);
  assert.equal(await field(page,'pageDelete').isDisabled(),true);
  await click(page,'fullscreenOpen');
  await fullscreenState(page,true);
  await staticPage(page,1,1);
  assert.equal(await field(page,'pagePrev').isDisabled(),true);
  assert.equal(await field(page,'pageNext').isDisabled(),true);
  await click(page,'fullscreenExit');
  await fullscreenState(page,false);
  await deletedSlideShown(page,1,['first']);
  const expected=raw.replace(middle,'').replace(last,'');
  const bytes=await download(page,'slide-delete_編集済.html');
  assert.deepEqual(bytes,Buffer.from(expected));
  await history(page,2,0);
  await click(page,'undo');await deletedSlideShown(page,2,['first','last']);
  await click(page,'redo');await deletedSlideShown(page,1,['first']);
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'slide-delete-reloaded.html',bytes)]);
  await deletedSlideShown(page,1,['first']);
  await pick(page,'#first p','first');
  await manualText(page,'編集可能');
  assert.equal(await source(page),expected.replace('<p>first</p>','<p>編集可能</p>'));
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'slide-initial-delete.html',deletionDeck([first,last]))]);
  await confirmSlideDeletion(page,1,2);
  await deletedSlideShown(page,1,['last']);
  const moved=deletionDeck([first,last]).replace(first,'').replace('id="last" CLASS=slide','id="last" CLASS="slide on"');
  const exported=await download(page,'slide-initial-delete_編集済.html');
  assert.deepEqual(exported,Buffer.from(moved));
  const pathForBrowser=path.join(tmp,'slide-direct.html');
  await fs.writeFile(pathForBrowser,exported);
  const direct=await page.context().newPage();
  try{
    await direct.goto(pathToFileURL(pathForBrowser).href);
    assert.deepEqual(await direct.locator('section.slide:visible').evaluateAll(slides=>slides.map(slide=>slide.id)),['last']);
  }finally{await direct.close()}

  const noOn=deletionDeck([deletionSlide('first'),middle,last]);
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'slide-no-initial.html',noOn)]);
  await click(page,'pageNext');await staticPage(page,2,3);
  await confirmSlideDeletion(page,2,3);
  await deletedSlideShown(page,2,['first','last']);
  const defaulted=noOn.replace(middle,'').replace('id="first" CLASS=slide','id="first" CLASS="slide on"');
  assert.equal(await source(page),defaulted);
  await fs.writeFile(pathForBrowser,await download(page,'slide-no-initial_編集済.html'));
  const firstDirect=await page.context().newPage();
  try{
    await firstDirect.goto(pathToFileURL(pathForBrowser).href);
    assert.deepEqual(await firstDirect.locator('section.slide:visible').evaluateAll(slides=>slides.map(slide=>slide.id)),['first']);
  }finally{await firstDirect.close()}
});

test('172 ページ削除で残る参照とCSSへの影響を防ぐ',async page=>{
  const first=deletionSlide('first',true),last=deletionSlide('last');
  const variants=[
    ['<p id="dest">参照先</p>','<a href="#%64est">リンク</a>','',/ID参照/],
    ['<p id="dest">参照先</p>','<div aria-labelledby="other dest">共通</div>','',/ID参照/],
    ['<svg><linearGradient id="dest"></linearGradient></svg>',
     '<svg><rect fill="url(#dest)" width="5" height="5"></rect></svg>','',/CSSのURL参照/],
    ['<script>void 0;</script>','','',/JavaScript/],
    ['','<p onclick="void 0">共通</p>','',/イベント属性/],
    ['<style>#common{color:red}</style>','','',/ページ内にCSS/],
    ['','','<style>@media print{section:first-of-type+#common{color:red}}</style>',/兄弟要素に依存するCSS/],
    ['','','<style>main{counter-reset:page}section{counter-increment:page}</style>',/兄弟要素に依存するCSS/],
    ['','','<style>#last{width:0;padding:0}</style>',/表示・寸法を確認できない/],
  ];
  for(const [i,[body,common,css,reason]] of variants.entries()){
    const raw=deletionDeck([first,deletionSlide('middle',false,body),last],common,css);
    await loadPayload(page,'slide-reject-'+i+'.html',raw);
    await click(page,'pageNext');await staticPage(page,2,3);
    await confirmSlideDeletion(page,2,3);
    await status(page,'status',reason);
    await staticPage(page,2,3);
    assert.equal(await source(page),raw);
    await history(page,0,0);
    if(i===2)assert.deepEqual(await download(page,'slide-reject-2_編集済.html'),Buffer.from(raw));
  }
  const radio='<input type="radio" name="g">', checkedRadio='<input type="radio" name="g" checked>';
  const outline='<style>input:indeterminate{outline:4px solid red}</style>';
  const radioDeck=deletionDeck([deletionSlide('first',true,radio),deletionSlide('middle',false,checkedRadio),last],'',outline);
  const separateForms=deletionDeck([
    deletionSlide('first',true,'<form>'+radio+'</form>'),
    deletionSlide('middle',false,'<form>'+checkedRadio+'</form>'),
    last
  ]);
  const sharedForm=deletionDeck([
    deletionSlide('first',true,'<input name="recipient" form="shared">'),
    deletionSlide('middle',false,'<button form="shared">送信</button>'),
    last
  ],'<form id="shared"></form>');
  const formCases=[
    ['slide-radio-outline.html',radioDeck,/同じフォームまたはラジオボタンのグループ/],
    ['slide-shared-form.html',sharedForm,/同じフォームまたはラジオボタンのグループ/],
    ['slide-indeterminate-css.html',deletionDeck([first,deletionSlide('middle'),last],
      '<progress></progress>','<style>progress:indeterminate{outline:4px solid red}</style>'),/フォームなどの状態に依存するCSS/],
  ];
  for(const [name,raw,reason] of formCases){
    await loadPayload(page,name,raw);
    await staticPage(page,1,3);
    if(raw===radioDeck)assert.equal(await preview(page).locator('#first input').evaluate(el=>getComputedStyle(el).outlineStyle),'none');
    await click(page,'pageNext');await staticPage(page,2,3);
    const rendered=await renderSource(page);
    await confirmSlideDeletion(page,2,3);
    await status(page,'status',reason);
    await deletedSlideShown(page,2,['first','middle','last']);
    assert.equal(await renderSource(page),rendered);
    assert.equal(await source(page),raw);
    await history(page,0,0);
    if(raw===radioDeck)assert.deepEqual(await download(page,'slide-radio-outline_編集済.html'),Buffer.from(raw));
  }

  const unsupported=deletionDeck([first,last]).replace('.slide{display:none','.slide{display:block');
  await loadPayload(page,'slide-scroll-only.html',unsupported);
  assert.equal(await field(page,'pageDelete').isVisible(),false);
  assert.equal(await preview(page).locator('section.slide:visible').count(),2);
  assert.equal(await source(page),unsupported);
  await loadPayload(page,'slide-separate-forms.html',separateForms);
  await staticPage(page,1,3);
  await click(page,'pageNext');await staticPage(page,2,3);
  await confirmSlideDeletion(page,2,3);
  await deletedSlideShown(page,2,['first','last']);
  assert.equal(await preview(page).locator('#first form input').count(),1);
  await history(page,1,0);
});

test('173 ページ削除のキャンセル・未反映・照合失敗とタイムアウト',async page=>{
  const first=deletionSlide('first',true),last=deletionSlide('last');
  const raw=deletionDeck([first,last]);
  await loadPayload(page,'slide-delete-race.html',raw);
  await staticPage(page,1,2);
  await pick(page,'#first p','first');
  await field(page,'fontSize').fill('24');
  await status(page,'pageDeleteHint',/反映するか取り消して/);
  assert.equal(await field(page,'pageDelete').isDisabled(),true);
  await click(page,'styleClear');
  await field(page,'preview').focus();await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await field(page,'directTextValue').dispatchEvent('compositionstart');
  assert.equal(await field(page,'directTextApply').isDisabled(),true);
  assert.equal(await field(page,'directTextDialog').isVisible(),true);
  await field(page,'directTextValue').dispatchEvent('compositionend');
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  const shown=await renderSource(page);
  for(const cancel of [()=>click(page,'pageDeleteCancel'),()=>page.keyboard.press('Escape')]){
    await until(async()=>assert.equal(await field(page,'pageDelete').isEnabled(),true));
    await field(page,'pageDelete').press('Enter');
    await until(async()=>assert.equal(await page.evaluate(()=>document.activeElement.id),'pageDeleteCancel'));
    await cancel();
    assert.equal(await field(page,'pageDeleteDialog').isVisible(),false);
    assert.equal(await page.evaluate(()=>selected?.old ?? null),'first');
    assert.equal(await renderSource(page),shown);
    assert.equal(await source(page),raw);
    await history(page,0,0);
  }
  const f=await frame(page);
  await f.locator('#first').evaluate(el=>el.setAttribute('title','表示だけに加えた属性'));
  await confirmSlideDeletion(page,1,2);
  await status(page,'status',/元のHTMLと表示中のページが一致しません/);
  assert.equal(await source(page),raw);
  await history(page,0,0);
  await f.locator('#first').evaluate(el=>el.removeAttribute('title'));
  await page.evaluate(()=>{window.qaDropSlideDeletionReply=true});
  await confirmSlideDeletion(page,1,2);
  assert.equal(await field(page,'pageDelete').isDisabled(),true);
  assert.equal(await field(page,'pageNext').isDisabled(),true);
  await until(async()=>assert.match(await field(page,'status').innerText(),/時間内に完了しません/),6500);
  assert.equal(await source(page),raw);
  assert.equal(await renderSource(page),shown);
  assert.equal(await page.evaluate(()=>selected?.old ?? null),'first');
  await staticPage(page,1,2);
  await history(page,0,0);
  await confirmSlideDeletion(page,1,2);
  await deletedSlideShown(page,1,['last']);
  await history(page,1,0);
});

test('174 ページ寸法と既存の余白を保った編集・保存', async page => {
  for (const {tag, pageClass, extra, name, output} of [
    {tag:'section',pageClass:'slide on',
     extra:'<section class="slide"><p>次のページ</p></section>',name:'資料.第1版.HTML',output:'資料.第1版_編集済.html'},
    {tag:'div',pageClass:'page',extra:'',name:'資料.HTM',output:'資料_編集済.html'},
  ]) {
    const pageStyle='width:600px;height:300px;margin:16px 20px;padding:24px 28px';
    const boxStyle='width:200px;height:80px;margin:6px;padding:8px';
    const raw=html('<style>.slide{display:none}.slide.on{display:block}</style>'+
      '<'+tag+' id="current" class="'+pageClass+'" style="'+pageStyle+'">'+
      '<div id="child" style="'+boxStyle+'"><p id="label">編集中の資料</p></div>'+
      '</'+tag+'>'+extra);
    await Promise.all([loadPayload(page,name,raw),tag==='div'?answer(page,true,/破棄/):Promise.resolve()]);
    if(tag==='section')await staticPage(page,1,2);
    await pick(page,'#label','編集中の資料');
    const path=field(page,'selectionPath');
    await openSelectionPath(page); await path.getByRole('button',{name:tag==='section'?'セクション':'ブロック',exact:true}).first().click();
    await status(page,'selKindText',new RegExp('（'+tag+'）'));
    assert.equal(await field(page,'boxLayout').isVisible(),false);
    assert.equal(await field(page,'stylePanelLabel').isVisible(),false);
    for(const id of ['backgroundLayout','borderLayout','bgColor','opacitySlider','borderRadius','borderToggle']){
      assert.equal(await field(page,id).isVisible(),true,id);
    }
    assert.equal(await page.locator('#styleFields [aria-label*="の余白"]').count(),0);
    await fillDesign(page,{bgColor:'#cceeff'});
    await click(page,'styleApply');
    await status(page,'styleStatus',/デザインを反映しました/);
    const measure = id => preview(page).locator(id).evaluate(el=>{
      const style=getComputedStyle(el);
      return [style.width,style.height,style.margin,style.padding];
    });
    assert.deepEqual(await measure('#current'),['600px','300px','16px 20px','24px 28px']);
    await pick(page,'#label','編集中の資料');
    await openSelectionPath(page); await path.getByRole('button',{name:'ブロック',exact:true}).last().click();
    await status(page,'selKindText',/ブロック/);
    assert.equal(await field(page,'boxWidth').isVisible(),true);
    await fillDesign(page,{boxWidth:'180'});
    await click(page,'styleApply');
    await status(page,'styleStatus',/デザインを反映しました/);
    assert.deepEqual(await measure('#child'),['180px','80px','6px','8px']);
    const expected=raw.replace(pageStyle,pageStyle+'; background-color: #cceeff;')
      .replace(boxStyle,boxStyle+'; width: 180px;');
    assert.equal(await source(page),expected);
    assert.equal(await field(page,'fileName').textContent(),name);
    assert.equal(await page.getByRole('button',{name:'保存',exact:true}).count(),1);
    assert.deepEqual(await download(page,output),Buffer.from(expected));
    await history(page,2,0);
  }
});

test('176 不透明度のパーセント表示・スライダー・未反映と履歴', async page => {
  const raw=html('<p id="target" style="opacity:.456">不透明度の確認</p><p id="other">別の文章</p>');
  await paste(page,raw);
  await pick(page,'#target','不透明度の確認');
  const slider=field(page,'opacitySlider'),draft=field(page,'opacity'),label=field(page,'opacityValue');
  await until(async()=>assert.equal(await slider.inputValue(),'46'));
  assert.equal(await label.innerText(),'46%');
  const sliderWidth=await slider.evaluate(el=>el.getBoundingClientRect().width);
  assert.ok(sliderWidth>0);
  assert.equal(await draft.inputValue(),'');
  assert.equal(await field(page,'styleApply').isDisabled(),true);
  await history(page,0,0);
  await slider.press('Home');
  assert.equal(await slider.inputValue(),'0');
  assert.equal(await draft.inputValue(),'0');
  assert.equal(await label.innerText(),'0%（未反映）');
  assert.equal(await slider.evaluate(el=>el.getBoundingClientRect().width),sliderWidth);
  await slider.press('End');
  assert.equal(await slider.inputValue(),'100');
  assert.equal(await draft.inputValue(),'1');
  assert.equal(await slider.evaluate(el=>el.getBoundingClientRect().width),sliderWidth);
  await slider.press('ArrowLeft');
  assert.equal(await slider.inputValue(),'99');
  assert.equal(await draft.inputValue(),'0.99');
  await field(page,'fontSize').fill('24');
  await slider.fill('46');
  assert.equal(await draft.inputValue(),'');
  assert.equal(await label.innerText(),'46%');
  assert.equal(await field(page,'fontSize').inputValue(),'24');
  assert.equal(await source(page),raw);
  await click(page,'styleApply');
  await status(page,'styleStatus',/デザインを反映しました/);
  const sizeEdited=raw.replace('opacity:.456','opacity:.456; font-size: 24px;');
  assert.equal(await source(page),sizeEdited,'表示の丸めで元のopacityを変更しない');
  await history(page,1,0);
  await slider.fill('60');
  await click(page,'styleClear');
  await until(async()=>assert.equal(await slider.inputValue(),'46'));
  assert.equal(await draft.inputValue(),'');
  await history(page,1,0);
  await slider.fill('50');
  assert.equal(await label.innerText(),'50%（未反映）');
  assert.equal(await source(page),sizeEdited);
  await click(page,'styleApply');
  await status(page,'styleStatus',/デザインを反映しました/);
  const edited=sizeEdited.replace('font-size: 24px;','font-size: 24px; opacity: 0.5;');
  assert.equal(await source(page),edited);
  assert.equal(await preview(page).locator('#target').evaluate(el=>getComputedStyle(el).opacity),'0.5');
  await until(async()=>assert.equal(await slider.inputValue(),'50'));
  assert.equal(await label.innerText(),'50%');
  assert.equal(await draft.inputValue(),'');
  await history(page,2,0);
  await pick(page,'#other','別の文章');
  await until(async()=>assert.equal(await slider.inputValue(),'100'));
  assert.equal(await draft.inputValue(),'');
  assert.equal(await slider.evaluate(el=>el.getBoundingClientRect().width),sliderWidth);
  await click(page,'undo');
  await ready(page);
  await until(async()=>assert.equal(await source(page),sizeEdited));
  await history(page,1,1);
  await pick(page,'#target','不透明度の確認');
  await until(async()=>assert.equal(await slider.inputValue(),'46'));
  await click(page,'redo');
  await ready(page);
  await until(async()=>assert.equal(await source(page),edited));
  await history(page,2,0);
  await pick(page,'#target','不透明度の確認');
  await until(async()=>assert.equal(await slider.inputValue(),'50'));
  assert.deepEqual(await download(page,'pasted_編集済.html'),Buffer.from(edited));
});


test('177 左右パネルの独立した折りたたみ・展開と入力保持', async page => {
  await page.setViewportSize({width:1366,height:768});
  const raw=staticDeck('<p id="anchor">編集対象の文章</p>');
  await paste(page,raw);
  await staticPage(page,1,3);
  // An explicit panel operation must end the load-time auto-fit before a
  // responsive layout or a delayed metrics message can change the zoom.
  assert.equal(await page.evaluate(()=>autoFit!==null),true);
  const initialZoom=await field(page,'zoomLevel').inputValue();
  await click(page,'slidesClose');
  assert.equal(await page.evaluate(()=>autoFit===null),true);
  await click(page,'slidesTab');
  assert.equal(await field(page,'zoomLevel').inputValue(),initialZoom);
  await click(page,'pageNext');
  await staticPage(page,2,3);
  await field(page,'zoomLevel').selectOption('1');
  await pick(page,'#anchor','編集対象の文章');
  await field(page,'zoomLevel').selectOption('0.5');
  await field(page,'fontSize').fill('40');
  const snapshot=()=>page.evaluate(()=>({session,revision:pageRevision,selection:selected?.id,
    page:pageState?.index,draft:document.getElementById('fontSize').value,source,
    zoom:document.getElementById('zoomLevel').value}));
  const original=await snapshot();
  const stage0=await boxOf(page,'stage'), leftWidth=(await boxOf(page,'slideRail')).w,
    rightWidth=(await boxOf(page,'inspector')).w;
  await field(page,'slidesClose').press('Enter');
  assert.equal(await field(page,'slideRail').isVisible(),false);
  assert.equal(await field(page,'inspector').isVisible(),true);
  assert.equal(await field(page,'slidesTab').getAttribute('aria-expanded'),'false');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'slidesTab');
  await until(async()=>assert.ok(Math.abs((await boxOf(page,'stage')).w-stage0.w-leftWidth+36)<=1));
  await field(page,'panelClose').press('Enter');
  assert.equal(await field(page,'inspector').isVisible(),false);
  assert.equal(await field(page,'slidesTab').isVisible(),true);
  assert.equal(await field(page,'panelTab').isVisible(),true);
  assert.match(await field(page,'panelTab').getAttribute('aria-label'),/未反映/);
  assert.equal(await page.locator('#panelTab .pendDot').isVisible(),true);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'panelTab');
  await until(async()=>{
    const stage=await boxOf(page,'stage'), f=await frameBox(page);
    assert.ok(Math.abs(stage.w-stage0.w-leftWidth-rightWidth+72)<=1);
    assert.equal(f.w,Math.floor(stage.w/0.5));
  });
  assert.deepEqual(await snapshot(),original);
  await field(page,'slidesTab').press('Enter');
  assert.equal(await field(page,'slideRail').isVisible(),true);
  assert.equal(await field(page,'inspector').isVisible(),false);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'slidesClose');
  assert.equal(await page.locator('#slideList button[aria-current="page"]').getAttribute('data-index'),'1');
  await field(page,'panelTab').press('Enter');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'panelClose');
  await until(async()=>assert.equal((await boxOf(page,'stage')).w,stage0.w));
  assert.deepEqual(await snapshot(),original);
  // At narrow widths the inspector is a bottom sheet; its reopen button
  // remains at the bottom, while the slide list remains on the left.
  for(const [width,height] of [[760,900],[390,844]]){
    await page.setViewportSize({width,height});
    await click(page,'slidesClose');
    assert.equal(await reachable(page,'slidesTab'),true);
    const before=(await boxOf(page,'stage')).h;
    await click(page,'panelClose');
    await until(async()=>{
      const stage=await boxOf(page,'stage'), rail=await boxOf(page,'inspectorFoldRail'), tab=await boxOf(page,'panelTab');
      assert.equal(rail.h,36);
      assert.ok(tab.y>=rail.y&&tab.bottom<=rail.bottom,'reopen button must fit inside the bottom rail');
      assert.ok(rail.y>=stage.bottom-1);
      assert.ok(stage.h>before);
      assert.equal(await reachable(page,'panelTab'),true);
      assert.equal(await reachable(page,'slidesTab'),true);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    });
    assert.deepEqual(await snapshot(),original);
    await click(page,'panelTab');
    await click(page,'slidesTab');
    assert.equal(await field(page,'inspector').isVisible(),true);
    assert.equal(await field(page,'slideRail').isVisible(),true);
  }
  await page.setViewportSize({width:1366,height:768});
  assert.deepEqual(await snapshot(),original);
  await click(page,'styleClear');
  await history(page,0,0);
  assert.equal(await source(page),raw);
  await click(page,'slidesClose');
  await paste(page,html('<p>単一ページの資料</p>'));
  assert.equal(await field(page,'slideFoldRail').isVisible(),false);
  assert.equal(await field(page,'slideRail').isVisible(),false);
  assert.equal(await field(page,'slidesToggle').isDisabled(),true);
  assert.match(await field(page,'slidesToggle').getAttribute('aria-label'),/スライド一覧/);
  assert.equal(await page.evaluate(()=>autoFit!==null),true);
  const freshZoom=await field(page,'zoomLevel').inputValue();
  await click(page,'panelClose');
  assert.equal(await page.evaluate(()=>autoFit===null),true);
  await click(page,'panelTab');
  assert.equal(await field(page,'zoomLevel').inputValue(),freshZoom);
});


test('178 初期画面のドロップ・サンプル・貼付・読み込み中の操作抑止', async page=>{
  const checkEmpty=async()=>{
    assert.equal(await field(page,'startup').isVisible(),true);
    assert.equal(await source(page),'');
    assert.equal(await field(page,'preview').getAttribute('srcdoc'),null);
    assert.equal(await field(page,'save').isDisabled(),true);
    assert.equal(await page.evaluate(()=>document.querySelector('main').inert),true);
    // Capture the real viewport at srcdoc assignment, not just after ready.
    // The previous implementation mounted srcdoc into a display:none main.
    await page.evaluate(()=>{
      const iframe=document.getElementById('preview');
      const native=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,'srcdoc');
      window.qaStartupViewport=null;
      Object.defineProperty(iframe,'srcdoc',{configurable:true,get(){return native.get.call(this)},set(value){
        window.qaStartupViewport={width:this.clientWidth,height:this.clientHeight,
          unloaded:document.body.hasAttribute('data-unloaded'),inert:document.querySelector('main').inert};
        if(window.qaRejectStartup){window.qaRejectStartup=false;throw Error('QA preview failure')}
        native.set.call(this,value);
      }});
    });
  };
  const checkViewport=async()=>{
    const result=await page.evaluate(()=>window.qaStartupViewport);
    assert.ok(result&&result.width>0&&result.height>0,JSON.stringify(result));
    assert.equal(result.unloaded,false);
    assert.equal(result.inert,false);
  };
  await checkEmpty();
  await page.setViewportSize({width:390,height:844});
  assert.equal(await reachable(page,'startupDrop'),true);
  assert.equal(await reachable(page,'startupSample'),true);
  assert.equal(await field(page,'startupNotice').isVisible(),true);
  const noticeBox=await boxOf(page,'startupNotice'),dropBox=await boxOf(page,'startupDrop');
  assert.ok(noticeBox.y>=dropBox.bottom-0.5,'Notice overlaps drop target');
  await click(page,'helpOpen');assert.equal(await field(page,'helpDialog').isVisible(),true);
  await click(page,'helpClose');await checkEmpty();
  let downloaded=false;page.on('download',()=>{downloaded=true});
  await page.keyboard.press('Control+s');await page.keyboard.press('Control+z');
  assert.equal(downloaded,false);await checkEmpty();
  const dropFiles=async(names,content)=>{
    const dt=await page.evaluateHandle(({names,content})=>{
      const data=new DataTransfer();for(const name of names)data.items.add(new File([content],name));return data;
    },{names,content});
    try{
      await field(page,'startupDrop').dispatchEvent('dragover',{dataTransfer:dt});
      assert.match(await field(page,'startupDrop').getAttribute('class'),/over/);
      await field(page,'startupDrop').dispatchEvent('drop',{dataTransfer:dt});
    }finally{await dt.dispose()}
  };
  await dropFiles(['a.html','b.html'],html('<p>複数</p>'));
  await status(page,'status',/1つ選択/);await checkEmpty();
  await dropFiles(['wrong.txt'],'abc');await status(page,'status',/HTMLファイルを選択/);await checkEmpty();
  const raw=staticDeck('<p id="t">ドロップ</p>','<style>.slide{display:none;width:680px;height:430px}.slide.on{display:block}</style>');
  await page.evaluate(()=>{const read=File.prototype.arrayBuffer;File.prototype.arrayBuffer=function(){return new Promise(resolve=>{window.qaResumeStartup=()=>resolve(read.call(this))})}});
  await dropFiles(['dropped.htm'],raw);
  await until(async()=>assert.equal(await field(page,'startupSample').isDisabled(),true));
  assert.equal(await field(page,'startupDrop').isDisabled(),true);
  assert.equal(await field(page,'paste').isDisabled(),true);
  assert.equal(await field(page,'helpOpen').isDisabled(),true);await checkEmpty();
  await page.evaluate(()=>window.qaResumeStartup());
  await until(async()=>assert.equal(await source(page),raw));await ready(page);
  await checkViewport();
  assert.equal(await field(page,'startup').isVisible(),false);
  assert.equal(await field(page,'save').isEnabled(),true);
  assert.equal(await field(page,'helpOpen').isEnabled(),true);await history(page,0,0);
  await staticPage(page,1,3);
  // The viewport was narrowed after startup; the existing slide-list
  // preference is expanded. Verify the overlap instead of closing the list
  // to make the page-control test pass.
  assert.equal(await field(page,'slideRail').isVisible(),true);
  const reachableBesideRail=async(id)=>until(async()=>{
    const button=await boxOf(page,id),rail=await boxOf(page,'slideRail');
    assert.ok(button.x>=rail.right-0.5,'Page button overlaps slide rail: '+JSON.stringify({button,rail}));
    assert.ok(button.right<=page.viewportSize().width+0.5,'Page button extends outside viewport');
    assert.equal(await reachable(page,id),true,id+' is covered');
  });
  await reachableBesideRail('pageNext');
  await click(page,'pageNext');await staticPage(page,2,3);
  await reachableBesideRail('pagePrev');
  await click(page,'pagePrev');await staticPage(page,1,3);
  await page.reload();await checkEmpty();
  // A failure after revealing the editor must return to the empty view.
  await page.evaluate(()=>{window.qaRejectStartup=true});
  await click(page,'startupSample');await status(page,'status',/QA preview failure/);
  await checkEmpty();
  await click(page,'startupSample');await ready(page);await checkViewport();
  await staticPage(page,1,5);
  assert.equal(await field(page,'fileName').innerText(),'sample.html');
  assert.equal(await field(page,'sampleBadge').isVisible(),true);await history(page,0,0);
  await page.reload();await checkEmpty();
  await click(page,'paste');await field(page,'pasteSource').fill('<p>断片</p>');await click(page,'pasteLoad');
  await status(page,'pasteError',/自己完結したHTML資料/);
  await click(page,'pasteCancel');await checkEmpty();
  await paste(page,raw);await checkViewport();await staticPage(page,1,3);
  assert.equal(await source(page),raw);await history(page,0,0);
  await page.reload();await page.setViewportSize({width:1366,height:768});await checkEmpty();
  await loadPayload(page,'first-open.html',raw);await checkViewport();await staticPage(page,1,3);
  await click(page,'pageNext');await staticPage(page,2,3);
  assert.equal(await source(page),raw);await history(page,0,0);
});

test('179 挿入メニューの表示・キーボード操作と段落選択時の空白', async page => {
  await page.setViewportSize({width:390,height:844});
  const raw = html('<p id="anchor">追加先の段落</p><span id="blank" style="display:block;height:240px"></span>');
  await loadPayload(page, 'insert-menu.html', raw);
  const text = field(page, 'addTextMenuButton'), image = field(page, 'addImageMenuButton');
  assert.match(await text.innerText(), /文章を追加/);
  assert.match(await image.innerText(), /画像を追加/);
  assert.equal(await field(page, 'spaceFlowPick').isVisible(), false);

  await text.press('Enter');
  await field(page, 'addTextOptions').waitFor({state:'visible'});
  assert.equal(await field(page, 'addParagraph').isDisabled(), true);
  assert.equal(await field(page, 'addTextHint').isVisible(), true);
  assert.equal(await field(page, 'textPlacementPick').isEnabled(), true);
  await page.keyboard.press('Tab');
  assert.equal(await field(page, 'textPlacementPick').evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Escape');
  await field(page, 'addTextOptions').waitFor({state:'hidden'});
  assert.equal(await text.evaluate(el => el === document.activeElement), true);

  await image.click();
  await field(page, 'addImageOptions').waitFor({state:'visible'});
  assert.equal(await field(page, 'imageInsertPick').isDisabled(), true);
  const rect = await field(page, 'addImageOptions').boundingBox();
  assert.ok(rect.x >= 0 && rect.x + rect.width <= 390);
  await text.click();
  await field(page, 'addImageOptions').waitFor({state:'hidden'});
  await field(page, 'addTextOptions').waitFor({state:'visible'});
  await page.keyboard.press('Escape');

  const trigger = await image.boundingBox();
  const shortHeight = Math.ceil(trigger.y + trigger.height + 70);
  await page.setViewportSize({width:390,height:shortHeight});
  await image.click();
  await until(async () => {
    const bounds = await field(page, 'addImageOptions').boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= shortHeight);
    await field(page, 'imagePlacementPick').scrollIntoViewIfNeeded();
    assert.equal(await reachable(page, 'imagePlacementPick'), true);
  });
  await page.keyboard.press('Escape');

  await page.setViewportSize({width:1280,height:800});
  await field(page, 'zoomLevel').selectOption('1');
  await text.click();
  await field(page, 'addTextOptions').waitFor({state:'visible'});
  await clickPreviewPoint(page, '#anchor');
  await field(page, 'addTextOptions').waitFor({state:'hidden'});
  assert.equal(await page.evaluate(() => selected?.old ?? null), '追加先の段落');
  await field(page, 'spaceFlowPick').waitFor({state:'visible'});
  assert.equal(await field(page, 'spaceFlowPick').isEnabled(), true);
  await text.click();
  assert.equal(await field(page, 'addParagraph').isEnabled(), true);
  assert.equal(await field(page, 'addTextHint').isVisible(), false);
  await field(page, 'addParagraph').click();
  await field(page, 'paragraphDialog').waitFor({state:'visible'});
  assert.equal(await field(page, 'addTextOptions').isVisible(), false);
  await page.keyboard.press('Escape');

  await image.click();
  await field(page, 'addImageOptions').waitFor({state:'visible'});
  await clickPreviewPoint(page, '#blank');
  await field(page, 'addImageOptions').waitFor({state:'hidden'});
  await status(page, 'selKindText', /^未選択$/);

  await text.click();
  const range = field(page, 'textPlacementPick');
  await range.click();
  await text.click();
  assert.equal(await range.innerText(), '範囲指定を取り消す');
  assert.equal(await range.getAttribute('aria-pressed'), 'true');
  await preview(page).locator('hpe-image-placement').waitFor({state:'attached'});
  await clickPreviewPoint(page, '#blank');
  await field(page, 'addTextOptions').waitFor({state:'hidden'});
  assert.equal(await range.getAttribute('aria-pressed'), 'true');
  await text.click();
  await range.click();
  await text.click();
  assert.equal(await range.innerText(), '範囲を指定して配置');
  await page.keyboard.press('Escape');
  assert.equal(await source(page), raw);
  await history(page, 0, 0);
});

test('180 範囲指定の案内と取消を画像・文章・空白で共通化する', async page => {
  const raw = html('<style>body{margin:0;width:640px;height:100vh;overflow:hidden}p{margin:0;height:30px}#next{margin-top:10vh}</style>' +
    '<p id="anchor">追加先の段落</p><p id="next">後続の段落</p>');
  await loadPayload(page, 'placement-guide.html', raw);
  await field(page, 'zoomLevel').selectOption('1');
  const guide = field(page, 'placementGuide'), prompt = field(page, 'placementGuideText');
  const cancel = field(page, 'placementCancel'), ghost = preview(page).locator('hpe-image-placement');
  const geometry = () => preview(page).locator('body').evaluate(el => ({
    viewport:[innerWidth,innerHeight], body:el.getBoundingClientRect().height,
    next:el.querySelector('#next').getBoundingClientRect().top
  }));
  const checkHidden = async () => {
    await guide.waitFor({state:'hidden'});
    assert.equal(await cancel.isVisible(), false);
    await ghost.waitFor({state:'detached'});
    assert.equal(await source(page), raw);
    await history(page, 0, 0);
  };
  const checkGuide = async pattern => {
    await guide.waitFor({state:'visible'});
    await until(async () => assert.match(await prompt.innerText(), pattern));
    assert.equal(await cancel.isEnabled(), true);
    const g = await guide.boundingBox(), s = await field(page, 'stage').boundingBox();
    assert.ok(g && s && g.y >= s.y + s.height - 1, 'Guidance must not cover the preview');
  };
  await checkHidden();
  const chooser = page.waitForEvent('filechooser');
  await click(page, 'imagePlacementPick');
  await (await chooser).setFiles([]);
  await field(page, 'imagePlacementFile').dispatchEvent('cancel');
  await checkHidden();
  const before = await geometry();
  await choosePlacementImage(page, 40, 20);
  await checkGuide(/画像を置く範囲/);
  await until(async () => assert.deepEqual(await geometry(), before, 'Opening the guide must preserve the viewport and vh layout'));
  await clickPreviewPoint(page, '#anchor');
  await checkGuide(/ページ内で再度ドラッグ/);
  await until(async () => assert.deepEqual(await geometry(), before));
  await cancel.click();
  await status(page, 'status', /画像の範囲指定を取り消しました/);
  await checkHidden();
  await until(async () => assert.deepEqual(await geometry(), before, 'Closing the guide must preserve the viewport and vh layout'));

  await click(page, 'textPlacementPick');
  await ghost.waitFor({state:'attached'});
  await checkGuide(/文章を置く範囲/);
  await page.setViewportSize({width:390,height:844});
  await checkGuide(/文章を置く範囲/);
  const c = await cancel.boundingBox();
  assert.ok(c && c.x >= 0 && c.x + c.width <= 390 && c.y >= 0 && c.y + c.height <= 844);
  await cancel.press('Escape');
  await status(page, 'status', /テキストボックスの範囲指定を取り消しました/);
  await checkHidden();
  await page.setViewportSize({width:1280,height:800});

  await pick(page, '#anchor', '追加先の段落');
  await chooseSpace(page);
  await checkGuide(/空白の幅・高さ/);
  await cancel.press('Enter');
  await status(page, 'status', /空白の範囲指定を取り消しました/);
  await checkHidden();
  assert.equal(await page.evaluate(() => selected?.old ?? null), '追加先の段落');

  await click(page, 'textPlacementPick');
  await ghost.waitFor({state:'attached'});
  await checkGuide(/文章を置く範囲/);
  await dragPlacement(page, preview(page).locator('body'), 1, [100,100], [300,180]);
  await page.mouse.up();
  await field(page, 'paragraphDialog').waitFor({state:'visible'});
  await checkHidden();
  await click(page, 'paragraphCancel');
  await checkHidden();
});

test('181 既存の自由配置テキストボックスのリサイズ・数値指定・自動高さと履歴',async page=>{
  const raw=html('<style>body,p{margin:0}.page{position:relative;width:640px;height:420px;overflow:hidden}'+
    '#box{position:absolute;left:100px;top:90px;width:180px;height:110px;box-sizing:border-box;'+
    'font:20px/1.5 sans-serif;padding:6px;border:2px solid navy;overflow:hidden}'+
    '#keep{position:absolute;left:450px;top:40px}#clipped{position:absolute;left:320px;top:280px;width:180px;height:20px;font:20px/1.5 sans-serif;overflow:hidden}</style><div class="page"><p id="box">テキストボックス</p><p id="keep">別の文章</p><p id="clipped">既存の文章</p></div>');
  await paste(page,raw);
  await field(page,'zoomLevel').selectOption('1');
  const box=preview(page).locator('#box'),keep=await moveBounds(preview(page).locator('#keep'));
  await clickPreviewPoint(page,'#box');
  await field(page,'textBoxPanel').waitFor({state:'visible'});
  assert.equal(await field(page,'textBoxWidth').isVisible(),false);
  const initial=await moveBounds(box);
  const cancelled=await beginResize(page,'nw',1,'hpe-text-move',box);
  await page.mouse.move(cancelled.x-20,cancelled.y-10,{steps:2});
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await history(page,0,0);
  assert.equal(await source(page),raw);
  const handle=await beginResize(page,'nw',1,'hpe-text-move',box);
  await page.mouse.move(handle.x-40,handle.y-20,{steps:4});
  await page.mouse.up();
  await status(page,'status',/テキストボックスの位置・サイズを変更しました/);
  await history(page,1,0);
  const resized=await moveBounds(box);
  assert.ok(resized.every((n,i)=>Math.abs(n-[initial[0]-40,initial[1]-20,initial[2]+40,initial[3]+20][i])<=1));
  assert.equal(await box.evaluate(el=>getComputedStyle(el).fontSize),'20px');
  await openTextBoxLayout(page);
  await field(page,'textBoxWidth').fill('240');
  await field(page,'textBoxLayout').locator('summary').press('Enter');
  assert.equal(await field(page,'textBoxLayout').getAttribute('open'),'');
  assert.equal(await field(page,'textBoxWidth').isVisible(),true);
  assert.equal(await field(page,'textBoxWidth').inputValue(),'240');
  await status(page,'editState',/未反映の入力/);
  await field(page,'zoomLevel').selectOption('0.5');
  await until(async()=>assert.equal(await field(page,'textBoxApply').isEnabled(),true));
  assert.equal(await field(page,'textBoxWidth').inputValue(),'240');
  await click(page,'save');
  await status(page,'status',/未反映の入力があります/);
  await field(page,'zoomLevel').selectOption('1');
  await until(async()=>assert.equal(await field(page,'textBoxApply').isEnabled(),true));
  assert.equal(await field(page,'textBoxWidth').inputValue(),'240');
  await click(page,'textBoxApply');
  await history(page,2,0);
  assert.equal((await moveBounds(box))[2],240);
  await openTextBoxLayout(page);
  await click(page,'textBoxFit');
  await history(page,3,0);
  assert.ok((await moveBounds(box))[3]<resized[3]);
  assert.equal(await box.textContent(),'テキストボックス');
  assert.deepEqual(await moveBounds(preview(page).locator('#keep')),keep);
  const fitted=await source(page),fittedHeight=(await moveBounds(box))[3];
  await field(page,'zoomLevel').selectOption('0.25');
  await field(page,'textBoxPanel').waitFor({state:'visible'});
  await until(async()=>assert.equal(await box.evaluate(el=>{
    const range=document.createRange();range.selectNodeContents(el);
    const rects=Array.from(range.getClientRects());
    const handles=Array.from(document.querySelector('hpe-text-move')?.shadowRoot?.querySelectorAll('button')??[]).filter(b=>getComputedStyle(b).display!=='none');
    return handles.length>0&&handles.every(b=>{const r=b.getBoundingClientRect();return rects.every(q=>Math.min(r.right,q.right)-Math.max(r.left,q.left)<=1/32||Math.min(r.bottom,q.bottom)-Math.max(r.top,q.top)<=1/32)});
  }),true));
  await doubleClickText(page,'#box');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await click(page,'directTextCancel');
  await field(page,'zoomLevel').selectOption('1');
  assert.equal(await box.evaluate(el=>el.computedStyleMap().get('height').toString()),'auto');
  await openTextBoxLayout(page);
  await click(page,'textBoxFit');
  await history(page,3,0);
  assert.equal(await source(page),fitted);
  // Width-only edits must not turn automatic height back into a fixed height.
  await field(page,'textBoxWidth').fill('100');
  await click(page,'textBoxApply');
  await history(page,4,0);
  assert.equal(await box.evaluate(el=>el.computedStyleMap().get('height').toString()),'auto');
  assert.ok((await moveBounds(box))[3]>fittedHeight);
  const wrapped=await source(page);
  await openTextBoxLayout(page);
  await field(page,'textBoxHeight').fill('20');
  await click(page,'textBoxApply');
  await status(page,'status',/テキストボックスの変更を中止しました/);
  await until(async()=>assert.equal(await field(page,'textBoxApply').isEnabled(),true));
  assert.equal(await field(page,'textBoxHeight').inputValue(),'20');
  assert.equal(await source(page),wrapped);
  await click(page,'textBoxClear');
  await history(page,4,0);
  assert.equal(await source(page),wrapped);
  await click(page,'undo');await history(page,3,1);
  assert.equal(await source(page),fitted);
  await click(page,'redo');await history(page,4,0);
  assert.equal(await source(page),wrapped);
  // A pre-existing clipped box must still offer a way to repair its height.
  await clickPreviewPoint(page,'#clipped');
  await openTextBoxLayout(page);
  await click(page,'textBoxFit');
  await history(page,5,0);
  const clipped=preview(page).locator('#clipped');
  assert.equal(await clipped.evaluate(el=>el.computedStyleMap().get('height').toString()),'auto');
  assert.ok((await moveBounds(clipped))[3]>20);
});

test('191 外部リンク付き資料の安全なGUI編集・CSS依存の拒否（#108 第1段階）', async page=>{
  const link='<a id="ref" href="https://example.invalid/?a=1&amp;b=2">出典</a>';
  const author='a{color:#123456;text-decoration:underline}';
  const reset='*, *::before, *::after{box-sizing:border-box}';
  const examples=[
    [author,true],
    [reset+author,true],
    [author+'a:hover{color:red}',true],
    [author+'tr:nth-child(even){background:#eee}',true],
    [author+'tr:nth-last-of-type(-2n + 5){background:#eee}',true],
    [author+'p:first-child::before{content:"x"}',true],
    [reset+'a:hover{color:red;text-decoration:none}',false],
    [reset+'a::before{color:red;text-decoration:none}',false],
    [':root{--link:#123456}a{color:var(--link);text-decoration:none}',true],
    ['@keyframes fade{from{opacity:0}to{opacity:1}}'+author,true],
    ['a{color:#123456}',false],
    ['@media screen{'+author+'}',false],
    [author+'p + a[href]{color:red}',false],
    [author+'p + a:any-link{color:red}',false],
    [author+'p:has(span) + a[href]{color:red}',false],
    [author+'a:visited{color:red}',false],
    [author+'a:link{color:red}',false],
    [author+'a:focus{color:red}',false],
    [author+'a:not(:link){color:red}',false],
    [author+'tr:nth-child(2n of :any-link){color:red}',false],
    [author+'a::before{content:attr(href)}',false],
    [author+'a[h\\72 ef]{color:red}',false],
    [author+'a{all:unset}',false],
    [author+'a{color:revert}',false],
    [author+'a{content:attr(href)}',false],
  ];
  for(const [css,allowed] of examples){
    const fixture=html('<style>'+css+'</style><p>本文</p>'+link);
    const result=await page.evaluate(raw=>previewPreservesMarkup(parse(raw)),fixture);
    assert.equal(result,allowed,css);
  }
  const raw=html('<style>'+reset+'p{font:20px monospace}'+author+'</style><p id="range">before words after</p>'+link);
  await paste(page,raw);
  assert.equal(await field(page,'trusted').isDisabled(),false);
  assert.equal(await field(page,'trusted').getAttribute('aria-pressed'),'false');
  assert.equal(await preview(page).locator('#ref').getAttribute('href'),null);
  await dragFormatRange(page,['#range',0,7],['#range',0,12]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await expectRangeFormat(page,'font-weight',true);
  await history(page,1,0);
  const formatted=raw.replace('before words after','before <span style="font-weight: bold;">words</span> after');
  assert.equal(await source(page),formatted);
  await click(page,'undo');await history(page,0,1);
  assert.equal(await source(page),raw);
  await click(page,'redo');await history(page,1,0);
  assert.equal(await source(page),formatted);

  const boxRaw=html('<style>'+reset+'body,p{margin:0}.page{position:relative;width:640px;height:420px;overflow:hidden}'+author+
    '#box{position:absolute;left:100px;top:90px;width:180px;height:110px;box-sizing:border-box;'+
    'font:20px/1.5 sans-serif;padding:6px;border:2px solid navy;overflow:hidden}'+
    '#ref{position:absolute;left:450px;top:200px}</style><div class="page"><p id="box">テキストボックス</p>'+link+'</div>');
  await Promise.all([answer(page,true,/破棄/),paste(page,boxRaw)]);
  await field(page,'zoomLevel').selectOption('1');
  const box=preview(page).locator('#box'),ref=preview(page).locator('#ref');
  const initial=await moveBounds(box),refBefore=await moveBounds(ref);
  await clickPreviewPoint(page,'#box');
  await dragMove(page,box,'hpe-text-move',1,40,30);
  await page.mouse.up();
  await status(page,'status',/テキストボックスを移動しました/);
  await history(page,1,0);
  await assertMoved(box,initial,40,30,1);
  await clickPreviewPoint(page,'#box');
  await openTextBoxLayout(page);
  await field(page,'textBoxWidth').fill('240');
  await click(page,'textBoxApply');
  await history(page,2,0);
  assert.equal((await moveBounds(box))[2],240);
  assert.deepEqual(await moveBounds(ref),refBefore);
  assert.ok((await source(page)).includes(link));
  assert.equal(await ref.getAttribute('href'),null);
  assert.equal(await field(page,'trusted').isDisabled(),false);
  assert.equal(await field(page,'trusted').getAttribute('aria-pressed'),'false');
});

test('192 外部リンク付き資料での明示的なJSページ送りとリンク隔離（#108 第2段階）', async page=>{
  const opened=[], parentUrl=page.url();
  page.context().on('page',p=>opened.push(p));
  const link='<a id="ref" href="https://example.invalid/?a=1&amp;b=2" target="_blank">出典</a>';
  const raw=html('<style>.p{display:none}.p.active{display:block}</style>'+
    '<div id="p1" class="p active"><p id="t1">1ページ目</p>'+link+'<button id="nextBtn" type="button">次へ</button></div>'+
    '<div id="p2" class="p"><p id="t2">2ページ目</p></div>'+
    '<script>document.getElementById("nextBtn").addEventListener("click",()=>{document.getElementById("p1").classList.remove("active");document.getElementById("p2").classList.add("active");});</script>');
  await loadPayload(page,'js-links.html',raw);
  assert.equal(await field(page,'trusted').isDisabled(),false);
  assert.equal(await field(page,'trusted').getAttribute('aria-pressed'),'false');
  assert.equal(await preview(page).locator('#ref').getAttribute('href'),null);
  assert.equal(await preview(page).locator('script:not([nonce])').count(),0);
  // 警告キャンセル時は安全モードを維持
  await Promise.all([answer(page,false,/外部リンクを含む資料/),click(page,'trusted')]);
  assert.equal(await field(page,'trusted').getAttribute('aria-pressed'),'false');
  assert.equal(await preview(page).locator('script:not([nonce])').count(),0);
  // 警告承認後にJS実行モードへ切替し、独自JSのページ送りが動くこと
  await Promise.all([answer(page,true,/外部リンクを含む資料/),click(page,'trusted')]);
  await ready(page);
  await status(page,'mode',/実行中/);
  await interaction(page,'operate');
  const f=await frame(page);
  assert.equal(await f.locator('#ref').getAttribute('href'),null);
  await f.locator('#ref').click();
  await f.locator('#ref').click({button:'middle'});
  assert.equal(page.url(),parentUrl);
  assert.equal(f.url(),'about:srcdoc');
  assert.deepEqual(opened,[]);
  await f.locator('#nextBtn').click();
  await until(async()=>assert.equal(await f.locator('#p2').isVisible(),true));
  assert.equal(await f.locator('#p1').isVisible(),false);
  // 安全モードへ戻して編集・保存しても外部リンクとJSを保持
  await click(page,'safe');
  await ready(page);
  await pick(page,'#t1','1ページ目');await manualText(page,'改訂1ページ目');
  const saved=await download(page,'js-links_編集済.html');
  assert.deepEqual(saved,Buffer.from(raw.replace('1ページ目','改訂1ページ目')));
  assert.deepEqual(opened.map(p=>p.url()).filter(url=>url!=='edge://downloads-hub/'),[]);
});

test('193 :root と停止中の資料JSを含む資料のGUI編集と安全性（#116）', async page=>{
  const rootCss=':root{--accent:#2563eb}';
  const script='<script>void 0;</script>';
  const examples=[
    ['p{color:blue}',script,true],
    [rootCss,script,true],
    [':ROOT, html > body{color:blue}',script,true],
    ['@media screen{'+rootCss+'}',script,true],
    [rootCss+'script{display:block}',script,false],
    [rootCss+':root script{display:block}',script,false],
    [rootCss+'p + p{color:red}',script,false],
    [rootCss+'p:nth-child(2){color:red}',script,false],
    [rootCss+'p:hover{color:red}',script,false],
    [rootCss,'<script type="application/json">{}</script>',false],
  ];
  for(const [css,tag,allowed] of examples){
    const raw=html('<style>'+css+'</style><p>本文</p>'+tag);
    assert.equal(await page.evaluate(raw=>previewPreservesMarkup(parse(raw),{allowHiddenScripts:true}),raw),allowed,css+tag);
  }
  const rangeRaw=html('<style>'+rootCss+'p{font:20px monospace;color:var(--accent)}</style>'+
    '<p id="range">before words after</p>'+script);
  assert.equal(await page.evaluate(raw=>previewPreservesMarkup(parse(raw)),rangeRaw),false);
  await paste(page,rangeRaw);
  assert.equal(await field(page,'trusted').getAttribute('aria-pressed'),'false');
  await dragFormatRange(page,['#range',0,7],['#range',0,12]);
  await expectRangeFormat(page,'font-weight',false);
  await rangeButton(page,'font-weight').click();
  await expectRangeFormat(page,'font-weight',true);
  await history(page,1,0);
  const formatted=rangeRaw.replace('before words after','before <span style="font-weight: bold;">words</span> after');
  assert.equal(await source(page),formatted);
  await click(page,'undo');await history(page,0,1);
  assert.equal(await source(page),rangeRaw);
  await click(page,'redo');await history(page,1,0);
  assert.equal(await source(page),formatted);

  const boxRaw=html('<style>'+rootCss+qaFontCss+'body,p{margin:0}.page{position:relative;width:640px;height:420px;overflow:hidden}'+
    '#box{position:absolute;left:100px;top:90px;width:180px;height:110px;box-sizing:border-box;'+
    'font:12px/1.5 QA;padding:6px;border:2px solid navy;overflow:hidden;color:var(--accent)}</style>'+
    '<div class="page"><p id="box">Box text</p></div>'+script);
  await Promise.all([answer(page,true,/破棄/),paste(page,boxRaw)]);
  await field(page,'zoomLevel').selectOption('1');
  const box=preview(page).locator('#box');
  const initial=await moveBounds(box);
  await clickPreviewPoint(page,'#box');
  await dragMove(page,box,'hpe-text-move',1,40,30);
  await page.mouse.up();
  await status(page,'status',/テキストボックスを移動しました/);
  await history(page,1,0);
  await assertMoved(box,initial,40,30,1);
  const moved=await source(page);
  await clickPreviewPoint(page,'#box');
  await openTextBoxLayout(page);
  await field(page,'textBoxWidth').fill('240');
  await click(page,'textBoxApply');
  await history(page,2,0);
  assert.equal((await moveBounds(box))[2],240);
  const resized=await source(page);
  assert.ok(resized.includes(rootCss));
  assert.ok(resized.includes(script));
  assert.equal(await field(page,'trusted').getAttribute('aria-pressed'),'false');
  assert.equal(await preview(page).locator('script:not([nonce])').count(),0);
  await click(page,'undo');await history(page,1,1);
  assert.equal(await source(page),moved);
  await click(page,'undo');await history(page,0,2);
  assert.equal(await source(page),boxRaw);
  await click(page,'redo');await history(page,1,1);
  await click(page,'redo');await history(page,2,0);
  assert.equal(await source(page),resized);
});

test('194 リアルタイム更新ONで差分ダイアログ表示中は自動反映を抑止し閉じた後に再開する（#118）', async page=>{
  const raw=html('<h1 id="t">見出し</h1><p id="p">最初の本文</p>');
  await paste(page,raw);
  await openDetails(page,'codePanel');
  await field(page,'codeLive').check();
  const edited1=raw.replace('最初の本文','一回目の編集');
  await field(page,'code').fill(edited1);
  await click(page,'diff');
  await field(page,'diffDialog').waitFor({state:'visible'});
  assert.equal(await field(page,'diffSummary').innerText(),'原本からの変更はありません。 未反映の入力は含みません。');
  assert.equal(await field(page,'diffBefore').innerText(),'変更なし');
  assert.equal(await field(page,'diffAfter').innerText(),'変更なし');
  // Wait beyond the 500ms debounce window while diffDialog stays open.
  await delay(750);
  assert.equal(await source(page),raw);
  assert.deepEqual(await page.evaluate(()=>{
    const h=editHistory.state();
    return [h.undo,h.redo];
  }),[0,0]);
  assert.equal(await field(page,'diffSummary').innerText(),'原本からの変更はありません。 未反映の入力は含みません。');
  // Closing diffDialog via button resumes live apply.
  await click(page,'diffClose');
  await field(page,'diffDialog').waitFor({state:'hidden'});
  await until(async()=>assert.equal(await source(page),edited1));
  await ready(page);
  await history(page,1,0);
  assert.equal(await preview(page).locator('#p').innerText(),'一回目の編集');
  // Second edit: closing diffDialog via Escape also resumes live apply.
  const edited2=raw.replace('最初の本文','二回目の編集');
  await field(page,'code').fill(edited2);
  await click(page,'diff');
  await field(page,'diffDialog').waitFor({state:'visible'});
  assert.match(await field(page,'diffSummary').innerText(),/^変更を含む範囲：先頭から \d+ UTF-16コード単位 \/ 原本 \d+、現在 \d+ UTF-16コード単位（未反映の入力は含みません）$/);
  await delay(750);
  assert.equal(await source(page),edited1);
  await page.keyboard.press('Escape');
  await field(page,'diffDialog').waitFor({state:'hidden'});
  await until(async()=>assert.equal(await source(page),edited2));
  await ready(page);
  assert.equal(await preview(page).locator('#p').innerText(),'二回目の編集');
  // When codeLive is OFF, opening and closing diffDialog must not auto-apply.
  await field(page,'codeLive').uncheck();
  const edited3=raw.replace('最初の本文','未反映のまま');
  await field(page,'code').fill(edited3);
  await click(page,'diff');
  await field(page,'diffDialog').waitFor({state:'visible'});
  await click(page,'diffClose');
  await field(page,'diffDialog').waitFor({state:'hidden'});
  await delay(750);
  assert.equal(await source(page),edited2);
  assert.equal(await preview(page).locator('#p').innerText(),'二回目の編集');
});

test('195 長いフロー型資料で罫線のある表を含む場合も安全にPDF保存できる（#98）', async page=>{
  await page.evaluate(()=>{
    window.qaPrints=[];
    window.print=()=>{
      const area=document.getElementById('pdfPrintArea');
      window.qaPrints.push({
        printing:area?.hasAttribute('data-printing'),
        flowPages:area?.hasAttribute('data-flow-pages'),
        frames:Array.from(area?.querySelectorAll('iframe')||[],f=>({sandbox:f.getAttribute('sandbox'),markup:f.srcdoc}))
      });
    };
  });
  const paras=Array.from({length:30},(_,i)=>'<p>段落'+(i+1)+'：長いフロー型資料の本文です。</p>').join('\n');
  const runFlow=async(name,tableHtml)=>{
    const raw=html(paras+'\n'+tableHtml);
    await loadPayload(page,name,raw);
    const before=await page.evaluate(()=>({source,original,saved,history:editHistory.state()}));
    await page.evaluate(()=>{window.qaPrints=[]});
    await click(page,'pdfSave');
    await until(async()=>assert.equal(await page.evaluate(()=>window.qaPrints.length),1),20000);
    const handoff=await page.evaluate(()=>window.qaPrints[0]);
    assert.equal(handoff.printing,true);
    assert.equal(handoff.flowPages,true);
    assert.ok(handoff.frames.length>=2,'expected multi-page flow PDF for '+name);
    for(const f of handoff.frames)assert.equal(f.sandbox,'');
    const joined=handoff.frames.map(f=>f.markup).join('\n');
    assert.ok(joined.includes('罫線テスト項目')&&joined.includes('罫線テスト値'));
    assert.deepEqual(await page.evaluate(()=>({source,original,saved,history:editHistory.state()})),before);
    assert.equal(await field(page,'pdfPrintArea').count(),0);
  };
  // 1. CSS border shorthand + padding + border-collapse
  await runFlow('flow-border-css.html',
    '<table style="border-collapse:collapse"><thead><tr><th style="border:1px solid #333;padding:6px 10px">罫線テスト項目</th><th style="border:1px solid #333;padding:6px 10px">罫線テスト値</th></tr></thead>'+
    '<tbody><tr><td style="border:1px solid #333;padding:6px 10px">A</td><td style="border:1px solid #333;padding:6px 10px">100</td></tr></tbody></table>');
  // 2. HTML table border/cellpadding/cellspacing attributes
  await runFlow('flow-border-attr.html',
    '<table border="1" cellpadding="6" cellspacing="0"><tr><th>罫線テスト項目</th><th>罫線テスト値</th></tr><tr><td>B</td><td>200</td></tr></table>');
  // 3. Negative control: explicit non-default border-image-* must still be rejected
  await loadPayload(page,'flow-border-image-reject.html',html(paras+'\n<table><tr><td style="border:1px solid #333;border-image-outset:10px">NG</td></tr></table>'));
  await page.evaluate(()=>{window.qaPrints=[]});
  await click(page,'pdfSave');
  await status(page,'status',/長いフロー型資料を安全に改ページできません/);
  assert.equal(await page.evaluate(()=>window.qaPrints.length),0);
  // 4. Negative control: border attribute on non-table element must still be rejected
  await loadPayload(page,'flow-non-table-border-reject.html',html(paras+'\n<div border="1"><p>NG</p></div>'));
  await page.evaluate(()=>{window.qaPrints=[]});
  await click(page,'pdfSave');
  await status(page,'status',/長いフロー型資料を安全に改ページできません/);
  assert.equal(await page.evaluate(()=>window.qaPrints.length),0);
  // 5. Negative control: oversized bordered table (>960px tall) must still be rejected (no partial print)
  const tallRows=Array.from({length:45},(_,i)=>'<tr><td style="border:1px solid #333;padding:8px">行'+(i+1)+'</td></tr>').join('');
  await loadPayload(page,'flow-tall-border-table-reject.html',html(paras+'\n<table style="border-collapse:collapse">'+tallRows+'</table>'));
  await page.evaluate(()=>{window.qaPrints=[]});
  await click(page,'pdfSave');
  await status(page,'status',/長いフロー型資料を安全に改ページできません/);
  assert.equal(await page.evaluate(()=>window.qaPrints.length),0);
});

test('196 テキストボックス全体のレイアウト維持削除・親選択・Flex/Grid・保存再読込と安全な拒否（#127）',async page=>{
  const png=await imageData(page,'image/png',64,48);
  const nearDeep=(a,b,eps=0.1)=>{
    assert.equal(a.length,b.length);
    for(let i=0;i<a.length;i++){
      assert.equal(a[i].length,b[i].length);
      for(let j=0;j<a[i].length;j++)assert.ok(Math.abs(a[i][j]-b[i][j])<=eps,`mismatch [${i}][${j}]: ${a[i][j]} vs ${b[i][j]}`);
    }
  };

  const selectParentDiv=async(which='last')=>{
    await openSelectionPath(page);
    const btn=tableSelection(page,'ブロック');
    await (which==='first'?btn.first():btn.last()).click();
    await status(page,'selKindText',/^ブロック（div）$/);
  };
  const reloadPayload=async(name,buf)=>{
    const dirty=await page.evaluate(()=>source!==original||draftDirty());
    if(dirty)await Promise.all([answer(page,true,/原本との差分や未反映の入力/),loadPayload(page,name,buf)]);
    else await loadPayload(page,name,buf);
  };

  // 1. Normal-flow decorated div text box: inner paragraph deletion must NOT delete parent;
  // parent selection deletes whole card, preserves surrounding geometry, Undo/Redo, save/reload, and space edit/delete.
  const flowRaw=html(
    '<style>body{margin:0}.slide{position:relative;box-sizing:border-box;width:720px;height:520px;padding:24px;background:#fff}'+
    '.card{background:#eef4ff;border:2px solid #4a72c8;border-radius:10px;padding:14px 16px;margin:14px 0;box-shadow:0 4px 10px rgba(0,0,0,0.08)}'+
    '.card h3{margin:0 0 6px;font-size:18px}.card p{margin:0}p{margin:10px 0}</style>'+
    '<section class="slide on">'+
    '<p id="before">上の段落</p>'+
    '<div class="card"><h3>カード見出し</h3><p class="inner">カード内の<strong>説明</strong>と本文</p></div>'+
    '<p id="after">下の段落</p>'+
    '<img id="belowImg" src="'+png+'" width="64" height="48" alt="図">'+
    '</section>'
  );
  await loadPayload(page,'textbox-flow-delete.html',flowRaw);
  await field(page,'zoomLevel').selectOption('1');
  const flowGeo=()=>deletionGeometry(page,['.slide','#before','#after','#belowImg']);
  const beforeFlow=await flowGeo();

  // Selecting inner text inside card must only target inner text, NOT parent card.
  await pick(page,'.card h3','カード見出し');
  assert.equal(await field(page,'inspectorDelete').getAttribute('aria-label'),'文章を削除');
  await click(page,'textDelete');
  await history(page,1,0);
  assert.equal(await preview(page).locator('.card').count(),1);
  assert.equal(await preview(page).locator('.card .inner').count(),1);
  await click(page,'undo');
  await history(page,0,1);
  assert.equal(await source(page),flowRaw);

  // Select inner heading -> 「親要素を選択」 -> select parent div.card -> delete whole text box.
  await pick(page,'.card h3','カード見出し');
  await selectParentDiv();
  assert.equal(await field(page,'inspectorDelete').getAttribute('aria-label'),'テキストボックスを削除');
  await click(page,'textDelete');
  await history(page,1,0);
  await selectedSpace(page,1);
  const afterCardDel=await source(page);
  assert.equal(afterCardDel.includes('カード見出し'),false);
  assert.equal(afterCardDel.includes('カード内の'),false);
  assert.equal(afterCardDel.includes('class="card"'),false);
  assert.equal(await preview(page).locator('.card').count(),0);
  nearDeep(await flowGeo(),beforeFlow);

  // Fullscreen preview must not show editor space marks even when 「空白を表示」 is enabled.
  await showSpaceMarks(page);
  await until(async()=>assert.equal(await preview(page).locator('hpe-space-marks div').count(),1));
  await click(page,'fullscreenOpen');
  await fullscreenState(page,true);
  assert.equal(await preview(page).locator('hpe-space-marks div').count(),0);
  await click(page,'fullscreenExit');
  await fullscreenState(page,false);
  await field(page,'spaceShowToggle').click();
  await until(async()=>assert.equal(await preview(page).locator('hpe-space-marks div').count(),0));

  // Single Undo restores full text box; Redo removes it again.
  await click(page,'undo');
  await history(page,0,1);
  assert.equal(await source(page),flowRaw);
  assert.equal(await preview(page).locator('.card').count(),1);
  await click(page,'redo');
  await history(page,1,0);
  assert.equal(await source(page),afterCardDel);
  nearDeep(await flowGeo(),beforeFlow);

  // Save & reload preserves layout with no removed content and no editor frames;
  // 「空白を表示」 -> select -> resize -> delete works.
  const savedFlow=await download(page,'textbox-flow-delete_編集済.html');
  const savedFlowText=savedFlow.toString('utf8');
  assert.equal(savedFlowText,afterCardDel);
  assert.equal(savedFlowText.includes('hpe-space-marks'),false);
  await reloadPayload('textbox-flow-reloaded.html',savedFlowText);
  await field(page,'zoomLevel').selectOption('1');
  nearDeep(await flowGeo(),beforeFlow);
  assert.equal(await preview(page).locator('.card').count(),0);
  assert.equal(await preview(page).locator('hpe-space-marks').count(),0);
  await showSpaceMarks(page);
  await click(page,'spaceSelectNext');
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.kind),'space'));
  const oldHeight=await field(page,'spaceHeight').inputValue();
  const nextHeight=String(Math.round(Number(oldHeight))+24);
  await field(page,'spaceHeight').fill(nextHeight);
  await click(page,'spaceApply');
  await history(page,1,0);
  await click(page,'spaceDelete');
  await history(page,2,0);
  assert.equal(await preview(page).locator('[data-hpe-space="1"]').count(),0);

  // 2. Editor-inserted free-positioned text box & loaded free-positioned div text box:
  // delete without leaving a transparent space, Undo/Redo, save/reload.
  const absRaw=html(
    '<style>body{margin:0}.slide{position:relative;box-sizing:border-box;width:720px;height:460px;padding:24px;background:#fff}'+
    '.floatBox{position:absolute;left:360px;top:60px;width:240px;background:#fef3c7;border:2px solid #d97706;border-radius:8px;padding:12px}'+
    '.floatBox h3{margin:0 0 4px}.floatBox p{margin:0}</style>'+
    '<section class="slide on"><p id="anchor">見出し文章</p>'+
    '<div class="floatBox"><h3>注釈ボックス</h3><p>自由配置の補足</p></div></section>'
  );
  await reloadPayload('textbox-abs-delete.html',absRaw);
  await field(page,'zoomLevel').selectOption('1');
  const absAnchorBefore=await deletionGeometry(page,['.slide','#anchor']);
  // Insert an editor free-positioned text box and delete via Delete key -> no spacer.
  await click(page,'textPlacementPick');
  await preview(page).locator('hpe-image-placement').waitFor({state:'attached'});
  await dragPlacement(page,preview(page).locator('.slide'),1,[40,160],[260,240]);
  await page.mouse.up();
  await field(page,'paragraphValue').fill('新規自由配置ボックス');
  await click(page,'paragraphAdd');
  await history(page,1,0);
  assert.equal((await source(page)).includes('新規自由配置ボックス'),true);
  await field(page,'preview').focus();
  await page.keyboard.press('Delete');
  await history(page,2,0);
  assert.equal((await source(page)).includes('新規自由配置ボックス'),false);
  assert.equal(await preview(page).locator('[data-hpe-space="1"]').count(),0);
  await click(page,'undo');
  await history(page,1,1);
  assert.equal((await source(page)).includes('新規自由配置ボックス'),true);
  await click(page,'redo');
  await history(page,2,0);
  // Delete loaded free-positioned div text box via parent select -> no spacer.
  await pick(page,'.floatBox h3','注釈ボックス');
  await selectParentDiv();
  assert.equal(await field(page,'inspectorDelete').getAttribute('aria-label'),'テキストボックスを削除');
  await click(page,'textDelete');
  await history(page,3,0);
  assert.equal(await preview(page).locator('.floatBox').count(),0);
  assert.equal(await preview(page).locator('[data-hpe-space="1"]').count(),0);
  nearDeep(await deletionGeometry(page,['.slide','#anchor']),absAnchorBefore);
  const savedAbs=(await download(page,'textbox-abs-delete_編集済.html')).toString('utf8');
  assert.equal(savedAbs.includes('注釈ボックス'),false);
  await reloadPayload('textbox-abs-reloaded.html',savedAbs);
  await field(page,'zoomLevel').selectOption('1');
  assert.equal(await preview(page).locator('.floatBox').count(),0);
  nearDeep(await deletionGeometry(page,['.slide','#anchor']),absAnchorBefore);

  // 3. Flexbox (horizontal flex:1 shadowed cards & column flex) and Grid (1fr 1fr + span 2) text box deletion.
  const layoutRaw=html(
    '<style>body{margin:0}.slide{position:relative;box-sizing:border-box;width:760px;height:560px;padding:24px;background:#fff}'+
    '.flexRow{display:flex;gap:16px;margin-bottom:16px}'+
    '.flexCard{flex:1;background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:12px;box-shadow:0 4px 12px rgba(0,0,0,0.08)}'+
    '.flexCol{display:flex;flex-direction:column;gap:12px;margin-bottom:16px}'+
    '.colCard{background:#eef2ff;border:1px solid #818cf8;padding:10px}'+
    '.gridBox{display:grid;grid-template-columns:1fr 1fr;gap:16px}'+
    '.gCard{background:#ecfdf5;border:1px solid #34d399;padding:10px}.gSpan{grid-column:1 / span 2}'+
    'h4,p{margin:0}</style>'+
    '<section class="slide on">'+
    '<div class="flexRow"><div class="flexCard f1"><h4>左カード</h4><p>Flex1の説明</p></div><div class="flexCard" id="f2"><h4>右カード</h4><p>Flex2の説明</p></div></div>'+
    '<div class="flexCol"><div class="colCard c1"><p>縦カード1</p></div><div class="colCard" id="c2"><p>縦カード2</p></div></div>'+
    '<div class="gridBox"><div class="gCard g1"><p>グリッド1</p></div><div class="gCard" id="g2"><p>グリッド2</p></div><div class="gCard gSpan" id="g3"><p>全幅グリッド</p></div></div>'+
    '<p id="tail">末尾の文章</p>'+
    '</section>'
  );
  await reloadPayload('textbox-flex-grid.html',layoutRaw);
  await field(page,'zoomLevel').selectOption('1');
  const layoutGeo=()=>deletionGeometry(page,['.slide','#f2','#c2','#g2','#g3','#tail']);
  const beforeLayout=await layoutGeo();

  // Delete Flex row shadowed card 1 -> #f2 and all below stay exact.
  await pick(page,'.f1 h4','左カード');
  await selectParentDiv();
  await click(page,'textDelete');
  await history(page,1,0);
  await selectedSpace(page,1);
  nearDeep(await layoutGeo(),beforeLayout);

  // Delete Flex column card 1 -> #c2 and all below stay exact.
  await pick(page,'.c1 p','縦カード1');
  await selectParentDiv();
  await click(page,'textDelete');
  await history(page,2,0);
  await selectedSpace(page,2);
  nearDeep(await layoutGeo(),beforeLayout);

  // Delete Grid card 1 -> #g2, #g3, #tail stay exact.
  await pick(page,'.g1 p','グリッド1');
  await selectParentDiv();
  await click(page,'textDelete');
  await history(page,3,0);
  await selectedSpace(page,3);
  nearDeep(await layoutGeo(),beforeLayout);

  // Undo & Redo Grid deletion; save & reload preserves all neighbor positions.
  await click(page,'undo');
  await history(page,2,1);
  assert.equal(await preview(page).locator('.g1').count(),1);
  await click(page,'redo');
  await history(page,3,0);
  nearDeep(await layoutGeo(),beforeLayout);
  const savedLayout=(await download(page,'textbox-flex-grid_編集済.html')).toString('utf8');
  await reloadPayload('textbox-flex-grid-reloaded.html',savedLayout);
  await field(page,'zoomLevel').selectOption('1');
  nearDeep(await layoutGeo(),beforeLayout);

  // Resize and delete a Flex replacement space cleanly.
  await showSpaceMarks(page);
  await click(page,'spaceSelectNext');
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.kind),'space'));
  await field(page,'spaceHeight').fill('90');
  await click(page,'spaceApply');
  await history(page,1,0);
  await click(page,'spaceDelete');
  await history(page,2,0);

  // 4. Safe rejections: multi-card flex container, undecorated layout wrapper, full-slide wrapper,
  // container with image/table, id-attributed box, dense grid, direct-edit Delete guard, trusted JS guard.
  const rejectRaw=html(
    '<style>body{margin:0}.slide{position:relative;box-sizing:border-box;width:760px;height:560px;padding:20px;background:#fff}'+
    '.row{display:flex;gap:12px}.card{flex:1;background:#eef;border:1px solid #99c;padding:8px}'+
    '.dense{display:grid;grid-template-columns:1fr 1fr;grid-auto-flow:dense;gap:8px}</style>'+
    '<section class="slide on">'+
    '<div class="row"><div class="card r1"><p>カードA</p></div><div class="card r2"><p>カードB</p></div></div>'+
    '<div class="wrap"><p class="w1">ラッパー1</p><p class="w2">ラッパー2</p></div>'+
    '<div class="withImg" style="background:#ffe;padding:8px"><img src="'+png+'" width="32" height="24" alt="x"><p>画像付き</p></div>'+
    '<div class="withTbl" style="background:#efe;padding:8px"><table><tr><td>表セル</td></tr></table><p>表付き</p></div>'+
    '<div id="namedBox" style="background:#fef;padding:8px"><p>ID付き</p></div>'+
    '<div class="dense"><div class="card d1"><p>密グリッド</p></div><div class="card"><p>隣</p></div></div>'+
    '<div class="stackBoxes" style="background:#f8fafc;padding:8px"><p class="sb1" style="background:#eef;border:1px solid #99c;padding:6px">独立箱1</p><p class="sb2" style="background:#efe;border:1px solid #9c9;padding:6px">独立箱2</p></div>'+
    '</section>'
  );
  await reloadPayload('textbox-reject.html',rejectRaw);
  await field(page,'zoomLevel').selectOption('1');

  // 4a. Multi-card flex parent container rejected.
  await pick(page,'.r1 p','カードA');
  await selectParentDiv('first');
  await click(page,'textDelete');
  await status(page,'status',/親コンテナ|独立したテキストボックス/);
  assert.equal(await source(page),rejectRaw);
  await history(page,0,0);

  // 4a2. Normal-flow decorated parent div containing multiple decorated <p> boxes rejected.
  await pick(page,'.sb1','独立箱1');
  await selectParentDiv();
  await click(page,'textDelete');
  await status(page,'status',/親コンテナ|独立したテキストボックス/);
  assert.equal(await source(page),rejectRaw);
  await history(page,0,0);

  // 4b. Undecorated layout wrapper rejected.
  await pick(page,'.w1','ラッパー1');
  await selectParentDiv();
  await click(page,'textDelete');
  await status(page,'status',/レイアウト用ブロック/);
  assert.equal(await source(page),rejectRaw);

  // 4c. Containers with image / table: inspectorDelete is hidden.
  await pick(page,'.withImg p','画像付き');
  await selectParentDiv();
  assert.equal(await field(page,'inspectorDelete').isHidden(),true);
  await pick(page,'.withTbl p','表付き');
  await selectParentDiv();
  assert.equal(await field(page,'inspectorDelete').isHidden(),true);

  // 4d. id-attributed box rejected with reason.
  await pick(page,'#namedBox p','ID付き');
  await selectParentDiv();
  await click(page,'textDelete');
  await status(page,'status',/ID・参照属性/);
  assert.equal(await source(page),rejectRaw);

  // 4e. grid-auto-flow: dense rejected.
  await pick(page,'.d1 p','密グリッド');
  await selectParentDiv();
  await click(page,'textDelete');
  await status(page,'status',/Flexbox・Grid/);
  assert.equal(await source(page),rejectRaw);

  // 4f. Direct edit guard: Delete key while direct-edit dialog is open must not delete the box.
  await pick(page,'.r1 p','カードA');
  await field(page,'preview').focus();
  await page.keyboard.press('Enter');
  await field(page,'directTextDialog').waitFor({state:'visible'});
  await page.keyboard.press('Delete');
  assert.equal(await source(page),rejectRaw);
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});

  // 4g. Full-slide single wrapper div rejected.
  const fullWrap=html('<style>body{margin:0}.slide{width:640px;height:360px;padding:20px}.shell{background:#eef;padding:16px}</style>'+
    '<section class="slide on"><div class="shell"><p>全体ラッパー</p></div></section>');
  await reloadPayload('textbox-fullwrap.html',fullWrap);
  await pick(page,'.shell p','全体ラッパー');
  await selectParentDiv();
  await click(page,'textDelete');
  await status(page,'status',/外枠/);
  assert.equal(await source(page),fullWrap);

  // 4h. Trusted JS mode disables deletion and blocks Delete key.
  await trusted(page);
  await pick(page,'.shell p','全体ラッパー');
  assert.equal(await field(page,'inspectorDelete').isDisabled(),true);
  await field(page,'preview').focus();
  await page.keyboard.press('Delete');
  assert.equal(await source(page),fullWrap);
});

test('197 テキストボックス文章の全消去・寸法維持・再入力・保存再読込と安全な拒否（#127）',async page=>{
  const nearRect=(a,b,eps=0.15)=>{
    assert.equal(a.length,b.length);
    for(let i=0;i<a.length;i++)assert.ok(Math.abs(a[i]-b[i])<=eps,`rect[${i}]: ${a[i]} vs ${b[i]}`);
  };
  const rectOf=async selector=>preview(page).locator(selector).evaluate(el=>{
    const r=el.getBoundingClientRect();return [r.x,r.y,r.width,r.height];
  });
  // History updates precede compositor hit-test updates after a srcdoc reload.
  // Wait for the active preview and stable pointer geometry, not for a fixed
  // delay, and send each real double-click exactly once.
  const doubleClickReadyText=async(selector)=>{
    await settledLoad(page);
    const point=await until(async()=>{
      const before=await directTextPoint(page,selector);
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      const after=await directTextPoint(page,selector);
      assert.deepEqual(after,before,'Direct-edit hit point moved: '+selector);
      assert.ok(await field(page,'preview').evaluate((el,p)=>document.elementFromPoint(p.x,p.y)===el,after),
        'Host hit target is not the preview: '+selector);
      return after;
    });
    await page.mouse.dblclick(point.x,point.y);
  };
  const waitDirect=async()=>{
    try{await field(page,'directTextDialog').waitFor({state:'visible'});}
    catch(error){
      const state=await page.evaluate(()=>({ready,pending:pending?.kind??null,pageRevision,
        selected: selected?{kind:selected.kind,tag:selected.tag,id:selected.id,emptyText:selected.emptyText}:null,
        status:document.getElementById('status').textContent}));
      throw Error('Direct edit did not open: '+JSON.stringify(state),{cause:error});
    }
  };
  const editDirect=async(value,expectCommit=true)=>{
    const dialog=field(page,'directTextDialog'),input=field(page,'directTextValue');
    await waitDirect();
    await input.fill(value);
    await page.keyboard.press('Control+Enter');
    if(expectCommit)await dialog.waitFor({state:'hidden'});
  };
  const reloadPayload=async(name,buf)=>{
    const dirty=await page.evaluate(()=>source!==original||draftDirty());
    if(dirty)await Promise.all([answer(page,true,/原本との差分や未反映の入力/),loadPayload(page,name,buf)]);
    else await loadPayload(page,name,buf);
  };

  // 1. Editor-added free-positioned text box: fixed height & auto-height clear/refill/reload/delete.
  const canvasRaw=html('<style>body{margin:0}.slide{position:relative;box-sizing:border-box;width:720px;height:460px;padding:24px;background:#fff}</style>'+
    '<section class="slide on"><p id="lead">スライド見出し</p></section>');
  await loadPayload(page,'empty-placed-box.html',canvasRaw);
  await field(page,'zoomLevel').selectOption('1');
  await click(page,'textPlacementPick');
  await preview(page).locator('hpe-image-placement').waitFor({state:'attached'});
  await dragPlacement(page,preview(page).locator('.slide'),1,[60,120],[320,210]);
  await page.mouse.up();
  await field(page,'paragraphValue').fill('初期ボックス文章');
  await click(page,'paragraphAdd');
  await history(page,1,0);
  const placedSel='.slide > p:nth-of-type(2)';
  const fixedRect=await rectOf(placedSel);

  // Clear fixed-height box to empty "" via double-click.
  await doubleClickReadyText(placedSel);
  await editDirect('');
  await status(page,'status',/文章を消去しました/);
  await history(page,2,0);
  nearRect(await rectOf(placedSel),fixedRect);
  const emptyFixedSrc=await source(page);
  assert.equal(emptyFixedSrc.includes('初期ボックス文章'),false);
  assert.equal(emptyFixedSrc.includes('data-hpe-space'),false);
  assert.equal(emptyFixedSrc.includes('&nbsp;')||emptyFixedSrc.includes('\u00a0'),false);

  // Deselect, re-select empty box, press Enter to re-enter text.
  await pick(page,'#lead','スライド見出し');
  await clickPreviewPoint(page,placedSel);
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.emptyText),true));
  await field(page,'preview').focus();
  await page.keyboard.press('Enter');
  await editDirect('再入力した文章');
  await status(page,'status',/^反映しました。/);
  await history(page,3,0);
  assert.equal(await preview(page).locator(placedSel).textContent(),'再入力した文章');

  // Switch to auto-height (「高さを文章に合わせる」), then clear to whitespace-only ("   ").
  await openTextBoxLayout(page);
  await click(page,'textBoxFit');
  await history(page,4,0);
  const autoRect=await rectOf(placedSel);
  await doubleClickReadyText(placedSel);
  await editDirect('   ');
  await status(page,'status',/文章を消去しました/);
  await history(page,5,0);
  nearRect(await rectOf(placedSel),autoRect);
  const emptyAutoSrc=await source(page);
  assert.equal(emptyAutoSrc.includes('min-height:'),true);
  assert.equal(emptyAutoSrc.includes('data-hpe-space'),false);
  assert.equal(emptyAutoSrc.includes('&nbsp;')||emptyAutoSrc.includes('\u00a0'),false);

  // Save & reload emptied auto-height box -> stays same size, re-editable via double-click, Esc cancels, fill commits.
  const savedEmpty=(await download(page,'empty-placed-box_編集済.html')).toString('utf8');
  assert.equal(savedEmpty,emptyAutoSrc);
  await reloadPayload('empty-placed-reloaded.html',savedEmpty);
  await field(page,'zoomLevel').selectOption('1');
  nearRect(await rectOf(placedSel),autoRect);
  // Do not pre-click the same point: a following native double-click can
  // otherwise be counted as the second/third click of a preceding sequence.
  await settledLoad(page);
  const emptyBox=preview(page).locator(placedSel);
  await emptyBox.scrollIntoViewIfNeeded();
  const pt=await until(async()=>{
    const before=await framePoint(page,placedSel,1);
    await page.mouse.move(before.x,before.y);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.deepEqual(await framePoint(page,placedSel,1),before,'Empty box moved');
    assert.ok(await emptyBox.evaluate(el=>el.matches(':hover')),'Pointer did not reach empty box');
    assert.ok(await field(page,'preview').evaluate((el,p)=>document.elementFromPoint(p.x,p.y)===el,before),
      'Host hit target is not the preview');
    return before;
  });
  // Double-click empty box after reload -> Esc cancels without changing source.
  await page.mouse.dblclick(pt.x,pt.y);
  await waitDirect();
  assert.equal(await page.evaluate(()=>selected?.emptyText),true);
  assert.equal(await field(page,'directTextValue').inputValue(),'   ');
  await field(page,'directTextValue').fill('取消する文字');
  await page.keyboard.press('Escape');
  await field(page,'directTextDialog').waitFor({state:'hidden'});
  assert.equal(await source(page),savedEmpty);
  await history(page,0,0);
  // Enter re-enters text cleanly, Undo returns to empty box, then Delete removes empty box cleanly.
  await field(page,'preview').focus();
  await page.keyboard.press('Enter');
  await editDirect('再読込後に入力');
  await history(page,1,0);
  assert.equal(await preview(page).locator(placedSel).textContent(),'再読込後に入力');
  await click(page,'undo');
  await history(page,0,1);
  assert.equal(await source(page),savedEmpty);
  await clickPreviewPoint(page,placedSel);
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.emptyText),true));
  await field(page,'preview').focus();
  await page.keyboard.press('Delete');
  await history(page,1,0);
  assert.equal(await preview(page).locator(placedSel).count(),0);
  assert.equal(await preview(page).locator('[data-hpe-space="1"]').count(),0);

  // 2. Loaded HTML boxes (fixed-height div, auto-height div, nested card <p>) at 75% zoom.
  const loadedRaw=html(
    '<style>body{margin:0}.slide{position:relative;box-sizing:border-box;width:720px;height:520px;padding:24px;background:#fff}'+
    '.cardFixed{background:#eef;border:1px solid #99c;padding:10px;height:56px;margin-bottom:12px}'+
    '.cardAuto{background:#efe;border:1px solid #6b6;padding:10px;margin-bottom:12px}'+
    '.nested{background:#fff7ed;border:1px solid #fb923c;padding:12px;margin:12px 0}.nested h3,.nested p{margin:0 0 6px}</style>'+
    '<section class="slide on">'+
    '<div class="cardFixed">固定高ボックス</div>'+
    '<div class="cardAuto">自動高ボックス</div>'+
    '<p id="afterAuto">自動高の直後の段落</p>'+
    '<div class="nested"><h3>カード題名</h3><p class="nestedBody">カード内本文</p></div>'+
    '<p id="afterNested">入れ子カードの直後</p>'+
    '</section>'
  );
  await reloadPayload('empty-loaded-boxes.html',loadedRaw);
  await field(page,'zoomLevel').selectOption('0.75');
  const loadedGeo=()=>deletionGeometry(page,['.slide','.cardFixed','.cardAuto','#afterAuto','.nested','.nestedBody','#afterNested']);
  const beforeLoaded=await loadedGeo();

  // Clear fixed-height div -> no style attribute added, surrounding layout unchanged.
  await doubleClickReadyText('.cardFixed');
  await editDirect('');
  await history(page,1,0);
  assert.equal((await source(page)).includes('class="cardFixed"></div>'),true);
  assert.deepEqual(await loadedGeo(),beforeLoaded);

  // Clear auto-height div -> min-height preserves box & #afterAuto position.
  await doubleClickReadyText('.cardAuto');
  await editDirect('');
  await history(page,2,0);
  assert.equal((await source(page)).includes('min-height:'),true);
  assert.deepEqual(await loadedGeo(),beforeLoaded);

  // Clear <p> inside nested card -> parent card & #afterNested stay fixed, <p> remains re-editable after reload.
  await doubleClickReadyText('.nestedBody');
  await editDirect('  ');
  await history(page,3,0);
  assert.deepEqual(await loadedGeo(),beforeLoaded);
  const savedLoaded=(await download(page,'empty-loaded-boxes_編集済.html')).toString('utf8');
  await reloadPayload('empty-loaded-reloaded.html',savedLoaded);
  await field(page,'zoomLevel').selectOption('0.75');
  assert.deepEqual(await loadedGeo(),beforeLoaded);
  await page.mouse.move(1,1);
  await clickPreviewPoint(page,'.nestedBody',0.75);
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.emptyText),true));
  await field(page,'preview').focus();
  await page.keyboard.press('Enter');
  await editDirect('復活したカード本文');
  await history(page,1,0);
  assert.equal(await preview(page).locator('.nestedBody').textContent(),'復活したカード本文');
  await click(page,'undo');
  await history(page,0,1);
  assert.equal(await source(page),savedLoaded);

  // 3. Safe rejections: NUL, ordinary undecorated <p>, mixed fragment, table cell,
  // :empty { display: none }, !important inline CSS on auto-height box, trusted JS mode.
  const rejectRaw=html(
    '<style>body{margin:0}.slide{width:720px;height:520px;padding:24px;background:#fff}'+
    '.vanish{background:#eef;padding:10px}.vanish:empty{display:none}'+
    '.clipped{width:240px;height:64px;background:#eef;border:2px solid #99c;padding:10px}.clipped:empty{clip-path:inset(0 50% 0 0)}'+
    '.okBox{background:#eef;padding:10px}</style>'+
    '<section class="slide on">'+
    '<p class="plain">通常段落</p>'+
    '<p class="mixed">前半<b>太字</b>後半</p>'+
    '<table><tr><td class="cell">セル文字</td></tr></table>'+
    '<div class="vanish">消える箱</div>'+
    '<p class="clipped">切り抜き箱</p>'+
    '<div class="imp" style="background:#eef !important;padding:10px">重要指定</div>'+
    '<div class="okBox">通常ボックス</div>'+
    '</section>'
  );
  await reloadPayload('empty-reject.html',rejectRaw);
  await field(page,'zoomLevel').selectOption('1');

  const expectDirectReject=async(value,pattern)=>{
    await editDirect(value,false);
    await status(page,'directTextError',pattern);
    assert.equal(await field(page,'directTextDialog').isVisible(),true);
    assert.equal(await field(page,'directTextValue').inputValue(),value);
    assert.equal(await source(page),rejectRaw);
    await history(page,0,0);
    await page.keyboard.press('Escape');
    await field(page,'directTextDialog').waitFor({state:'hidden'});
  };

  // 3a. NUL rejected.
  await doubleClickReadyText('.okBox');
  await expectDirectReject('abc\0def',/NUL/);

  // 3b. Ordinary undecorated <p> rejected with concrete alternative guidance.
  await doubleClickReadyText('.plain');
  await expectDirectReject('',/空の文章には変更できません.*削除ボタンまたはDeleteキー/);

  // 3c. Mixed-text fragment rejected.
  await clickFragment(page,'.mixed',0);
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.old),'前半'));
  await field(page,'preview').focus();
  await page.keyboard.press('Enter');
  await expectDirectReject('',/空の文章.*一部分/);

  // 3d. Table cell rejected.
  await doubleClickReadyText('.cell');
  await expectDirectReject('',/空の文章.*表のセル/);

  // 3e. :empty { display: none } rejected without modifying source/history.
  await doubleClickReadyText('.vanish');
  await expectDirectReject('',/維持できない/);

  // 3e2. :empty { clip-path: inset(0 50% 0 0) } changes box appearance despite unchanged rect -> rejected.
  await doubleClickReadyText('.clipped');
  await expectDirectReject('',/維持できない/);

  // 3f. Complex inline CSS (!important) on auto-height box rejected.
  await doubleClickReadyText('.imp');
  await expectDirectReject('',/複雑なインラインCSS/);

  // 3g. Trusted JS mode rejected.
  await trusted(page);
  await doubleClickReadyText('.okBox');
  await expectDirectReject('',/資料のJSを実行中/);
});

test('182 子要素の文字欠け・ページ境界・重なりを拒否し数値入力を保持する',async page=>{
  const raw=html('<style>'+qaFontCss+'body{margin:0}.page{position:relative;width:640px;height:420px;overflow:hidden}'+
    '#nested{position:absolute;left:50px;top:50px;width:400px;height:120px;font:12px/24px QA;padding:4px;border:2px solid navy;box-sizing:content-box}'+
    '#nested span{display:block;height:24px;overflow:hidden}'+
    '#nested[style*="width: 350"] span{text-transform:lowercase}'+
    '#nested[style*="width: 360"] span{content-visibility:hidden}'+
    '#other{position:absolute;left:510px;top:70px;width:80px;height:50px;margin:0}</style>'+
    '<div class="page"><div id="nested"><span>ABCDEFGHIJ KLMNOPQRST UVWXYZ</span></div><p id="other">別の文章</p></div>');
  await paste(page,raw);
  await field(page,'zoomLevel').selectOption('1');
  const box=preview(page).locator('#nested');
  await clickPreviewPoint(page,'#nested');
  await field(page,'textBoxPanel').waitFor({state:'visible'});
  const before=await moveBounds(box);
  assert.equal(await box.locator('span').evaluate(el=>el.scrollHeight),24);
  await openTextBoxLayout(page);
  const reject=async(id,value)=>{
    await field(page,id).fill(value);
    await click(page,'textBoxApply');
    await status(page,'status',/中止しました/);
    await until(async()=>assert.equal(await field(page,'textBoxApply').isEnabled(),true));
    assert.equal(await source(page),raw);
    assert.equal(await field(page,id).inputValue(),value);
    await click(page,'textBoxClear');
    await history(page,0,0);
    assert.deepEqual(await moveBounds(box),before);
  };
  await reject('textBoxWidth','150');
  // Both widths fit the text in the outer box, but author CSS keyed to
  // the changed inline declaration would alter or hide the existing text.
  await reject('textBoxWidth',String(before[2]-50));
  await reject('textBoxWidth',String(before[2]-40));
  await reject('textBoxX','500');
  await reject('textBoxX','110');
  await field(page,'textBoxX').fill('60');
  await field(page,'textBoxY').fill('80');
  await click(page,'textBoxApply');
  await history(page,1,0);
  assert.deepEqual(await moveBounds(box),[before[0]+10,before[1]+30,before[2],before[3]]);
  assert.equal(await box.evaluate(el=>getComputedStyle(el).width),'400px');
  assert.equal(await box.locator('span').evaluate(el=>el.scrollHeight),24);
  await openTextBoxLayout(page);
  await field(page,'textBoxWidth').fill(String(before[2]+10));
  await click(page,'textBoxApply');
  await history(page,2,0);
  assert.equal(await box.evaluate(el=>getComputedStyle(el).width),'410px');
  assert.equal((await moveBounds(box))[3],before[3]);
});

test('183 表セルをTab・Shift+Tabで確定し連続編集する',async page=>{
  const raw=html('<style>td,th{min-width:80px;height:36px}</style><table id="cells"><tr><th id="a">一</th><th id="b"></th></tr><tr><td id="c">三</td><td id="d">四</td></tr><tr><td id="e"><b>複雑</b></td><td>六</td></tr></table><p id="other">別の文章</p>');
  await loadPayload(page,'cell-tab.html',raw);
  const dialog=field(page,'directTextDialog'),input=field(page,'directTextValue'),empty=field(page,'tableValue');
  const direct=async value=>until(async()=>{
    assert.equal(await dialog.isVisible(),true);
    assert.equal(await input.inputValue(),value);
    assert.equal(await input.evaluate(node=>document.activeElement===node),true);
  });
  await doubleClickText(page,'#a');await direct('一');
  // Passing through an unchanged empty cell and back must be history-free.
  await input.press('Tab');await direct('');
  await input.press('Shift+Tab');await direct('一');await history(page,0,0);
  assert.equal(await source(page),raw);
  await input.fill('第一 <&>');
  await input.dispatchEvent('compositionstart');
  await input.press('Tab');
  assert.equal(await dialog.isVisible(),true);assert.equal(await source(page),raw);
  await input.dispatchEvent('compositionend');
  await input.press('Tab');
  await direct('');
  await history(page,1,0);
  assert.equal(await source(page),raw.replace('>一<','>第一 &lt;&amp;&gt;<'));
  await input.fill('第二');
  await input.dispatchEvent('compositionstart');await input.press('Tab');
  assert.equal(await input.inputValue(),'第二');
  assert.deepEqual(await page.evaluate(()=>{const h=editHistory.state();return [h.undo,h.redo]}),[1,0]);
  assert.equal(await source(page),raw.replace('>一<','>第一 &lt;&amp;&gt;<'));
  await input.dispatchEvent('compositionend');await input.press('Tab');
  await direct('三');await history(page,2,0);
  const changed=raw.replace('>一<','>第一 &lt;&amp;&gt;<').replace('id="b"></th>','id="b">第二</th>');
  assert.equal(await source(page),changed);
  // Unchanged navigation does not create a history entry.
  await input.press('Shift+Tab');await direct('第二');await history(page,2,0);
  await input.press('Shift+Tab');await direct('第一 <&>');await history(page,2,0);
  // A rejected edit never advances or loses the draft.
  await input.fill('');await input.press('Tab');
  await until(async()=>assert.match(await field(page,'directTextError').innerText(),/空の文章/));
  assert.equal(await input.inputValue(),'');assert.equal(await dialog.isVisible(),true);
  assert.equal(await source(page),changed);
  await input.fill('第一 <&>');await input.press('Shift+Tab');
  await dialog.waitFor({state:'hidden'});await status(page,'status',/表の端/);await history(page,2,0);
  await doubleClickText(page,'#d');await direct('四');
  await input.press('Tab');await dialog.waitFor({state:'hidden'});await status(page,'status',/対応していません/);
  await history(page,2,0);assert.equal(await source(page),changed);
  await click(page,'undo');await ready(page);assert.equal(await source(page),raw.replace('>一<','>第一 &lt;&amp;&gt;<'));
  await click(page,'redo');await ready(page);assert.equal(await source(page),changed);
  assert.equal((await download(page,'cell-tab_編集済.html')).toString(),changed);
  // Normal paragraph Tab remains native dialog focus navigation, not table commit.
  await doubleClickText(page,'#other');await direct('別の文章');await input.press('Tab');
  assert.equal(await dialog.isVisible(),true);assert.equal(await source(page),changed);
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await history(page,2,0);

  // A cell may intersect the viewport but be entirely clipped by an ancestor.
  const clipped=html('<style>body{margin:0}#clip{width:120px;overflow:clip}table{border-collapse:collapse;table-layout:fixed;width:240px}td{padding:0;height:36px;text-align:left}</style><div id="clip"><table><tr><td id="visible">見える</td><td id="clipped">見えない</td></tr></table></div>');
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'cell-clip.html',clipped)]);
  await doubleClickText(page,'#visible');await direct('見える');
  await input.press('Tab');await dialog.waitFor({state:'hidden'});
  await status(page,'status',/安全に照合できない/);
  assert.equal(await dialog.isVisible(),false);
  assert.equal(await source(page),clipped);await history(page,0,0);
  // An empty cell behind the same clip must not receive the inspector focus.
  const clippedEmpty=clipped.replace('>見えない</td>','></td>');
  await loadPayload(page,'cell-clip-empty.html',clippedEmpty);
  await doubleClickText(page,'#visible');await direct('見える');
  await input.press('Tab');await dialog.waitFor({state:'hidden'});
  await status(page,'status',/安全に照合できない/);
  assert.equal(await empty.isVisible(),false);
  assert.equal(await source(page),clippedEmpty);await history(page,0,0);
  // A genuinely scrollable table must remain navigable.
  const scrollable=clipped.replace('overflow:clip','overflow:auto');
  await loadPayload(page,'cell-scroll.html',scrollable);
  await doubleClickText(page,'#visible');await direct('見える');
  await input.press('Tab');await direct('見えない');
  assert.ok(await preview(page).locator('#clip').evaluate(el=>el.scrollLeft)>0);
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await history(page,0,0);assert.equal(await source(page),scrollable);

  // Hold the single token-bound reply, then select the SAME destination
  // by a new user action. Replaying stale and duplicate replies must do nothing.
  const race=html('<style>td{min-width:100px;height:36px}</style><table><tr><td id="first">元のセル</td><td id="next">隣のセル</td></tr></table>');
  await loadPayload(page,'cell-race.html',race);
  await page.evaluate(()=>{window.qaHoldCellReply=true});
  await doubleClickText(page,'#first');await direct('元のセル');
  await input.press('Tab');await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(()=>window.qaCellReplies.length===1);
  // Prove the reply was held before the application could consume it.
  assert.equal(await dialog.isVisible(),false);
  assert.equal(await page.evaluate(()=>selected?.old),'元のセル');
  assert.equal(await page.evaluate(()=>cellEditRequest?.token===window.qaCellReplies[0].data.cellToken),true);
  await pick(page,'#next','隣のセル');
  assert.equal(await page.evaluate(()=>cellEditRequest===null),true);
  await page.evaluate(()=>{window.dispatchEvent(window.qaCellReplies[0]);window.dispatchEvent(window.qaCellReplies[0])});
  assert.equal(await dialog.isVisible(),false);
  assert.equal(await source(page),race);await history(page,0,0);
  // A current reply is accepted exactly once.
  await doubleClickText(page,'#first');await direct('元のセル');
  await page.evaluate(()=>{window.qaHoldCellReply=true});
  await input.press('Tab');await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(()=>window.qaCellReplies.length===2);
  assert.equal(await dialog.isVisible(),false);
  // An old token must not consume or invalidate the current request.
  await page.evaluate(()=>window.dispatchEvent(window.qaCellReplies[0]));
  assert.equal(await dialog.isVisible(),false);
  assert.equal(await page.evaluate(()=>cellEditRequest?.token===window.qaCellReplies[1].data.cellToken),true);
  await page.evaluate(()=>window.dispatchEvent(window.qaCellReplies[1]));
  await direct('隣のセル');
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await page.evaluate(()=>{window.dispatchEvent(window.qaCellReplies[1]);window.dispatchEvent(window.qaCellReplies[0])});
  assert.equal(await dialog.isVisible(),false);
  assert.equal(await source(page),race);await history(page,0,0);
});

test('186 追加した空欄セルの直接入力・取消・原本照合・保存と履歴',async page=>{
  const raw=html('<style>td,th{min-width:90px;height:36px}</style><table id="cells"><thead><tr><th id="head" style="text-align:right">見出し</th></tr></thead><tbody><tr><td id="body">本文</td></tr></tbody></table>');
  await loadPayload(page,'empty-direct.html',raw);
  const dialog=field(page,'directTextDialog'),input=field(page,'directTextValue');
  const open=async cell=>{
    await cell.dblclick();
    await until(async()=>{assert.equal(await dialog.isVisible(),true);assert.equal(await input.inputValue(),'');});
  };
  await pick(page,'#head','見出し');
  await clickTableStructure(page,'column-after');await tableApplied(page);
  const withColumn=await source(page);
  const header=preview(page).locator('#cells thead th').last();
  await open(header);
  await input.fill('取消');await input.press('Escape');await dialog.waitFor({state:'hidden'});
  assert.equal(await source(page),withColumn);await history(page,1,0);
  await header.click();
  await until(async()=>assert.equal(await page.evaluate(()=>selected?.tag==='th'&&selected.table?.empty),true));
  await page.keyboard.press('Enter');await until(async()=>assert.equal(await dialog.isVisible(),true));
  await input.fill('日本語 <&>');await input.press('Control+Enter');await dialog.waitFor({state:'hidden'});
  await history(page,2,0);
  const withHeader=withColumn.replace(/(<th[^>]*>)<\/th>/,'$1日本語 &lt;&amp;&gt;</th>');
  assert.equal(await source(page),withHeader);
  await pick(page,'#body','本文');await clickTableStructure(page,'row-after');await tableApplied(page);
  const withRow=await source(page);
  const added=preview(page).locator('#cells tbody tr').last().locator('td').first();
  await open(added);await input.fill('追加行');await input.press('Control+Enter');await dialog.waitFor({state:'hidden'});
  const changed=withRow.replace('<tr><td></td><td></td></tr>','<tr><td>追加行</td><td></td></tr>');
  assert.notEqual(changed,withRow);assert.equal(await source(page),changed);
  await history(page,4,0);
  await click(page,'undo');await ready(page);assert.equal(await source(page),withRow);
  await click(page,'redo');await ready(page);assert.equal(await source(page),changed);
  const saved=await download(page,'empty-direct_編集済.html');
  assert.equal(saved.toString(),changed);
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'empty-reopened.html',saved)]);
  assert.equal(await preview(page).locator('#cells thead th').last().textContent(),'日本語 <&>');
  assert.equal(await added.textContent(),'追加行');
  const last=preview(page).locator('#cells tbody tr').last().locator('td').last();
  await open(last);await input.fill('保持する下書き');
  await (await frame(page)).evaluate(()=>document.querySelector('#body').textContent='表示だけ変更');
  await input.press('Control+Enter');
  await until(async()=>assert.match(await field(page,'directTextError').innerText(),/元ソースが一致しない/));
  assert.equal(await input.inputValue(),'保持する下書き');assert.equal(await source(page),changed);await history(page,0,0);
  await input.press('Escape');await dialog.waitFor({state:'hidden'});
  const unsupported=html('<style>td{min-width:100px;height:36px}</style><table><tr><td id="merged" colspan="2"></td></tr></table>');
  await loadPayload(page,'empty-merged.html',unsupported);
  await preview(page).locator('#merged').dblclick();await status(page,'tablePosition',/結合指定/);
  assert.equal(await dialog.isVisible(),false);assert.equal(await source(page),unsupported);await history(page,0,0);
});

// Issue #65: source reloads preserve the work location, but must not
// restore an unrelated nested scroller or deleted page.
test('184 HTMLソースの手動・自動反映と履歴でスクロール・入力位置を維持する',async page=>{
  const raw=html('<style>body{margin:0;min-width:2400px;min-height:3200px}'+
    '.scroll{width:240px;height:120px;overflow:auto}.content{width:750px;height:650px}</style>\n'+
    '<div style="height:600px"></div>\n<div id="scroller" class="scroll"><div class="content"><p id="edit">初期値</p></div></div>\n'+
    Array.from({length:100},(_,i)=>'<p>確認 '+i+' '+ '長い文章'.repeat(30)+'</p>').join('\n'));
  await loadPayload(page,'code-scroll.html',raw);
  await openDetails(page,'codePanel');
  await field(page,'zoomLevel').selectOption('1');
  await settledLoad(page);
  const code=field(page,'code');
  const offsets=()=>frame(page).then(f=>f.evaluate(()=>[scrollX,scrollY,document.querySelector('#scroller').scrollLeft,document.querySelector('#scroller').scrollTop]));
  const expectOffsets=expected=>until(async()=>assert.deepEqual(await offsets(),expected));
  const f=await frame(page);
  await f.evaluate(()=>{
    window.scrollTo(120,650);
    document.querySelector('#scroller').scrollTo(100,180);
  });
  await expectOffsets([120,650,100,180]);
  await page.waitForFunction(()=>previewScroll?.x===120&&previewScroll?.y===650&&
    previewScroll.items.some(item=>item.id==='scroller'&&item.x===100&&item.y===180));
  const setDraft=async value=>{
    await code.focus();
    return code.evaluate((el,value)=>{
      el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));
      const start=value.indexOf('確認 60');
      el.setSelectionRange(start,start+4,'backward');
      el.scrollTop=500;el.scrollLeft=80;
      return [el.selectionStart,el.selectionEnd,el.selectionDirection,el.scrollTop,el.scrollLeft];
    },value);
  };
  const inputPosition=()=>code.evaluate(el=>[el.selectionStart,el.selectionEnd,el.selectionDirection,el.scrollTop,el.scrollLeft]);
  const first=raw.replace('初期値','手動更新');
  const manualPosition=await setDraft(first);
  assert.ok(manualPosition[3]>0);
  await click(page,'codeApply');await settledLoad(page);
  assert.equal(await source(page),first);
  await expectOffsets([120,650,100,180]);
  assert.deepEqual(await inputPosition(),manualPosition);
  await field(page,'codeLive').check();
  let previous=first;
  for(const value of ['自動更新','自動更新の続き']){
    const next=first.replace('手動更新',value);
    const livePosition=await setDraft(next);
    await until(async()=>assert.equal(await source(page),next));
    await settledLoad(page);
    await expectOffsets([120,650,100,180]);
    assert.deepEqual(await inputPosition(),livePosition);
    assert.equal(await code.evaluate(el=>document.activeElement===el),true);
    previous=next;
  }
  await field(page,'codeLive').uncheck();
  await click(page,'undo');await settledLoad(page);
  assert.notEqual(await source(page),previous);
  await expectOffsets([120,650,100,180]);
  await click(page,'redo');await settledLoad(page);
  assert.equal(await source(page),previous);
  await expectOffsets([120,650,100,180]);
  // Insert another scroller at the old path. Do not transfer its offsets.
  const shifted=previous.replace('<div id="scroller"','<div id="new" class="scroll"><div class="content">別の枠</div></div><div id="scroller"');
  await code.fill(shifted);await click(page,'codeApply');await settledLoad(page);
  await until(async()=>assert.deepEqual(await (await frame(page)).evaluate(()=>['new','scroller'].map(id=>{
    const el=document.getElementById(id);return [el.scrollLeft,el.scrollTop];
  })),[[0,0],[0,0]]));
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'code-scroll-new.html',raw)]);
  await expectOffsets([0,0,0,0]);
});

test('185 HTMLソース反映で静的ページを維持し構造変更時は初期表示に戻す',async page=>{
  const middle='<section class="slide"><p id="p2">2枚目</p></section>';
  const raw=staticDeck('<p id="p2">2枚目</p>');
  await loadPayload(page,'code-pages.html',raw);
  await staticPage(page,1,3);
  await click(page,'pageNext');await staticPage(page,2,3);
  await openDetails(page,'codePanel');
  const code=field(page,'code'),edited=raw.replace('2枚目','2枚目・更新');
  await code.fill(edited);await click(page,'codeApply');await settledLoad(page);
  await staticPage(page,2,3);
  assert.equal(await preview(page).locator('#p2').innerText(),'2枚目・更新');
  await click(page,'undo');await settledLoad(page);await staticPage(page,2,3);
  assert.equal(await source(page),raw);
  await click(page,'redo');await settledLoad(page);await staticPage(page,2,3);
  assert.equal(await source(page),edited);
  await field(page,'codeLive').check();
  const live=edited.replace('2枚目・更新','2枚目・自動');
  await code.fill(live);await until(async()=>assert.equal(await source(page),live));
  await settledLoad(page);await staticPage(page,2,3);
  await field(page,'codeLive').uncheck();
  // Original reset is a different history operation: both directions reset the page.
  await Promise.all([answer(page,true,/原本に戻しますか/),clickReset(page)]);
  await settledLoad(page);await staticPage(page,1,3);
  assert.equal(await source(page),raw);
  await click(page,'pageNext');await staticPage(page,2,3);
  await click(page,'undo');await settledLoad(page);await staticPage(page,1,3);
  assert.equal(await source(page),live);
  await click(page,'pageNext');await staticPage(page,2,3);
  await click(page,'redo');await settledLoad(page);await staticPage(page,1,3);
  assert.equal(await source(page),raw);
  await click(page,'undo');await settledLoad(page);await staticPage(page,1,3);
  assert.equal(await source(page),live);
  await click(page,'pageNext');await staticPage(page,2,3);
  const deleted=live.replace(middle.replace('2枚目','2枚目・自動'),'');
  assert.notEqual(deleted,live);
  await code.fill(deleted);await click(page,'codeApply');await settledLoad(page);
  await staticPage(page,1,2);
  assert.equal(await source(page),deleted);
  assert.equal(await preview(page).locator('#p2').count(),0);
  await status(page,'status',/ページ構造が変わったため初期表示/);
});

test('208 中央・右揃え、資料内フォントの切り分け、空欄セルのインライン編集',async page=>{
  const raw=html('<style>'+qaFontCss+'body{margin:32px;font:20px/28px sans-serif}'+
    '#web{font-family:"qa",sans-serif}#fallback{font-family:serif,QA}'+
    'p,td,th{border:2px solid black;padding:4px 24px 4px 8px}p{width:340px}td,th{width:120px;height:44px}'+
    '.center{text-align:center}.right{text-align:right}.left{text-align:left}</style>'+
    '<h2 id="web">WEB</h2><p id="fallback">Font</p><p id="title" class="center">令和8年度</p>'+
    '<p id="end" style="text-align:end">123</p><p id="left">左揃え</p>'+
    '<p class="center" id="wrapCenter" style="width:80px">ABC DEF GHI JKL MNO PQR STU</p>'+
    '<p class="right" id="wrapRight" style="width:80px">ABC DEF GHI JKL MNO PQR STU</p>'+
    '<div style="float:left;width:100px;height:60px;background:red;pointer-events:none"></div>'+
    '<p class="right" id="floatRight">123</p><p class="right" id="cleared" style="clear:both">456</p>'+
    '<table style="border-collapse:collapse"><tr><td id="thick" style="text-align:right;border:8px solid">123</td>'+
    '<td id="blank" style="text-align:center;border:8px solid;border-left-width:14px"></td></tr></table>'+
    '<table><tr><th class="left"></th><th class="center"></th><th class="right"></th></tr>'+
    '<tr><td class="left"></td><td class="center"></td><td class="right"></td></tr></table>');
  await loadPayload(page,'aligned.html',raw);
  const dialog=field(page,'directTextDialog'),input=field(page,'directTextValue');
  async function check(selector,align,empty=false){
    const target=preview(page).locator(selector);
    if(empty)await target.dblclick();
    else await doubleClickText(page,selector);
    await dialog.waitFor({state:'visible'});
    assert.equal(await dialog.evaluate(el=>el.classList.contains('inlineEdit')),!!align,selector);
    if(!align){
      assert.equal(await input.evaluate(el=>el.style.textAlign),'',selector);
      return;
    }
    assert.equal(await input.evaluate(el=>getComputedStyle(el).textAlign),align,selector);
    const edges=await target.evaluate(el=>{
      const b=el.getBoundingClientRect(),s=getComputedStyle(el);
      // The shared 14px border wins over the neighboring 8px border.
      if(el.id==='thick')return [b.left+4+8,b.right-7-24];
      if(el.id==='blank')return [b.left+7+8,b.right-4-24];
      return [b.left+parseFloat(s.borderLeftWidth)+parseFloat(s.paddingLeft),
        b.right-parseFloat(s.borderRightWidth)-parseFloat(s.paddingRight)];
    });
    const [left,right]=await Promise.all(edges.map(x=>previewClientPoint(page,{x,y:0})));
    const box=await input.boundingBox();
    assert.ok(Math.abs(box.x+1-left.x)<2&&Math.abs(box.x+box.width-1-right.x)<2,selector);
  }
  async function close(key='Escape'){
    await input.press(key);await dialog.waitFor({state:'hidden'});
  }
  for(const zoom of ['1','0.5']){
    await field(page,'zoomLevel').selectOption(zoom);
    await check('#title','center');await input.fill('令和10年度');await close();
    await check('#end','right');await close();
    await check('#left','left');await close();
  }
  for(const selector of ['#web','#fallback','#wrapCenter','#wrapRight']){
    await check(selector,null);await close();
  }
  await field(page,'zoomLevel').selectOption('1');
  await check('#end','right');await close();
  await check('#floatRight',null);await close();
  await check('#cleared','right');await close();
  await check('#thick','right');await close();
  await check('#blank','center',true);await close();
  for(const tag of ['th','td'])for(const align of ['left','center','right']){
    await check(tag+'.'+align,align,true);
    assert.equal(await input.inputValue(),'');
    await close('Control+Enter');
  }
  await history(page,0,0);assert.equal(await source(page),raw);
  await check('td.right','right',true);await input.fill('1200');await close('Control+Enter');
  await ready(page);await check('td.right','right');await input.fill('12000');await close('Control+Enter');
  await ready(page);await history(page,2,0);
  const changed=raw.replace('<td class="right"></td>','<td class="right">12000</td>');
  assert.equal(await source(page),changed);
  await click(page,'undo');await ready(page);assert.equal(await preview(page).locator('td.right').textContent(),'1200');
  await click(page,'redo');await ready(page);assert.equal(await source(page),changed);
  const saved=await download(page,'aligned_編集済.html');
  assert.equal(saved.toString(),changed);
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'aligned-reopened.html',saved)]);
  await check('td.right','right');assert.equal(await input.inputValue(),'12000');await close();
});

clipboardTest('209 同じ語・強調・リンクの部分インライン編集、幅超過、保存と再読込',async page=>{
  const raw=html('<style>body{margin:32px;font:20px/32px sans-serif}#wrap{width:66px}</style>'+
    '<p id="mix">同じ<strong>同じ</strong>同じ<em>斜体</em><span style="color:#13579b">青文字</span>'+
    '<a href="https://example.invalid/?a=1&amp;b=2" target="_blank" title="同じ" style="text-decoration:underline dotted #a12345">同じ</a>末尾</p>'+
    '<p id="line" style="color:#123456;text-decoration:underline dashed">前<span style="color:red">部分</span>後</p>'+
    '<p id="wrap">前<strong>折り返しあり</strong>後</p><p id="nest">前<span><em>入れ子</em></span>後</p>');
  await loadPayload(page,'mixed.html',raw);
  const dialog=field(page,'directTextDialog'),input=field(page,'directTextValue');
  const inline=()=>dialog.evaluate(el=>el.classList.contains('inlineEdit'));
  async function open(selector,index,value,expected=true){
    await doubleClickText(page,selector,index);
    await dialog.waitFor({state:'visible'});
    assert.equal(await input.inputValue(),value);
    assert.equal(await inline(),expected,selector+' '+index);
    if(!expected)return;
    const [x,right]=await preview(page).locator(selector).evaluate((el,i)=>{
      const r=document.createRange();r.selectNodeContents(el.childNodes[i]);
      const b=r.getBoundingClientRect();return [b.left,b.right];
    },index);
    const a=await previewClientPoint(page,{x,y:0}),b=await previewClientPoint(page,{x:right,y:0});
    const box=await input.boundingBox();
    assert.ok(Math.abs(box.x+1-a.x)<1.5&&Math.abs(box.x+box.width-1-b.x)<1.5,selector);
  }
  async function close(key='Escape'){
    await input.press(key);await dialog.waitFor({state:'hidden'});
  }
  for(const zoom of ['0.5','1']){
    await field(page,'zoomLevel').selectOption(zoom);
    await open('#mix strong',0,'同じ');
    await input.fill('短');assert.ok(await inline());await close();
    await open('#mix',2,'同じ');await close();
  }
  // Both runs include this exact edge. Wait for the iframe's selection message.
  const boundary=await preview(page).locator('#mix strong').evaluate(el=>{
    const b=el.getBoundingClientRect();return {x:b.left,y:b.top+b.height/2};
  });
  const point=await previewClientPoint(page,boundary);
  await page.mouse.dblclick(point.x,point.y);
  await preview(page).locator('#mix').evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  assert.equal(await dialog.isVisible(),false);
  await open('#wrap strong',0,'折り返しあり',false);await close();
  await open('#nest em',0,'入れ子',false);await close();
  await open('#mix',0,'同じ');
  await input.dispatchEvent('compositionstart');
  await input.fill('変換中の長い文字列');
  await input.evaluate(el=>el.setSelectionRange(1,4,'backward'));
  assert.ok(await inline());
  await input.dispatchEvent('compositionend');
  assert.equal(await inline(),false);
  assert.deepEqual(await input.evaluate(el=>[el.value,el.selectionStart,el.selectionEnd,el.selectionDirection,el===document.activeElement]),
    ['変換中の長い文字列',1,4,'backward',true]);
  await close();
  await open('#line span',0,'部分');
  assert.deepEqual(await input.evaluate(el=>{
    const css=getComputedStyle(el);return [css.textDecorationStyle,css.textDecorationColor];
  }),['dashed','rgb(18, 52, 86)']);
  await close();
  await open('#mix a',0,'同じ');
  assert.deepEqual(await input.evaluate(el=>{
    const css=getComputedStyle(el);return [css.textDecorationStyle,css.textDecorationColor];
  }),['dotted','rgb(161, 35, 69)']);
  await input.fill('');await input.press('Control+Enter');
  await status(page,'directTextError',/空の文章/);await close();
  await history(page,0,0);assert.equal(await source(page),raw);
  let expected=raw;
  for(const [selector,index,old,value,from,to,property,style] of [
    ['#mix',2,'同じ','後方','</strong>同じ','</strong>後方'],
    ['#mix strong',0,'同じ','太字','<strong>同じ','<strong>太字','fontWeight','700'],
    ['#mix em',0,'斜体','斜','<em>斜体','<em>斜','fontStyle','italic'],
    ['#mix span',0,'青文字','色付き','青文字','色付き','color','rgb(19, 87, 155)'],
    ['#mix a',0,'同じ','詳細','同じ</a>','詳細</a>','textDecorationLine','underline']
  ]){
    await open(selector,index,old);
    if(property)assert.equal(await input.evaluate((el,key)=>getComputedStyle(el)[key],property),style);
    await input.fill(value);await close('Control+Enter');await ready(page);
    expected=expected.replace(from,to);
    assert.equal(await source(page),expected);
  }
  await history(page,5,0);
  assert.equal((await frame(page)).url(),'about:srcdoc');
  assert.equal(await preview(page).locator('a[href]').count(),0);
  assert.equal(page.context().pages().length,1);
  await click(page,'undo');await ready(page);await history(page,4,1);
  assert.equal(await source(page),expected.replace('詳細</a>','同じ</a>'));
  await click(page,'redo');await ready(page);assert.equal(await source(page),expected);
  await open('#mix',6,'末尾');
  const pasted='<b>追加</b>&長い文章';
  await copyImageToClipboard(page,20,20,pasted);await input.selectText();await page.keyboard.press('Control+v');
  assert.equal(await inline(),false);assert.equal(await input.inputValue(),pasted);
  await close('Control+Enter');await ready(page);
  expected=expected.replace('末尾','&lt;b&gt;追加&lt;/b&gt;&amp;長い文章');
  await history(page,6,0);
  const saved=await download(page,'mixed_編集済.html');assert.equal(saved.toString(),expected);
  await Promise.all([answer(page,true,/破棄/),loadPayload(page,'reopened.html',saved)]);
  assert.equal(await source(page),expected);
  await open('#mix a',0,'詳細');await close();
  // An indistinguishable replacement in the preview is still a different node.
  await open('#mix strong',0,'太字');
  await input.fill('更新');
  await preview(page).locator('#mix strong').evaluate(el=>el.firstChild.replaceWith(el.firstChild.cloneNode()));
  await input.press('Control+Enter');await status(page,'directTextError',/入力は保持しています/);
  assert.equal(await input.inputValue(),'更新');assert.equal(await source(page),expected);
  await close();await history(page,0,0);
});

test('189 文章の直接編集ポップアップを元の文字から離して配置し縦横リサイズできる', async page => {
  await page.setViewportSize({width:1440,height:900});
  const raw=html('<style>body{margin:0;height:2100px;font:24px sans-serif}p{position:fixed;width:260px;margin:0;text-align:center;text-shadow:1px 1px gray}'+
    '#upper{top:20px;left:12px}#lower{right:12px;bottom:8px}#scrolled{position:absolute;top:1500px;left:12px}</style>'+
    '<p id="upper">上の文章</p><p id="lower">画面端の文章</p><p id="scrolled">スクロール先の文章</p>');
  await loadPayload(page,'direct-popup.html',raw);
  const dialog=field(page,'directTextDialog'),input=field(page,'directTextValue'),handle=field(page,'directTextResize');
  async function openPopup(selector,side){
    const text=await preview(page).locator(selector).evaluate(el=>{
      const range=document.createRange();
      range.selectNodeContents(el);
      const r=range.getBoundingClientRect();
      return {top:{x:r.left,y:r.top},bottom:{x:r.right,y:r.bottom}};
    });
    const top=await previewClientPoint(page,text.top),bottom=await previewClientPoint(page,text.bottom);
    await doubleClickText(page,selector);
    await dialog.waitFor({state:'visible'});
    assert.equal(await dialog.evaluate(el=>el.classList.contains('inlineEdit')),false);
    const box=await dialog.boundingBox();
    assert.ok(side==='below'?box.y>=bottom.y:box.y+box.height<=top.y, `Popup should open ${side} the original text`);
    return {top,bottom};
  }
  async function drag(dx,dy){
    const {x,y,width,height}=await handle.boundingBox();
    const start={x:x+width/2,y:y+height/2};
    await page.mouse.move(start.x,start.y);
    await page.mouse.down();
    await page.mouse.move(start.x+dx,start.y+dy,{steps:4});
    await page.mouse.up();
  }
  async function checkControls(){
    const {x,y,width,height}=await dialog.boundingBox();
    const viewport=page.viewportSize();
    assert.ok(x>=0&&y>=0&&x+width<=viewport.width&&y+height<=viewport.height,'Popup should stay in the viewport');
    for(const id of ['directTextValue','directTextResize','directTextApply','directTextCancel']){
      assert.equal(await reachable(page,id),true,id+' must remain reachable');
    }
  }

  await field(page,'zoomLevel').selectOption('0.5');
  const {bottom}=await openPopup('#upper','below');
  const draft='修正する文章\nまだ確定していません';
  await input.fill(draft);
  await input.evaluate(el=>el.setSelectionRange(2,5));
  const initial=await dialog.boundingBox(),initialInput=await input.boundingBox();
  await drag(100,0);
  const wider=await dialog.boundingBox(),widerInput=await input.boundingBox();
  assert.ok(wider.width>=initial.width+90&&widerInput.width>=initialInput.width+90);
  assert.ok(Math.abs(wider.height-initial.height)<=2);
  await drag(0,85);
  const taller=await dialog.boundingBox(),tallerInput=await input.boundingBox();
  assert.ok(taller.height>=wider.height+75&&tallerInput.height>=widerInput.height+75);
  assert.ok(Math.abs(taller.width-wider.width)<=2);
  await drag(-45,-35);
  const smaller=await dialog.boundingBox();
  assert.ok(smaller.width<=taller.width-35&&smaller.height<=taller.height-25);
  assert.ok(smaller.y>=bottom.y,'Resize should leave the original text visible when there is room');
  assert.deepEqual(await input.evaluate(el=>[document.activeElement===el,el.selectionStart,el.selectionEnd]),[true,2,5]);
  assert.equal(await input.inputValue(),draft);
  assert.equal(await source(page),raw);
  await history(page,0,0);
  await checkControls();

  await page.setViewportSize({width:480,height:540});
  await until(checkControls);
  assert.equal(await input.inputValue(),draft);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await source(page),raw);
  await history(page,0,0);

  await field(page,'zoomLevel').selectOption('1.5');
  await openPopup('#lower','above');
  const reopened=await dialog.boundingBox();
  const resized=await input.boundingBox();
  await input.fill('画面端で確定');
  await drag(480,540);
  assert.equal(await input.inputValue(),'画面端で確定');
  assert.ok((await dialog.boundingBox()).width>=reopened.width);
  assert.ok((await input.boundingBox()).height>resized.height);
  await checkControls();
  assert.equal(await source(page),raw);
  await history(page,0,0);
  await page.mouse.click(1,1);
  await dialog.waitFor({state:'hidden'});
  await history(page,1,0);
  assert.equal(await source(page),raw.replace('画面端の文章','画面端で確定'));

  await page.setViewportSize({width:1440,height:900});
  await field(page,'zoomLevel').selectOption('1');
  const scrolled=preview(page).locator('#scrolled');
  await scrolled.scrollIntoViewIfNeeded();
  assert.ok(await scrolled.evaluate(el=>el.ownerDocument.scrollingElement.scrollTop)>0);
  await openPopup('#scrolled','below');
  const beforeKeys=await dialog.boundingBox();
  await handle.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  const afterKeys=await dialog.boundingBox();
  assert.ok(afterKeys.width>beforeKeys.width&&afterKeys.height>beforeKeys.height);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await history(page,1,0);
});

test('187 PDF print handoff, source and drafts', async page=>{
  // Stub only the OS print dialog. Inspect the actual prepared iframe
  // inputs and lifecycle; case 188 checks actual headless PDF output.
  await page.evaluate(()=>{
    window.qaPrints=[];
    window.qaPrintMock=()=>{
      const area=document.getElementById('pdfPrintArea');
      window.qaPrints.push({printing:area?.hasAttribute('data-printing'),
        slides:area?.hasAttribute('data-slides'),flowPages:area?.hasAttribute('data-flow-pages'),
        frames:Array.from(area?.querySelectorAll('iframe')||[],f=>({sandbox:f.getAttribute('sandbox'),markup:f.srcdoc,height:f.style.height,zoom:f.style.zoom,width:f.style.width,clientWidth:f.clientWidth,clientHeight:f.clientHeight,outerWidth:f.getBoundingClientRect().width,outerHeight:f.getBoundingClientRect().height}))});
    };
    window.print=window.qaPrintMock;
  });
  // The harness opens the real built-in sample.
  await staticPage(page,1,5);
  const sampleBefore=await page.evaluate(()=>({source,original,saved,history:editHistory.state()}));
  await click(page,'pdfSave');
  await until(async()=>assert.equal(await page.evaluate(()=>window.qaPrints.length),1),35000);
  const sampleHandoff=await page.evaluate(()=>window.qaPrints[0]);
  assert.equal(sampleHandoff.frames.length,5);
  for(const f of sampleHandoff.frames){
    assert.equal(f.sandbox,'');assert.equal(f.clientWidth,parseFloat(f.width));
    assert.equal(f.clientHeight,parseFloat(f.height));
    assert.ok(f.outerWidth<=1000.5&&f.outerHeight<=680.5);
  }
  const sampleOrder=await page.evaluate(()=>window.qaPrints[0].frames.map(f=>new DOMParser().parseFromString(f.markup,'text/html').querySelector('.slide.on .step').textContent.slice(0,7)));
  assert.deepEqual(sampleOrder,['01 / 05','02 / 05','03 / 05','04 / 05','05 / 05']);
  assert.deepEqual(await page.evaluate(()=>({source,original,saved,history:editHistory.state()})),sampleBefore);
  assert.equal(await field(page,'pdfPrintArea').count(),0);
  await page.evaluate(()=>{window.qaPrints=[]});
  const raw='<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}.slide{display:none;width:800px;height:450px}.slide.on{display:block}@media print{.slide{display:block!important}}</style></head><body>'+
    '<section class="slide on"><p>FIRST-END</p></section><section class="slide"><p>SECOND-END</p></section><section class="slide"><p>THIRD-END</p></section>'+
    '<script>document.body.setAttribute("data-executed","yes")<\/script></body></html>';
  await loadPayload(page,'pdf-slides.html',raw);
  await staticPage(page,1,3);
  await click(page,'pageNext');await staticPage(page,2,3);
  await openDetails(page,'codePanel');
  const updated=raw.replace('SECOND-END','SECOND-EDITED-END');
  await field(page,'code').fill(updated);
  await click(page,'pdfSave');
  assert.equal(await page.evaluate(()=>window.qaPrints.length),0);
  assert.equal(await field(page,'code').inputValue(),updated);
  assert.equal(await source(page),raw);
  await click(page,'codeApply');await settledLoad(page);
  const before=await page.evaluate(()=>({source,original,saved,history:editHistory.state(),index:pageState.index}));
  await Promise.all([answer(page,false,/印刷用CSS.*欠け.*全ページ/),click(page,'pdfSave')]);
  await status(page,'status',/PDF保存を取り消しました/);
  assert.equal(await page.evaluate(()=>window.qaPrints.length),0);
  assert.equal(await field(page,'pdfPrintArea').count(),0);
  assert.equal(await page.evaluate(()=>pdfJob),null);
  assert.equal(await field(page,'pdfSave').isEnabled(),true);
  assert.deepEqual(await page.evaluate(()=>({source,original,saved,history:editHistory.state(),index:pageState.index})),before);
  await Promise.all([answer(page,true,/印刷用CSS.*欠け.*全ページ/),click(page,'pdfSave')]);
  await until(async()=>assert.equal(await page.evaluate(()=>window.qaPrints.length),1),15000);
  const print=await page.evaluate(()=>{
    const p=window.qaPrints[0];
    return {printing:p.printing,slides:p.slides,frames:p.frames.map(f=>{
      const doc=new DOMParser().parseFromString(f.markup,'text/html');
      return {sandbox:f.sandbox,visible:doc.querySelector('.slide.on')?.textContent,
        inactive:Array.from(doc.querySelectorAll('.slide:not(.on)'),el=>el.style.display),
        scripts:doc.querySelectorAll('script').length,executed:doc.body.hasAttribute('data-executed'),
        csp:doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content};
    })};
  });
  assert.equal(print.printing,true);assert.equal(print.slides,true);
  assert.deepEqual(print.frames.map(f=>f.visible),['FIRST-END','SECOND-EDITED-END','THIRD-END']);
  for(const f of print.frames){assert.equal(f.sandbox,'');assert.deepEqual(f.inactive,['none','none']);assert.equal(f.scripts,0);assert.equal(f.executed,false);assert.match(f.csp,/script-src 'none'/);assert.match(f.csp,/connect-src 'none'/)}
  assert.deepEqual(await page.evaluate(()=>({source,original,saved,history:editHistory.state(),index:pageState.index})),before);
  assert.equal(await field(page,'pdfPrintArea').count(),0);
  await click(page,'undo');await settledLoad(page);assert.equal(await source(page),raw);
  await click(page,'redo');await settledLoad(page);assert.equal(await source(page),updated);
  await Promise.all([answer(page,true,/印刷用CSS.*欠け.*全ページ/),click(page,'pdfSave')]);await until(async()=>assert.equal(await page.evaluate(()=>window.qaPrints.length),2),15000);
  assert.equal(await field(page,'pdfPrintArea').count(),0);
  assert.deepEqual(await download(page,'pdf-slides_編集済.html'),Buffer.from(updated));
  await Promise.all([answer(page,true,/信頼できる資料ですか/),click(page,'trusted')]);await settledLoad(page);
  await click(page,'pdfSave');await status(page,'status',/資料のJSを停止/);
  assert.equal(await page.evaluate(()=>window.qaPrints.length),2);
  await click(page,'safe');await settledLoad(page);
  const single=html('<h1>SINGLE-END</h1>');
  // HTML download does not redefine the original. Confirm the existing
  // discard protection explicitly instead of letting Playwright dismiss it.
  assert.equal(await page.evaluate(()=>source!==saved),true);
  await Promise.all([answer(page,false,/原本との差分や未反映の入力を破棄/),loadPayload(page,'pdf-single.html',single,false)]);
  assert.equal(await source(page),updated);
  assert.equal(await field(page,'fileName').innerText(),'pdf-slides.html');
  await Promise.all([answer(page,true,/原本との差分や未反映の入力を破棄/),loadPayload(page,'pdf-single.html',single)]);
  await click(page,'pdfSave');await until(async()=>assert.equal(await page.evaluate(()=>window.qaPrints.length),3),15000);
  assert.equal(await page.evaluate(()=>window.qaPrints[2].frames.length),1);
  assert.match(await page.evaluate(()=>window.qaPrints[2].frames[0].markup),/SINGLE-END/);
  const flow=html(Array.from({length:30},(_,i)=>'<p style="height:85px;margin:0">FLOW-'+String(i+1).padStart(2,'0')+'</p>').join('')+'<p>FLOW-END</p>');
  await loadPayload(page,'pdf-flow.html',flow);
  await click(page,'pdfSave');await until(async()=>assert.equal(await page.evaluate(()=>window.qaPrints.length),4),15000);
  const output=await page.evaluate(()=>window.qaPrints[3]);
  assert.equal(output.slides,false);assert.equal(output.flowPages,true);assert.equal(output.frames.length,3);
  const flowVisible=await page.evaluate(()=>window.qaPrints[3].frames.map(frame=>{
    const doc=new DOMParser().parseFromString(frame.markup,'text/html');
    return {text:Array.from(doc.body.children).filter(el=>el.style.display!=='none').map(el=>el.textContent),
      scripts:doc.querySelectorAll('script').length,csp:doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content};
  }));
  const expectedMarkers=Array.from({length:30},(_,i)=>'FLOW-'+String(i+1).padStart(2,'0')).concat('FLOW-END');
  assert.deepEqual(flowVisible.flatMap(f=>f.text),expectedMarkers);
  assert.deepEqual(flowVisible.map(f=>f.text.length),[11,11,9]);
  for(const [i,frame] of output.frames.entries()){
    assert.equal(frame.sandbox,'');assert.equal(frame.height,'1000px');assert.equal(frame.zoom,'1');
    assert.equal(flowVisible[i].scripts,0);assert.match(flowVisible[i].csp,/script-src 'none'/);assert.match(flowVisible[i].csp,/connect-src 'none'/);
  }
  assert.equal(await source(page),flow);assert.equal(await field(page,'pdfPrintArea').count(),0);
  await page.evaluate(()=>{window.print=()=>{throw Error('qa print failure')}});
  await click(page,'pdfSave');await status(page,'status',/PDF保存を中止しました。qa print failure/);
  assert.equal(await field(page,'pdfPrintArea').count(),0);
  assert.equal(await source(page),flow);
  await page.evaluate(()=>{window.print=window.qaPrintMock});
  await loadPayload(page,'pdf-scroll.html',html('<div style="height:80px;overflow:auto"><p style="height:500px">SCROLL-END</p></div>'));
  await click(page,'pdfSave');await status(page,'status',/内部スクロール/);
  assert.equal(await page.evaluate(()=>window.qaPrints.length),4);
  assert.equal(await field(page,'pdfPrintArea').count(),0);
  // Refuse long flows whose block geometry or print-time CSS cannot be
  // verified; no partial print, source change or leaked print frames.
  const invalidFlows=[
    html('<p style="height:1200px">OVERSIZE</p>'),
    html('<style>@media print{p{height:2em}}</style><p style="height:1200px">CSS</p>'),
    html('Loose text<p style="height:1200px">BLOCK</p>'),
    html('<p style="height:600px;position:relative;top:1px">POSITION</p><p style="height:600px">NEXT</p>')
  ];
  for(const invalid of invalidFlows){
    await loadPayload(page,'pdf-unsupported-flow.html',invalid);
    const before=await page.evaluate(()=>({source,original,saved,history:editHistory.state()}));
    await click(page,'pdfSave');await status(page,'status',/長いフロー型資料を安全に改ページできません/);
    assert.equal(await page.evaluate(()=>window.qaPrints.length),4);
    assert.equal(await field(page,'pdfPrintArea').count(),0);
    assert.deepEqual(await page.evaluate(()=>({source,original,saved,history:editHistory.state()})),before);
  }
  await loadPayload(page,'pdf-unsupported.html',html('<section class="slide">A</section><section class="slide">B</section>'));
  await click(page,'pdfSave');
  await status(page,'status',/ページ全体を安全に特定できない/);
  assert.equal(await page.evaluate(()=>window.qaPrints.length),4);
  assert.equal(await field(page,'pdfPrintArea').count(),0);
  // The timer callback may be delayed by synchronous layout work. A
  // resolved wait must not allow a print handoff after the job deadline.
  await loadPayload(page,'pdf-deadline.html',single);
  const deadlineBefore=await page.evaluate(()=>({source,original,saved,history:editHistory.state()}));
  await page.evaluate(()=>{
    const originalWait=pdfWait;
    window.qaRestorePdfWait=()=>{pdfWait=originalWait};
    pdfWait=async(job,promise)=>{
      const result=await originalWait(job,promise);
      if(job.area.lastElementChild?.getAttribute('sandbox')==='')job.deadline=performance.now()-1;
      return result;
    };
  });
  try{
    await click(page,'pdfSave');
    await status(page,'status',/時間内に完了しませんでした/);
    assert.equal(await page.evaluate(()=>window.qaPrints.length),4);
    assert.equal(await field(page,'pdfPrintArea').count(),0);
    assert.deepEqual(await page.evaluate(()=>({source,original,saved,history:editHistory.state()})),deadlineBefore);
  }finally{await page.evaluate(()=>window.qaRestorePdfWait())}
  await click(page,'pdfSave');
  await until(async()=>assert.equal(await page.evaluate(()=>window.qaPrints.length),5),15000);
  assert.equal(await field(page,'pdfPrintArea').count(),0);
  assert.deepEqual(await page.evaluate(()=>({source,original,saved,history:editHistory.state()})),deadlineBefore);
  await page.evaluate(()=>{
    const cases=[
      ['<style>p{color:red}/* @media print{} */</style>',false],
      ['<style>p::after{content:"@media print"}</style>',false],
      ['<style>@media screen{p{color:red}}</style>',false],
      ['<style>@media PRINT{p{color:red}}</style>',true],
      ['<style media="print">p{color:red}</style>',true],
      ['<style>@supports(display:grid){@media print{p{color:red}}}</style>',true],
      ['<style>@page{margin:12mm}</style>',true]
    ];
    for(const [markup,expected] of cases){
      const doc=new DOMParser().parseFromString(markup,'text/html');
      if(pdfHasPrintCss(doc,{deadline:performance.now()+30000})!==expected)throw Error('Print CSS detection mismatch '+markup);
    }
  });

  // PDF preparation races: pause exactly once after a real, successful
  // iframe wait, using the actual job deadline for the controlled gate.
  // Real UI file switching and code application below; no repeated click.
  const snapshot=()=>page.evaluate(()=>({source,original,saved,session,epoch:loadEpoch,history:editHistory.state(),prints:window.qaPrints.length,
    code:$('code').value,style:$('fontSize').value,table:$('tableWidth').value,area:!!document.getElementById('pdfPrintArea'),
    printStyles:Array.from(document.head.querySelectorAll('style[media="print"]'),el=>el.textContent)}));
  const clean=async()=>{
    await until(async()=>assert.equal(await page.evaluate(()=>pdfJob),null));
    assert.equal(await field(page,'pdfPrintArea').count(),0);
    assert.equal(await field(page,'pdfSave').isEnabled(),true);
  };
  const noPrint=async(action,pattern=/編集中の状態が変わった/)=>{
    const oldState=await snapshot();
    await page.evaluate(()=>{
      const wait=pdfWait;
      let release,paused=false;
      const gate=new Promise(resolve=>{release=resolve});
      window.qaPdfGate={release,restore:()=>{pdfWait=wait},reached:false};
      pdfWait=async(job,promise)=>{
        const result=await wait(job,promise);
        if(!paused){paused=true;window.qaPdfGate.reached=true;await wait(job,gate)}
        return result;
      };
    });
    try{
      await click(page,'pdfSave');
      await until(async()=>assert.equal(await page.evaluate(()=>window.qaPdfGate.reached),true));
      assert.equal(await field(page,'pdfSave').isDisabled(),true);
      assert.equal(await page.evaluate(()=>!!pdfJob&&pdfJob.area.isConnected),true);
      await action();
      const changed=await snapshot();
      assert.equal(changed.prints,oldState.prints);
      await page.evaluate(()=>window.qaPdfGate.release());
      await status(page,'status',pattern);
      await clean();
      assert.deepEqual(await snapshot(),{...changed,area:false});
    }finally{
      await page.evaluate(()=>{window.qaPdfGate.release();window.qaPdfGate.restore();delete window.qaPdfGate});
    }
  };
  const raceRaw=html('<h1>QA-RACE-NEW</h1>');
  await noPrint(async()=>{
    // Actual file chooser switches documents while the old job is paused.
    await loadPayload(page,'pdf-race-new.html',raceRaw);
    assert.equal(await source(page),raceRaw);
    assert.equal(await page.evaluate(()=>original===source&&saved===source),true);
  });
  await openDetails(page,'codePanel');
  const editedRace=raceRaw.replace('QA-RACE-NEW','QA-RACE-EDITED');
  await noPrint(async()=>{
    // Real code input and commit, rather than direct assignment to source.
    await field(page,'code').fill(editedRace);
    await click(page,'codeApply');await settledLoad(page);
    assert.equal(await source(page),editedRace);
  });
  assert.deepEqual(await download(page,'pdf-race-new_編集済.html'),Buffer.from(editedRace));
  // Isolate epoch and session checks without claiming these are real UI
  // operations. Restore the injected state after the old job is rejected.
  for(const key of ['epoch','session']){
    const originalState=await snapshot();
    try{
      await noPrint(()=>page.evaluate(key=>{
        if(key==='epoch')loadEpoch++;
        else session+='-qa-stale';
      },key));
    }finally{
      await page.evaluate(({session:oldSession,epoch})=>{session=oldSession;loadEpoch=epoch},originalState);
    }
    assert.deepEqual(await snapshot(),originalState);
  }
  // A second user click cannot activate the disabled button; even a
  // direct reentrant call cannot create another job or print area.
  const doubleBefore=await snapshot();
  await page.evaluate(()=>{
    const wait=pdfWait;let release,paused=false;
    const gate=new Promise(resolve=>{release=resolve});
    window.qaPdfGate={release,restore:()=>{pdfWait=wait},reached:false};
    pdfWait=async(job,promise)=>{
      const result=await wait(job,promise);
      if(!paused){paused=true;window.qaPdfGate.reached=true;await wait(job,gate)}
      return result;
    };
  });
  try{
    await click(page,'pdfSave');
    await until(async()=>assert.equal(await page.evaluate(()=>window.qaPdfGate.reached),true));
    assert.equal(await field(page,'pdfSave').isDisabled(),true);
    assert.equal(await page.evaluate(async()=>{
      const job=pdfJob,area=job.area,count=window.qaPrints.length;
      $('pdfSave').click();await savePdf();
      return pdfJob===job&&job.area===area&&window.qaPrints.length===count&&document.querySelectorAll('#pdfPrintArea').length===1;
    }),true);
    await page.evaluate(()=>window.qaPdfGate.release());
    await until(async()=>assert.equal(await page.evaluate(()=>window.qaPrints.length),doubleBefore.prints+1),15000);
    await clean();
    assert.deepEqual(await snapshot(),{...doubleBefore,prints:doubleBefore.prints+1});
    assert.match(await page.evaluate(()=>window.qaPrints.at(-1).frames[0].markup),/QA-RACE-EDITED/);
  }finally{await page.evaluate(()=>{window.qaPdfGate.release();window.qaPdfGate.restore();delete window.qaPdfGate})}
  // Exercise actual draft predicates with controlled field/state injection.
  // This is a defensive-entry test, not a native IME or image-file test.
  const protections=await page.evaluate(async()=>{
    const results=[];
    const state=()=>JSON.stringify([source,original,saved,session,loadEpoch,editHistory.state(),window.qaPrints.length]);
    const cases=[
      ['style',()=>{$('fontSize').value='31'},()=>$('fontSize').value,()=>{$('fontSize').value=''},false],
      ['table',()=>{$('tableWidth').value='301'},()=>$('tableWidth').value,()=>{$('tableWidth').value=''},false],
      ['code IME',()=>{codeComposing=true},()=>codeComposing,()=>{codeComposing=false},false],
      ['table IME',()=>{tableComposing=true},()=>tableComposing,()=>{tableComposing=false},false],
      ['range IME',()=>{rangeColorComposing=true},()=>rangeColorComposing,()=>{rangeColorComposing=false},false],
      ['direct edit',()=>{directEdit={qa:true}},()=>directEdit,()=>{directEdit=null},true],
      ['image reading',()=>{imageReading={qa:true}},()=>imageReading,()=>{imageReading=null},true],
      ['image placement',()=>{imagePlacement={kind:'image',image:{qa:true}}},()=>imagePlacement,()=>{imagePlacement=null},false],
      ['resize placement',()=>{resizePermit={operation:1}},()=>resizePermit,()=>{resizePermit=null},false]
    ];
    for(const [label,set,value,restore,disabled] of cases){
      const before=state(),prior=value();
      if(prior!==null&&prior!==false&&prior!=='')throw Error('Unexpected pre-existing state '+label);
      try{
        set();syncSaveButton();
        const input=value(),button=$('pdfSave').disabled;
        await savePdf();
        if(state()!==before||value()!==input||pdfJob||document.getElementById('pdfPrintArea')||button!==disabled||
          !/処理が完了|未反映の入力/.test($('status').textContent))throw Error('PDF entry protection '+label);
        results.push(label);
      }finally{restore();syncSaveButton()}
    }
    return results;
  });
  assert.equal(protections.length,9);
  console.log('PDF entry simulated protections '+protections.join(', '));
  await clean();
  // A real timeout rejection from pdfWait (shortened deadline only);
  // the earlier resolved-wait deadline test remains intact.
  const timedBefore=await snapshot();
  await page.evaluate(()=>{
    const wait=pdfWait;
    window.qaRestorePdfWait=()=>{pdfWait=wait};
    pdfWait=(job,promise)=>{
      promise.catch(()=>{});
      job.deadline=performance.now()+50;
      return wait(job,new Promise(()=>{}));
    };
  });
  try{
    await click(page,'pdfSave');await status(page,'status',/時間内に完了しませんでした/);
    await clean();assert.deepEqual(await snapshot(),timedBefore);
  }finally{await page.evaluate(()=>window.qaRestorePdfWait())}
  // Use actual warning/preparation logic, with a simulated state change
  // in the synchronous confirmation callback (not a native dialog test).
  const warned=html('<style>@media print{h1{color:black}}</style><h1>QA-WARNING-RACE</h1>');
  await Promise.all([answer(page,true,/原本との差分や未反映の入力を破棄/),loadPayload(page,'pdf-warning-race.html',warned)]);
  const warningBefore=await snapshot();
  const confirmation=await page.evaluate(async()=>{
    const confirmBefore=window.confirm,epoch=loadEpoch;
    let calls=0,message='';
    window.confirm=value=>{calls++;message=value;loadEpoch++;return true};
    try{await savePdf();return {calls,message,epoch:loadEpoch,job:pdfJob,prints:window.qaPrints.length}}
    finally{window.confirm=confirmBefore;loadEpoch=epoch}
  });
  assert.equal(confirmation.calls,1);assert.match(confirmation.message,/印刷用CSS.*欠け.*全ページ/);
  assert.equal(confirmation.epoch,warningBefore.epoch+1);assert.equal(confirmation.job,null);
  assert.equal(confirmation.prints,warningBefore.prints);
  await status(page,'status',/編集中の状態が変わった/);
  await clean();assert.deepEqual(await snapshot(),warningBefore);
  await Promise.all([answer(page,true,/印刷用CSS.*欠け.*全ページ/),click(page,'pdfSave')]);
  await until(async()=>assert.equal(await page.evaluate(()=>window.qaPrints.length),warningBefore.prints+1),15000);
  await clean();
  assert.deepEqual(await snapshot(),{...warningBefore,prints:warningBefore.prints+1});
  const finalFrame=await page.evaluate(()=>window.qaPrints.at(-1).frames[0]);
  assert.equal(finalFrame.sandbox,'');assert.match(finalFrame.markup,/QA-WARNING-RACE/);
  assert.match(finalFrame.markup,/script-src 'none'/);assert.match(finalFrame.markup,/connect-src 'none'/);
  console.log('PDF preparation races, duplicate handoff, timeout and warning recheck PASS');

  // Exercise the real grouping function, including the exact budget and
  // maximum-page edges, without creating huge browser fixtures.
  await page.evaluate(()=>{
    const equal=JSON.stringify(pdfFlowRanges([{top:0,bottom:960},{top:960,bottom:1920}]));
    if(equal!=='[[0,1],[1,2]]')throw Error('Exact page budget grouping: '+equal);
    const boxes=Array.from({length:50},(_,i)=>({top:i*960,bottom:(i+1)*960}));
    if(pdfFlowRanges(boxes).length!==50)throw Error('50-page boundary');
    for(const bad of [[{top:0,bottom:960.1}],boxes.concat({top:48000,bottom:48960}),[{top:0,bottom:60},{top:59,bottom:90}]]){
      let rejected=false;
      try{pdfFlowRanges(bad)}catch(error){rejected=error.message===pdfFlowUnsupported}
      if(!rejected)throw Error('Unsafe flow grouping accepted');
    }
  });
});


// A real Chromium print-engine PDF, not a serialization of the srcdoc.
// Only the native dialog entry is replaced, with an awaited Playwright binding.
// Use the same print-mode DOM, iframe isolation and cleanup as the product.
// Diagnostic only: rasterize the real generated PDF at 3 px/pt and capture
// the full text line around the extracted baseline. This measures painted
// pixels, not getTextContent's logical text. No text is discarded or accepted
// based on clipping. The same PDF.js renderer is used for all controls.
async function pdfFlowBoundaryRaster(pdf,p,text,label,n){
  const match=text.items.find(item=>typeof item.str==='string'&&/QA[\s-]*FLOW[\s-]*25\b/.test(item.str));
  if(!match)return;
  const scale=3,viewport=p.getViewport({scale});
  const factory=pdf.canvasFactory;
  const pageCanvas=factory.create(Math.ceil(viewport.width),Math.ceil(viewport.height));
  let crop;
  try{
    await p.render({canvasContext:pageCanvas.context,viewport,background:'#fff'}).promise;
    const baseline=viewport.convertToViewportPoint(match.transform[4],match.transform[5])[1];
    // Relative to the same baseline in all three print paths. Keep the
    // entire horizontal line, excluding neighboring 85px-spaced paragraphs.
    const x=0,y=Math.round(baseline)-20*scale,w=pageCanvas.canvas.width,ht=28*scale;
    const top=Math.max(0,y),bottom=Math.min(pageCanvas.canvas.height,y+ht);
    if(bottom<=top)throw Error('Boundary crop outside page');
    crop=factory.create(w,ht);
    crop.context.fillStyle='#fff';crop.context.fillRect(0,0,w,ht);
    crop.context.drawImage(pageCanvas.canvas,x,top,w,bottom-top,0,top-y,w,bottom-top);
    const data=crop.context.getImageData(0,0,w,ht).data;
    const rows=[];
    for(let row=0;row<ht;row++){
      let dark=0;
      for(let col=0;col<w;col++){
        const i=4*(row*w+col);
        if(data[i+3]>0&&Math.min(data[i],data[i+1],data[i+2])<160)dark++;
      }
      rows.push(dark);
    }
    console.error('PDF boundary raster '+label+' page '+n+' '+JSON.stringify({
      baselinePt:match.transform[5],pageHeightPt:p.view[3]-p.view[1],
      scale,width:w,height:ht,baselineRow:20*scale,darkPixels:rows.reduce((a,b)=>a+b,0),rows
    }));
    // Bounded, synthetic-only PNG. Chunk logs for retrieval without adding
    // a workflow artifact upload or a dependency. No real user documents.
    const png=crop.canvas.toBuffer('image/png').toString('base64');
    if(png.length>120000){console.error('PDF boundary PNG too large: '+png.length);return}
    const chunks=png.match(/.{1,3000}/g)||[];
    for(let i=0;i<chunks.length;i++)console.error('PDF boundary PNG '+label+' page '+n+' '+(i+1)+'/'+chunks.length+' '+chunks[i]);
  }finally{
    if(crop)factory.destroy(crop);
    factory.destroy(pageCanvas);
  }
}

async function pdfPageTexts(bytes,diagnosticLabel){
  // ESM import does not search NODE_PATH; resolve via CJS first.
  const {getDocument}=await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  const task=getDocument({data:Uint8Array.from(bytes),isEvalSupported:false,stopAtErrors:true});
  try{
    const pdf=await task.promise, pages=[];
    for(let n=1;n<=pdf.numPages;n++){
      const p=await pdf.getPage(n);
      // Preserve full-width punctuation and characters; only layout whitespace
      // is removed below. Do not normalize Japanese to compatibility forms.
      const text=await p.getTextContent({disableNormalization:true});
      const pageText=text.items.map(item=>item.str||'').join('').replace(/\s+/g,'');
      pages.push(pageText);
      if(diagnosticLabel){
        // Synthetic case 188 only. Raw PDF text and coordinates, before
        // joining pages; do not discard any text or assume clipping.
        console.error('PDF flow diagnostic '+diagnosticLabel+' page '+n+'/'+pdf.numPages+' '+JSON.stringify({
          view:p.view,text:pageText,items:text.items.filter(item=>typeof item.str==='string').map(item=>({
            str:item.str,transform:item.transform,width:item.width,height:item.height,hasEOL:item.hasEOL,fontName:item.fontName
          }))
        }));
        try{await pdfFlowBoundaryRaster(pdf,p,text,diagnosticLabel,n)}
        catch(error){console.error('PDF boundary raster failed '+diagnosticLabel+' page '+n+': '+error.message)}
      }
    }
    return pages;
  }finally{await task.destroy()}
}
// Diagnostic only, for the small synthetic Chromium PDFs in case 188.
// Inspect direct-length plain/Flate streams for ActualText and CMap evidence;
// this is not a general PDF parser and must never decide acceptance.
function pdfUnicodeEvidence(bytes){
  const {inflateSync}=require('node:zlib');
  const raw=Buffer.from(bytes), text=raw.toString('latin1');
  const result={actualText:[],cmap:[],fonts:[],streams:0,skipped:0};
  result.fonts=[...new Set(Array.from(text.matchAll(/\/BaseFont\s*\/([^\s/<>\[\]()]+)/g),m=>m[1]))];
  const objects=/(?:^|\r?\n)(\d+)\s+\d+\s+obj\b/g;
  for(let m;(m=objects.exec(text));){
    const start=objects.lastIndex;
    const header=/^\s*(<<(?:(?!\bendobj\b)[\s\S])*?>>)\s*stream\r?\n/.exec(text.slice(start,start+8192));
    if(!header)continue;
    const length=/\/Length\s+(\d+)\b(?!\s+\d+\s+R\b)/.exec(header[1]);
    if(!length){result.skipped++;continue}
    const size=Number(length[1]), at=start+header[0].length;
    if(size>8*1024*1024||at+size>raw.length){result.skipped++;continue}
    objects.lastIndex=at+size;
    let stream=raw.subarray(at,at+size);
    try{
      if(/\/Filter\s*\/FlateDecode\b/.test(header[1]))stream=inflateSync(stream,{maxOutputLength:8*1024*1024});
      else if(/\/Filter\b/.test(header[1])){result.skipped++;continue}
    }catch{result.skipped++;continue}
    result.streams++;
    const content=stream.toString('latin1');
    for(const hit of content.matchAll(/\/ActualText\s*<([0-9a-f\s]+)>/gi)){
      const hex=hit[1].replace(/\s/g,'').toUpperCase();
      result.actualText.push({object:m[1],hex,text:hex.startsWith('FEFF')&&hex.length%4===0?
        Buffer.from(hex.slice(4),'hex').swap16().toString('utf16le'):null});
    }
    if(/begincmap\b/.test(content)){
      const lines=content.split(/\r?\n/).filter(line=>/<(?:53E3|2F1D)>/i.test(line));
      if(lines.length)result.cmap.push({object:m[1],lines});
    }
  }
  return result;
}
async function diagnoseSinglePdf(page,tmp,sourceHtml,editorBytes){
  console.error('PDF Unicode evidence editor='+JSON.stringify(pdfUnicodeEvidence(editorBytes)));
  // Same synthetic HTML, same browser/context/print options, but no editor
  // or print iframe. Preserve the original assertion regardless of outcome.
  const direct=await page.context().newPage();
  try{
    const file=path.join(tmp,'pdf-direct-control.html');
    await fs.writeFile(file,sourceHtml,'utf8');
    await direct.goto(pathToFileURL(file).href,{waitUntil:'load'});
    await direct.evaluate(()=>document.fonts.ready.then(()=>undefined));
    const bytes=await direct.pdf({preferCSSPageSize:true,printBackground:true,displayHeaderFooter:false});
    console.error('PDF direct control extracted='+JSON.stringify(await pdfPageTexts(bytes)));
    console.error('PDF Unicode evidence direct='+JSON.stringify(pdfUnicodeEvidence(bytes)));
  }finally{await direct.close()}
}

// Compare only synthetic flow HTML with the exact prepared iframe dimensions
// and print markup. Controls use the same offline browser and A4 settings.
async function diagnoseFlowPdf(page,tmp,sourceHtml,editorBytes,frame,segments){
  const options={preferCSSPageSize:true,printBackground:true,displayHeaderFooter:false};
  async function inspect(label,bytes){
    const pages=await pdfPageTexts(bytes,label);
    try{
      assertPdfMarkers(pages,segments.map(s=>s[0]));
      assertPdfJapaneseCoverage(pages,segments);
      console.error('PDF flow diagnostic '+label+' coverage PASS');
    }catch(error){console.error('PDF flow diagnostic '+label+' coverage FAIL: '+error.message)}
  }
  await inspect('editor',editorBytes);
  console.error('PDF flow diagnostic geometry='+JSON.stringify({
    width:frame.width,height:frame.height,zoom:frame.zoom,sandbox:frame.sandbox
  }));
  const css='@page{size:A4 portrait;margin:12mm}';
  // Direct HTML control: no long iframe, with the same page size/margins.
  const direct=sourceHtml.replace('</head>','<style>'+css+'</style></head>');
  // Minimal wrapper control: reproduce the editor's final sandbox, measured
  // viewport, zoom and print fragmentation, without editor UI or code.
  const escapeAttribute=value=>String(value).replace(/&/g,'&amp;').replace(/"/g,'&quot;');
  const wrapper='<!doctype html><html lang="ja"><head><meta charset="utf-8">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; frame-src about:; script-src \'none\'; connect-src \'none\'; base-uri \'none\'; form-action \'none\'">'+
    '<style>'+css+'html,body{margin:0;height:auto;overflow:visible}iframe{display:block;border:0;background:white;break-inside:auto;break-after:auto}</style></head><body>'+
    '<iframe sandbox="" inert style="width:'+escapeAttribute(frame.width)+';height:'+escapeAttribute(frame.height)+';zoom:'+escapeAttribute(frame.zoom)+'" srcdoc="'+escapeAttribute(frame.markup)+'"></iframe></body></html>';
  for(const [label,markup] of [['direct',direct],['isolated-iframe',wrapper]]){
    const control=await page.context().newPage();
    try{
      const file=path.join(tmp,'pdf-flow-control-'+label+'.html');
      await fs.writeFile(file,markup,'utf8');
      await control.goto(pathToFileURL(file).href,{waitUntil:'load'});
      for(const child of control.frames())await child.evaluate(()=>document.fonts.ready.then(()=>undefined));
      await inspect(label,await control.pdf(options));
    }catch(error){console.error('PDF flow diagnostic '+label+' control failed: '+error.message)}
    finally{await control.close()}
  }
}

// Feasibility experiment for the fixed synthetic flow fixture in case 188.
// Keep empty sandbox and native browser print. Split only at known whole
// paragraph boundaries; this is NOT a general HTML pagination algorithm.
// A successful control does not make the failing product test pass.
async function probeWholeParagraphPrint(page,tmp,frame,segments){
  assert.equal(frame.sandbox,'');
  assert.equal(frame.width,'680px');
  assert.equal(frame.zoom,'1');
  assert.equal(segments.length,31);
  const groups=[segments.slice(0,11),segments.slice(11,22),segments.slice(22)];
  const pageTexts=groups.map(group=>group.flat().join(''));
  const markups=await page.evaluate(({markup,expected})=>{
    const compact=s=>s.replace(/\s+/g,'');
    const original=new DOMParser().parseFromString(markup,'text/html');
    const children=Array.from(original.body.children);
    if(children.length!==expected.length||children.some((p,i)=>p.localName!=='p'||compact(p.textContent)!==expected[i]))
      throw Error('Unexpected synthetic flow fixture');
    const policy=original.querySelector('meta[http-equiv="Content-Security-Policy"]');
    if(!policy||!policy.content.includes("script-src 'none'")||!policy.content.includes("connect-src 'none'")||
      original.querySelector('script,iframe,object,embed'))throw Error('Unexpected prepared print policy/markup');
    return [[0,11],[11,22],[22,31]].map(([start,end])=>{
      const doc=original.cloneNode(true);
      Array.from(doc.body.children).forEach((p,i)=>{
        if(i<start||i>=end)p.style.setProperty('display','none','important');
      });
      // Keep the same document tree and source styles for the retained
      // paragraphs, including the original CSP. Hide whole other blocks.
      return '<!doctype html>\n'+doc.documentElement.outerHTML.replace(/\r/g,'&#13;');
    });
  },{markup:frame.markup,expected:segments.map(segment=>segment.join(''))});
  assert.equal(markups.length,groups.length);
  // A4 portrait with 12mm margins has about 1032 CSS px of content height.
  // The fixed fixture fits in 1000px with at most 11 of its 85px paragraphs.
  // Neither this height nor the group sizes are suitable for arbitrary HTML.
  const escapeAttribute=value=>String(value).replace(/&/g,'&amp;').replace(/"/g,'&quot;');
  const wrapper='<!doctype html><html lang="ja"><head><meta charset="utf-8">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; frame-src about:; script-src \'none\'; connect-src \'none\'; base-uri \'none\'; form-action \'none\'">'+
    '<style>@page{size:A4 portrait;margin:12mm}html,body{margin:0;height:auto;overflow:visible}iframe{display:block;border:0;background:white;break-inside:avoid;break-after:page}iframe:last-child{break-after:auto}</style></head><body>'+
    markups.map(markup=>'<iframe sandbox="" inert style="width:680px;height:1000px" srcdoc="'+escapeAttribute(markup)+'"></iframe>').join('')+'</body></html>';
  const control=await page.context().newPage();
  const errors=[],network=[];
  control.on('pageerror',error=>errors.push(error.message));
  control.on('request',request=>{if(/^https?:/i.test(request.url()))network.push(request.url())});
  try{
    const file=path.join(tmp,'pdf-flow-whole-paragraph-control.html');
    await fs.writeFile(file,wrapper,'utf8');
    await control.goto(pathToFileURL(file).href,{waitUntil:'load'});
    const handles=await control.locator('iframe').elementHandles();
    assert.equal(handles.length,groups.length);
    for(let i=0;i<handles.length;i++){
      assert.equal(await handles[i].getAttribute('sandbox'),'');
      const child=await handles[i].contentFrame();
      assert.ok(child,'Control print frame missing');
      const geometry=await child.evaluate(async()=>{
        await document.fonts.ready;
        const root=document.documentElement,body=document.body;
        const visible=Array.from(body.children).filter(p=>p.getClientRects().length);
        const rects=visible.map(p=>p.getBoundingClientRect());
        return {width:innerWidth,height:innerHeight,
          scrollWidth:Math.max(root.scrollWidth,body.scrollWidth),
          scrollHeight:Math.max(root.scrollHeight,body.scrollHeight),
          text:visible.map(p=>p.textContent).join('').replace(/\s+/g,''),
          fits:rects.every(r=>r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight)};
      });
      assert.equal(geometry.text,pageTexts[i],'Visible source text on control page '+(i+1));
      assert.ok(geometry.fits&&geometry.scrollWidth<=geometry.width&&geometry.scrollHeight<=geometry.height,
        'Control page exceeds its viewport: '+JSON.stringify(geometry));
      console.error('PDF whole-paragraph probe frame '+(i+1)+' '+JSON.stringify(geometry));
    }
    const bytes=await control.pdf({preferCSSPageSize:true,printBackground:true,displayHeaderFooter:false});
    const pages=await pdfPageTexts(bytes,'whole-paragraph');
    assert.equal(pages.length,groups.length,'Whole-paragraph control PDF page count');
    assertPdfMarkers(pages,segments.map(segment=>segment[0]));
    groups.forEach((group,i)=>assertPdfJapaneseCoverage([pages[i]],group));
    assert.deepEqual(errors,[],'Control page errors');
    assert.deepEqual(network,[],'Control HTTP(S) requests');
    console.error('PDF whole-paragraph probe PASS: 3 pages, all 30 paragraphs and end, page-specific text coverage, no HTTP(S) requests or uncaught errors');
  }finally{await control.close()}
}

function assertPdfMarkers(pages,expected){
  // All synthetic markers must occur once, in document order.
  const all=pages.join('');
  const actual=all.match(/QA-(?:SINGLE|SLIDE-[123]|FLOW-(?:\d{2}|END)|EDITED|TABLE|OLD|JS-RAN|EDITOR-UI)/g)||[];
  assert.deepEqual(actual,expected,'PDF marker sequence (missing, duplicate or unexpected text)');
  for(const [i,text] of pages.entries()){
    assert.ok(text.length>0,'Unexpected blank PDF page '+(i+1));
    assert.doesNotMatch(text,/HTMLプレゼンテーションエディター|PDF保存|QA-EDITOR-UI|QA-JS-RAN|QA-OLD/);
  }
}
// Compare actual extracted Japanese strings, not merely adjacent ASCII
// markers. Whitespace is normalized by pdfPageTexts; punctuation is not.
function assertJapanesePdfText(pages,expected,forbidden=[]){
  const all=pages.join('');
  assert.ok(!all.includes('\uFFFD'),'Replacement character found in PDF');
  let offset=0;
  for(const phrase of expected){
    const at=all.indexOf(phrase,offset);
    if(at<0){
      // Case 188 contains only synthetic data. Report the extracted Unicode
      // before failing so missing glyph mappings, substitutions and ordering
      // can be distinguished without weakening the acceptance criteria.
      const codepoints=value=>Array.from(value,ch=>'U+'+ch.codePointAt(0).toString(16).toUpperCase().padStart(4,'0')).join(' ');
      console.error('PDF Japanese diagnostic: expected='+JSON.stringify(phrase)+' ['+codepoints(phrase)+'] offset='+offset);
      for(const [i,pageText] of pages.entries()){
        console.error('PDF Japanese diagnostic: page '+(i+1)+'='+JSON.stringify(pageText)+' ['+codepoints(pageText)+']');
      }
    }
    assert.ok(at>=0,'Japanese PDF text missing or out of order: '+phrase);
    assert.equal(all.split(phrase).length-1,1,'Duplicate Japanese PDF text: '+phrase);
    offset=at+phrase.length;
  }
  for(const phrase of forbidden)assert.ok(!all.includes(phrase),'Old Japanese text still printed: '+phrase);
}
// #82: exact Han code-point identity is not verified by the base PDF test.
// Verify coverage and exact non-Han characters, without normalizing output.
function assertPdfJapaneseCoverage(pages,segments){
  const all=pages.join('');
  assert.ok(!all.includes('\uFFFD'),'Replacement character found in PDF');
  let offset=0;
  const han=/\p{Script=Han}/u;
  for(let i=0;i<segments.length;i++){
    const [marker,expected]=segments[i];
    assert.equal(all.indexOf(marker,offset),offset,'Unexpected text or missing marker: '+marker);
    offset+=marker.length;
    const end=i+1<segments.length?all.indexOf(segments[i+1][0],offset):all.length;
    assert.ok(end>=offset,'Missing next marker: '+marker);
    const actual=Array.from(all.slice(offset,end)), want=Array.from(expected);
    assert.equal(actual.length,want.length,'PDF text coverage length: '+marker);
    for(let j=0;j<want.length;j++){
      if(han.test(want[j]))assert.ok(han.test(actual[j]),'Missing Han character: '+marker+' at '+j);
      else assert.equal(actual[j],want[j],'Non-Han PDF text: '+marker+' at '+j);
    }
    offset=end;
  }
  assert.equal(offset,all.length,'Unexpected trailing PDF text');
}
// Playwright can inspect the live opaque frame for testing without changing
// the product sandbox. Compare screen and print-media viewport/scroll bounds.
async function pdfSlideGeometry(page){
  const result=[];
  for(const item of await page.locator('#pdfPrintArea[data-slides] iframe').elementHandles()){
    const outer=await item.evaluate(f=>{
      const r=f.getBoundingClientRect(),p=f.parentElement.getBoundingClientRect();
      return {cssWidth:parseFloat(f.style.width),cssHeight:parseFloat(f.style.height),
        clientWidth:f.clientWidth,clientHeight:f.clientHeight,width:r.width,height:r.height,
        zoom:f.style.zoom,transform:f.style.transform,parentWidth:p.width,parentHeight:p.height,
        x:r.left-p.left,y:r.top-p.top};
    });
    const frame=await item.contentFrame();
    assert.ok(frame,'Live print iframe missing');
    const inner=await frame.evaluate(()=>{
      const root=document.documentElement,body=document.body,slide=document.querySelector('.slide.on')||document.querySelector('.slide');
      const dims=e=>({clientWidth:e.clientWidth,clientHeight:e.clientHeight,scrollWidth:e.scrollWidth,scrollHeight:e.scrollHeight});
      const r=slide.getBoundingClientRect();
      // Capture text block geometry for the actual built-in sample, rather
      // than assuming PDF extraction order follows DOM order.
      const blocks=Array.from(slide.children).filter(e=>e.matches('p,h1')&&e.textContent.trim()).map(e=>{
        const rect=e.getBoundingClientRect();
        return {text:e.textContent.replace(/\s+/g,''),rect:[rect.left,rect.top,rect.right,rect.bottom],position:getComputedStyle(e).position};
      });
      return {viewport:[innerWidth,innerHeight],root:dims(root),body:dims(body),blocks,
        colorAdjust:getComputedStyle(root).printColorAdjust,
        slide:[r.left,r.top,r.right,r.bottom],visible:Array.from(document.querySelectorAll('.slide')).filter(e=>e.getClientRects().length).length};
    });
    result.push({outer,inner});
  }
  return result;
}
// Inspect only the known short, non-slide fixture. Do not change its sandbox
// or emulate a different document: the final live product frame is the test.
async function pdfShortWideGeometry(page){
  const result=[];
  for(const item of await page.locator('#pdfPrintArea:not([data-slides]):not([data-flow-pages]) iframe').elementHandles()){
    const frame=await item.contentFrame();
    if(!frame||!await frame.locator('#qa-short-wide').count())continue;
    const outer=await item.evaluate(f=>{
      const r=f.getBoundingClientRect(),parent=f.parentElement,box=parent.getBoundingClientRect();
      return {cssWidth:parseFloat(f.style.width),cssHeight:parseFloat(f.style.height),
        clientWidth:f.clientWidth,clientHeight:f.clientHeight,width:r.width,height:r.height,
        zoom:f.style.zoom,transform:f.style.transform,wrapped:parent.classList.contains('pdfSlidePage'),
        parentWidth:box.width,parentHeight:box.height,x:r.left-box.left,y:r.top-box.top};
    });
    const inner=await frame.evaluate(()=>{
      const dims=e=>({clientWidth:e.clientWidth,clientHeight:e.clientHeight,scrollWidth:e.scrollWidth,scrollHeight:e.scrollHeight});
      const rect=e=>{const r=e.getBoundingClientRect();return [r.left,r.top,r.right,r.bottom]};
      const box=document.querySelector('#qa-short-wide'),square=document.querySelector('#qa-short-square'),img=document.querySelector('#qa-short-image');
      return {viewport:[innerWidth,innerHeight],root:dims(document.documentElement),body:dims(document.body),
        box:rect(box),right:rect(document.querySelector('#qa-short-right')),bottom:rect(document.querySelector('#qa-short-bottom')),
        square:rect(square),image:rect(img),colorAdjust:getComputedStyle(square).printColorAdjust,
        background:getComputedStyle(square).backgroundColor,imageReady:img.complete&&img.naturalWidth>0};
    });
    result.push({outer,inner});
  }
  return result;
}
// Observe print-only layout changes in the actual opaque print iframe.
async function pdfMediaGrowthGeometry(page){
  const result=[];
  for(const item of await page.locator('#pdfPrintArea iframe').elementHandles()){
    const frame=await item.contentFrame();
    if(!frame||!await frame.locator('#qa-media-growth').count())continue;
    const outer=await item.evaluate(f=>{
      const r=f.getBoundingClientRect();
      return {width:r.width,height:r.height,clientWidth:f.clientWidth,clientHeight:f.clientHeight,zoom:f.style.zoom,transform:f.style.transform};
    });
    const inner=await frame.evaluate(()=>{
      const dims=e=>({clientWidth:e.clientWidth,clientHeight:e.clientHeight,scrollWidth:e.scrollWidth,scrollHeight:e.scrollHeight});
      const rect=id=>{const r=document.getElementById(id).getBoundingClientRect();return [r.left,r.top,r.right,r.bottom]};
      return {print:matchMedia('print').matches,viewport:[innerWidth,innerHeight],root:dims(document.documentElement),body:dims(document.body),
        box:rect('qa-media-growth'),right:rect('qa-media-right'),bottom:rect('qa-media-bottom'),
        square:rect('qa-media-square'),image:rect('qa-media-image'),
        imageReady:document.getElementById('qa-media-image').complete&&document.getElementById('qa-media-image').naturalWidth>0};
    });
    result.push({outer,inner});
  }
  return result;
}
function assertPdfMediaFits(g,label){
  const d=g.inner,[width,height]=d.viewport;
  assert.deepEqual([d.root.clientWidth,d.root.clientHeight],d.viewport,label+' root client/viewport');
  for(const e of [d.root,d.body])assert.ok(e.scrollWidth<=width+1&&e.scrollHeight<=height+1,label+' scroll extent '+JSON.stringify(e));
  for(const key of ['box','right','bottom','square','image']){
    const [l,t,r,b]=d[key];
    assert.ok(r>l&&b>t&&l>=-.5&&t>=-.5&&r<=width+.5&&b<=height+.5,label+' '+key+' outside print viewport '+JSON.stringify(d[key]));
  }
  assert.ok(d.imageReady,label+' embedded image loaded');
}
function assertPdfSlideGeometry(geometry,label){
  for(const [i,{outer:o,inner:d}] of geometry.entries()){
    const where=label+' slide '+(i+1);
    assert.deepEqual([o.clientWidth,o.clientHeight],[o.cssWidth,o.cssHeight],where+' iframe layout size');
    assert.deepEqual(d.viewport,[o.cssWidth,o.cssHeight],where+' iframe viewport');
    assert.deepEqual([d.root.clientWidth,d.root.clientHeight],d.viewport,where+' scrollbar-free viewport');
    for(const x of [d.root,d.body])assert.ok(x.scrollWidth<=d.viewport[0]+1&&x.scrollHeight<=d.viewport[1]+1,where+' scroll extent');
    assert.ok(d.slide[0]>=-.5&&d.slide[1]>=-.5&&d.slide[2]<=d.viewport[0]+.5&&d.slide[3]<=d.viewport[1]+.5,where+' full slide bounds');
    assert.equal(d.visible,1,where+' visible slide count');
    assert.ok(o.width<=1000.5&&o.height<=680.5,where+' printable extent');
    assert.ok(Math.abs(o.width/o.cssWidth-o.height/o.cssHeight)<.002,where+' aspect ratio');
    assert.ok(o.x>=-.5&&o.y>=-.5&&o.x+o.width<=o.parentWidth+.5&&o.y+o.height<=o.parentHeight+.5,where+' wrapper fit');
  }
}
// Only the known absolute-positioned sample page needs spatial matching.
// Every non-whitespace text item must belong to exactly one source block;
// all blocks must match, including the two absolute-positioned paragraphs.
// Do not sort characters, normalize Han or ignore unmatched PDF text.
function matchSamplePdfBlocks(items,blocks,pageView,scale){
  const margin=12*72/25.4, factor=.75*scale, tol=4;
  const matched=blocks.map(()=>'');
  for(const item of items){
    const text=(item.str||'').replace(/\s+/g,'');
    if(!text)continue;
    const [,,,,x,y]=item.transform;
    const px=x-pageView[0],py=pageView[3]-y;
    const candidates=blocks.map((b,i)=>{
      const [l,t,r,bottom]=b.rect.map(v=>margin+v*factor);
      return px>=l-tol&&px+item.width<=r+tol&&py>=t-tol&&py<=bottom+tol?i:-1;
    }).filter(i=>i>=0);
    assert.equal(candidates.length,1,'PDF text not uniquely within source block: '+JSON.stringify({text,px,py,candidates}));
    matched[candidates[0]]+=text;
  }
  return matched;
}
async function samplePdfPositionedBlocks(bytes,blocks,scale){
  const {getDocument}=await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  const task=getDocument({data:Uint8Array.from(bytes),isEvalSupported:false,stopAtErrors:true});
  try{
    const pdf=await task.promise,p=await pdf.getPage(4);
    const {items}=await p.getTextContent({disableNormalization:true});
    const matched=matchSamplePdfBlocks(items,blocks,p.view,scale);
    console.log('Built-in sample page 4 spatial blocks '+JSON.stringify({expected:blocks.map(b=>b.text),matched}));
    return matched;
  }finally{await task.destroy()}
}
// Only an entirely out-of-viewport marker in the known direction may
// be absent. Do not infer an exemption from a raster/decoder exception.
function pdfMediaMissing(kind,inner,key){
  const [l,t,r,b]=inner[key],[w,h]=inner.viewport;
  if(kind==='width'&&['right','square','image'].includes(key))return l>=w&&t>=0&&b<=h;
  if(kind==='height'&&['bottom','image'].includes(key))return t>=h&&l>=0&&r<=w;
  return false;
}
function assertPdfEdgeColor(c,expected,position,allowMissing,label){
  if(allowMissing&&c.count===0)return 'missing';
  assert.ok(c.r-c.l+1>=expected-3&&c.b-c.t+1>=expected-3&&c.count>=expected*expected*.75,'Clipped/missing PDF edge paint '+label+': '+JSON.stringify(c));
  if(position)assert.ok(Math.abs(c.l-position[0])<=5&&Math.abs(c.t-position[1])<=5,'PDF edge paint misplaced '+label+': '+JSON.stringify(c));
  return 'painted';
}
function assertPdfMediaText(output,expected,surviving,allowMissing,label){
  assert.equal(output.length,1,label+' page count');
  assert.ok(output[0]===expected||(allowMissing&&output[0]===surviving),label+' unexpected text '+JSON.stringify(output));
}
function verifyPdfMediaPaintPolicy(){
  const at=[100,200],good={count:625,l:100,t:200,r:124,b:224},absent={count:0,l:1190,t:1684,r:-1,b:-1};
  const inner={viewport:[960,540],right:[730,100,956,118],bottom:[4,878,240,896],square:[932,160,956,184],image:[932,872,956,896]};
  assert.equal(pdfMediaMissing('height',inner,'square'),false);
  assert.equal(pdfMediaMissing('height',inner,'image'),true);
  assert.equal(pdfMediaMissing('height',inner,'bottom'),true);
  assert.equal(pdfMediaMissing('height',{...inner,viewport:[960,900]},'image'),false);
  assert.equal(assertPdfEdgeColor(good,25.5,at,true,'complete improvement'),'painted');
  assert.equal(assertPdfEdgeColor(absent,25.5,at,true,'known missing'),'missing');
  assert.throws(()=>assertPdfEdgeColor(absent,25.5,at,false,'required square'),assert.AssertionError);
  assert.throws(()=>assertPdfEdgeColor({...good,l:110,r:134},25.5,at,true,'misplaced'),assert.AssertionError);
  assert.throws(()=>assertPdfEdgeColor({...good,count:5},25.5,at,true,'unexpected partial'),assert.AssertionError);
  assertPdfMediaText(['RIGHTBOTTOM'],'RIGHTBOTTOM','RIGHT',true,'complete improvement');
  assertPdfMediaText(['RIGHT'],'RIGHTBOTTOM','RIGHT',true,'known missing');
  assert.throws(()=>assertPdfMediaText(['RIGHT'],'RIGHTBOTTOM','RIGHT',false,'within'),assert.AssertionError);
  assert.throws(()=>assertPdfMediaText(['BOTTOM'],'RIGHTBOTTOM','RIGHT',true,'wrong marker'),assert.AssertionError);
  console.log('Print CSS policy negative/positive controls PASS');
}
// Rasterize the real PDF: magenta CSS square at right, cyan image at bottom.
async function assertPdfSlideEdgePaint(bytes,scales,portraitRects=null,media=null){
  const {getDocument}=await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  const task=getDocument({data:Uint8Array.from(bytes),isEvalSupported:false,stopAtErrors:true});
  try{
    const pdf=await task.promise;
    assert.equal(pdf.numPages,scales.length);
    const errors=[];
    for(let n=1;n<=pdf.numPages;n++){
      const p=await pdf.getPage(n),viewport=p.getViewport({scale:2});
      const factory=pdf.canvasFactory,canvas=factory.create(Math.ceil(viewport.width),Math.ceil(viewport.height));
      try{
        await p.render({canvasContext:canvas.context,viewport,background:'#fff'}).promise;
        const w=canvas.canvas.width,h=canvas.canvas.height,data=canvas.context.getImageData(0,0,w,h).data;
        const colors=[{count:0,l:w,t:h,r:-1,b:-1},{count:0,l:w,t:h,r:-1,b:-1}];
        for(let y=0;y<h;y++)for(let x=0;x<w;x++){
          const i=(y*w+x)*4,r=data[i],g=data[i+1],b=data[i+2];
          const c=r>200&&g<45&&b>120?colors[0]:r<45&&g>140&&b>160?colors[1]:null;
          if(c){c.count++;c.l=Math.min(c.l,x);c.r=Math.max(c.r,x);c.t=Math.min(c.t,y);c.b=Math.max(c.b,y)}
        }
        const expected=24*1.5*scales[n-1];
        console.log('PDF slide edge paint page '+n+': '+JSON.stringify({expected,colors}));
        for(const [i,c] of colors.entries()){
          try{
            if(media){
              assert.ok(media.slidesMode?viewport.width>viewport.height:viewport.height>viewport.width,'PDF media orientation');
              const key=['square','image'][i],margin=12*72/25.4*2;
              const [x,y]=media.inner[key],position=[margin+x*1.5*scales[n-1],margin+y*1.5*scales[n-1]];
              const result=assertPdfEdgeColor(c,expected,position,pdfMediaMissing(media.kind,media.inner,key),key+' page '+n);
              if(result==='missing')console.log('KNOWN PRINT CSS LIMITATION '+media.label+' '+key+' absent outside measured viewport');
              continue;
            }
            assert.ok(c.r-c.l+1>=expected-3&&c.b-c.t+1>=expected-3&&c.count>=expected*expected*.75,'Clipped/missing PDF edge paint on page '+n+' '+['CSS square','data image'][i]+': '+JSON.stringify(c));
            if(portraitRects){
              // Portrait short documents may legitimately end above the
              // page midpoint. Check the expected source edge coordinates
              // instead of reusing the landscape half-page assumption.
              assert.ok(viewport.height>viewport.width,'Expected portrait PDF');
              const [x,y]=portraitRects[n-1][i],margin=12*72/25.4*2;
              assert.ok(Math.abs(c.l-(margin+x*1.5*scales[n-1]))<=5&&
                Math.abs(c.t-(margin+y*1.5*scales[n-1]))<=5,
                'PDF short edge paint misplaced on page '+n+' '+JSON.stringify(c));
            }else assert.ok(i===0?c.l>w/2:c.t>h/2,'PDF edge paint in wrong half on page '+n);
          }catch(error){errors.push(error)}
        }
      }finally{factory.destroy(canvas)}
    }
    if(errors.length)throw new AggregateError(errors,errors.map(e=>e.message).join('; '));
  }finally{await task.destroy()}
}
// Synthetic-only diagnostics. Neither the direct-print nor the old-zoom
// controls can convert a failing product acceptance assertion to a pass.
async function pdfStaticDiagnostic(bytes,label,pageNumbers,expected,raster=false){
  const {getDocument}=await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  const task=getDocument({data:Uint8Array.from(bytes),isEvalSupported:false,stopAtErrors:true});
  try{
    const pdf=await task.promise;
    for(const n of pageNumbers){
      if(n>pdf.numPages){console.error('PDF static '+label+' missing page '+n+'/'+pdf.numPages);continue}
      const p=await pdf.getPage(n),text=await p.getTextContent({disableNormalization:true});
      const actual=text.items.map(i=>i.str||'').join('').replace(/\s+/g,'');
      const want=expected[n-1]||'';
      const a=Array.from(actual),w=Array.from(want),cp=v=>v.map(c=>'U+'+c.codePointAt(0).toString(16).toUpperCase());
      let offset=0;while(offset<a.length&&offset<w.length&&a[offset]===w[offset])offset++;
      console.error('PDF static '+label+' page '+n+'/'+pdf.numPages+' '+JSON.stringify({
        expected:want,actual,expectedLength:w.length,actualLength:a.length,firstExactDifference:offset,
        expectedContext:cp(w.slice(Math.max(0,offset-8),offset+16)),actualContext:cp(a.slice(Math.max(0,offset-8),offset+16)),
        view:p.view,items:text.items.filter(i=>typeof i.str==='string').map(i=>({str:i.str,transform:i.transform,width:i.width,height:i.height,hasEOL:i.hasEOL,fontName:i.fontName}))
      }));
      if(!raster)continue;
      const viewport=p.getViewport({scale:1.25}),factory=pdf.canvasFactory;
      const canvas=factory.create(Math.ceil(viewport.width),Math.ceil(viewport.height));
      try{
        await p.render({canvasContext:canvas.context,viewport,background:'#fff'}).promise;
        const png=canvas.canvas.toBuffer('image/png').toString('base64');
        if(png.length>240000){console.error('PDF static raster exceeds budget '+label+' page '+n+' '+png.length);continue}
        const chunks=png.match(/.{1,3000}/g)||[];
        for(let i=0;i<chunks.length;i++)console.error('PDF static PNG '+label+' page '+n+' '+(i+1)+'/'+chunks.length+' '+chunks[i]);
      }finally{factory.destroy(canvas)}
    }
  }finally{await task.destroy()}
}
async function pdfStaticControl(page,tmp,frame,label,expected,oldZoom,raster=false,compareBackground=false){
  const w=parseFloat(frame.width),h=parseFloat(frame.height);
  assert.ok(Number.isFinite(w)&&w>0&&w<=4096&&Number.isFinite(h)&&h>0&&h<=32768);
  assert.equal(frame.sandbox,'');
  assert.ok(await page.evaluate(markup=>{
    const doc=new DOMParser().parseFromString(markup,'text/html');
    const policy=doc.querySelector('meta[http-equiv="Content-Security-Policy"]');
    return !!policy&&policy.content.includes("script-src 'none'")&&policy.content.includes("connect-src 'none'")&&
      !doc.querySelector('script,iframe,object,embed');
  },frame.markup),'Unexpected synthetic control markup');
  const css='@page{size:A4 landscape;margin:12mm}';
  const escape=value=>String(value).replace(/&/g,'&amp;').replace(/"/g,'&quot;');
  const scale=Math.min(1,945/w,529/h);
  // Direct printing uses the same prepared, JS-free synthetic document
  // and CSP. Old zoom control reproduces the former isolated frame CSS.
  // Remove the new product-only rule for the old-zoom and baseline controls.
  // Do not touch source CSS or the prepared document policy.
  const baseline=await page.evaluate(markup=>{
    const doc=new DOMParser().parseFromString(markup,'text/html');
    doc.querySelectorAll('style[data-pdf-static-color]').forEach(e=>e.remove());
    return '<!doctype html>\n'+doc.documentElement.outerHTML;
  },frame.markup);
  const markup=oldZoom?
    '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; frame-src about:; script-src \'none\'; connect-src \'none\'; base-uri \'none\'; form-action \'none\'"><style>'+
    css+'html,body{margin:0;height:auto;overflow:visible}iframe{display:block;border:0;background:white;break-inside:avoid;break-after:auto}</style></head><body>'+
    '<div id="pdfPrintArea" data-slides><iframe sandbox="" inert style="width:'+w+'px;height:'+h+'px;zoom:'+scale+'" srcdoc="'+escape(baseline)+'"></iframe></div></body></html>':
    baseline.replace('</head>','<style>'+css+'html{width:'+w+'px;min-height:'+h+'px}</style></head>');
  const control=await page.context().newPage();
  try{
    const file=path.join(tmp,'pdf-static-control-'+label+'.html');
    await fs.writeFile(file,markup,'utf8');
    await control.goto(pathToFileURL(file).href,{waitUntil:'load'});
    for(const child of control.frames())await child.evaluate(()=>document.fonts.ready.then(()=>undefined));
    if(oldZoom){
      const screen=await pdfSlideGeometry(control);
      let printed;
      try{await control.emulateMedia({media:'print'});printed=await pdfSlideGeometry(control)}
      finally{await control.emulateMedia({media:null})}
      console.error('PDF static old zoom '+label+' '+JSON.stringify({screen,printed}));
    }
    const bytes=await control.pdf({preferCSSPageSize:true,printBackground:true,displayHeaderFooter:false});
    await pdfStaticDiagnostic(bytes,label,[1],[expected],raster);
    if(compareBackground){
      try{await assertPdfSlideEdgePaint(bytes,[1]);console.log('PDF static direct edge paint PASS '+label)}
      catch(error){console.error('PDF static direct edge paint FAIL '+label+': '+error.message)}
    }
  }finally{await control.close()}
}
test('188 PDF actual print-engine output',async (page,tmp)=>{
  const strictJapanese=process.env.QA_PDF_STRICT_JAPANESE==='1';
  const files=[],geometry=[];
  await page.exposeFunction('qaRenderPdf',async()=>{
    const file=path.join(tmp,'pdf-acceptance-'+files.length+'.pdf');
    const screen=await pdfSlideGeometry(page),shortScreen=await pdfShortWideGeometry(page),mediaScreen=await pdfMediaGrowthGeometry(page);
    let printed=[],shortPrinted=[],mediaPrinted=[];
    if(screen.length||shortScreen.length||mediaScreen.length){
      try{
        await page.emulateMedia({media:'print'});
        printed=await pdfSlideGeometry(page);shortPrinted=await pdfShortWideGeometry(page);mediaPrinted=await pdfMediaGrowthGeometry(page);
      }finally{await page.emulateMedia({media:null})}
      if(screen.length)console.log('PDF slide geometry '+files.length+': '+JSON.stringify({screen,printed}));
      if(shortScreen.length)console.log('PDF short geometry '+files.length+': '+JSON.stringify({screen:shortScreen,printed:shortPrinted}));
      if(mediaScreen.length)console.log('PDF media growth geometry '+files.length+': '+JSON.stringify({screen:mediaScreen,printed:mediaPrinted}));
    }
    const bytes=await page.pdf({path:file,preferCSSPageSize:true,printBackground:true,displayHeaderFooter:false});
    files.push(bytes);geometry.push({screen,printed,shortScreen,shortPrinted,mediaScreen,mediaPrinted});
  });
  await page.evaluate(()=>{
    // A visible synthetic marker outside the print area must not be printed.
    const marker=document.createElement('span');marker.textContent='QA-EDITOR-UI';
    marker.style.cssText='position:fixed;left:0;top:0;z-index:9999;background:white';
    document.body.append(marker);
    window.qaPdfPrintTexts=[];
    window.qaPdfPrintFrames=[];
    window.print=()=>{
      const area=document.getElementById('pdfPrintArea');
      window.qaPdfPrintFrames.push(Array.from(area.querySelectorAll('iframe'),f=>({
        markup:f.srcdoc,width:f.style.width,height:f.style.height,zoom:f.style.zoom,sandbox:f.getAttribute('sandbox')
      })));
      window.qaPdfPrintTexts.push(Array.from(area.querySelectorAll('iframe'),f=>{
        const doc=new DOMParser().parseFromString(f.srcdoc,'text/html');
        const content=area.hasAttribute('data-slides')?doc.querySelector('.slide.on'):doc.body;
        const visible=area.hasAttribute('data-flow-pages')?
          Array.from(content.children).filter(el=>el.style.display!=='none').map(el=>el.textContent).join(''):content.textContent;
        return visible.replace(/\s+/g,'');
      }));
      return window.qaRenderPdf();
    };
  });
  async function capture(expectedCount,expectedPrintTexts,printCss=false){
    const before=await page.evaluate(()=>({source,original,saved,history:editHistory.state(),index:pageState?.index??null}));
    if(printCss)await Promise.all([answer(page,true,/印刷用CSS.*欠け.*全ページ/),click(page,'pdfSave')]);
    else await click(page,'pdfSave');
    await until(async()=>{
      assert.equal(await page.evaluate(()=>pdfJob===null),true,'Print preparation/cleanup pending');
      assert.match(await field(page,'status').innerText(),/印刷プレビューを終了しました/);
      assert.equal(files.length,expectedCount);
    },35000);
    assert.equal(await field(page,'pdfPrintArea').count(),0);
    assert.deepEqual(await page.evaluate(()=>({source,original,saved,history:editHistory.state(),index:pageState?.index??null})),before);
    assert.deepEqual(await page.evaluate(()=>window.qaPdfPrintTexts.at(-1)),expectedPrintTexts,
      'Exact Japanese and markers in prepared print DOM');
    return pdfPageTexts(files.at(-1));
  }
  // Named Windows font families with fallback; not a visual or font identity test.
  // Exact Japanese in print DOM, actual PDF coverage; strict extraction in #82.
  const singleJa='窓口案内（ひらがな・カタカナ・漢字）、受付時間：９時。';
  const tableJa='申請書類を確認します。';
  const single=html('<h1>QA-SINGLE</h1><p style="font-family:Meiryo,sans-serif;font-size:22px">'+singleJa+'</p>'+
    '<table><tr><td>QA-TABLE</td><td>'+tableJa+'</td></tr></table>');
  await loadPayload(page,'pdf-real-single.html',single);
  const singleSegments=[['QA-SINGLE',singleJa],['QA-TABLE',tableJa]];
  const one=await capture(1,[singleSegments.flat().join('')]);
  assert.equal(one.length,1,'Single document must produce one page');
  assertPdfMarkers(one,['QA-SINGLE','QA-TABLE']);
  assertPdfJapaneseCoverage(one,singleSegments);

  const slideJa=['市民サービスのご案内。','窓口の受付は午前九時です。','手続きの詳細は、担当窓口へ。'];
  const editedJa='窓口の受付は午前八時半です。';
  const raw='<!doctype html><html lang="ja"><head><meta charset="utf-8"><style>body{margin:0}.slide{display:none;width:800px;height:450px;padding:12px;box-sizing:border-box}.slide.on{display:block}@media print{.slide{display:block!important}}</style></head><body>'+
    '<section class="slide on"><h1>QA-SLIDE-1</h1><p style="font-family:Meiryo,sans-serif;font-size:24px;font-weight:bold">'+slideJa[0]+'</p></section>'+
    '<section class="slide"><h1>QA-SLIDE-2</h1><p>QA-OLD</p><p style="font-family:\'Yu Gothic\',sans-serif;font-size:20px;font-style:italic">'+slideJa[1]+'</p></section>'+
    '<section class="slide"><h1>QA-SLIDE-3</h1><p style="font-family:\'MS Gothic\',monospace;font-size:16px">'+slideJa[2]+'</p></section>'+
    '<script>document.body.insertAdjacentText("beforeend","QA-JS-RAN")<\/script></body></html>';
  await loadPayload(page,'pdf-real-slides.html',raw);
  await staticPage(page,1,3);
  await click(page,'pageNext');await staticPage(page,2,3);
  await openDetails(page,'codePanel');
  const edited=raw.replace('QA-OLD','QA-EDITED').replace(slideJa[1],editedJa);
  await field(page,'code').fill(edited);
  await click(page,'codeApply');await settledLoad(page);
  await staticPage(page,2,3);
  const expectedJa=[slideJa[0],editedJa,slideJa[2]];
  const slideSegments=[[['QA-SLIDE-1',expectedJa[0]]],
    [['QA-SLIDE-2',''],['QA-EDITED',expectedJa[1]]],[['QA-SLIDE-3',expectedJa[2]]]];
  const slides=await capture(2,slideSegments.map(segments=>segments.flat().join('')),true);
  assert.equal(slides.length,3,'Three static slides must produce exactly three pages');
  assertPdfMarkers(slides,['QA-SLIDE-1','QA-SLIDE-2','QA-EDITED','QA-SLIDE-3']);
  for(let i=0;i<3;i++){
    assert.ok(slides[i].includes('QA-SLIDE-'+(i+1)),'Slide printed on wrong page '+(i+1));
    assertPdfJapaneseCoverage([slides[i]],slideSegments[i]);
  }
  assert.ok(!slides.join('').includes(slideJa[1]),'Old Japanese text still printed');
  assert.deepEqual(await download(page,'pdf-real-slides_編集済.html'),Buffer.from(edited));
  await click(page,'undo');await settledLoad(page);assert.equal(await source(page),raw);
  await click(page,'redo');await settledLoad(page);assert.equal(await source(page),edited);

  const markers=Array.from({length:30},(_,i)=>'QA-FLOW-'+String(i+1).padStart(2,'0'));
  const flowJa=markers.map((_,i)=>'第'+String(i+1).padStart(2,'0')+'項：申請の手順を確認します。');
  const endJa='以上でご案内を終了します。';
  const flow=html(markers.map((marker,i)=>'<p style="height:85px;margin:0;font-family:Meiryo,sans-serif">'+marker+' '+flowJa[i]+'</p>').join('')+'<p>QA-FLOW-END '+endJa+'</p>');
  await Promise.all([answer(page,true,/原本との差分や未反映の入力を破棄/),loadPayload(page,'pdf-real-flow.html',flow)]);
  const flowSegments=markers.map((marker,i)=>[marker,flowJa[i]]).concat([['QA-FLOW-END',endJa]]);
  const flowGroups=[flowSegments.slice(0,11),flowSegments.slice(11,22),flowSegments.slice(22)];
  const pages=await capture(3,flowGroups.map(group=>group.flat().join('')));
  assert.equal(pages.length,flowGroups.length,'Long flow must produce one PDF page per verified block group');
  assertPdfMarkers(pages,[...markers,'QA-FLOW-END']);
  assert.ok(pages.at(-1).includes('QA-FLOW-END'),'Flow end must be on the final page');
  try{assertPdfJapaneseCoverage(pages,flowSegments)}
  catch(error){
    try{
      const frames=await page.evaluate(()=>window.qaPdfPrintFrames.at(-1));
      assert.ok(frames.every(f=>f.sandbox===''));
      if(frames.length===1){
        try{await diagnoseFlowPdf(page,tmp,flow,files[2],frames[0],flowSegments)}
        catch(diagnosticError){console.error('PDF flow diagnostic failed:',diagnosticError)}
        try{await probeWholeParagraphPrint(page,tmp,frames[0],flowSegments)}
        catch(probeError){console.error('PDF whole-paragraph probe FAIL:',probeError)}
      }else{
        console.error('PDF paged flow frame geometry='+JSON.stringify(frames.map(({width,height,zoom,sandbox})=>({width,height,zoom,sandbox}))));
        await pdfPageTexts(files[2],'editor-paged');
      }
    }catch(diagnosticError){console.error('PDF flow diagnostic setup failed:',diagnosticError)}
    throw error;
  }
  flowGroups.forEach((group,i)=>assertPdfJapaneseCoverage([pages[i]],group));
  assertPdfJapaneseCoverage([pages.at(-1).slice(pages.at(-1).indexOf('QA-FLOW-END'))],[['QA-FLOW-END',endJa]]);
  // A second flow fixture with variable-height blocks, a complete table and
  // a data image: do not only validate the original equal-height paragraphs.
  const dataImage=await imageData(page,'image/png',40,20);
  const mixed=html('<p style="height:500px;margin:0">QA-FLOW-01最初の文章。</p>'+
    '<table><tr><td>QA-TABLE表の内容。</td></tr></table>'+
    '<figure><img src="'+dataImage+'" width="40" height="20" alt="合成画像"><figcaption>QA-FLOW-02画像の説明。</figcaption></figure>'+
    '<p style="height:500px;margin:0">QA-FLOW-03次の文章。</p><p>QA-FLOW-END最後の文章。</p>');
  await loadPayload(page,'pdf-real-mixed-flow.html',mixed);
  const mixedGroups=[[['QA-FLOW-01','最初の文章。'],['QA-TABLE','表の内容。'],['QA-FLOW-02','画像の説明。']],
    [['QA-FLOW-03','次の文章。'],['QA-FLOW-END','最後の文章。']]];
  const mixedPages=await capture(4,mixedGroups.map(group=>group.flat().join('')));
  assert.equal(mixedPages.length,2,'Mixed flow PDF page count');
  assertPdfMarkers(mixedPages,mixedGroups.flat().map(segment=>segment[0]));
  mixedGroups.forEach((group,i)=>assertPdfJapaneseCoverage([mixedPages[i]],group));
  const mixedFrames=await page.evaluate(()=>window.qaPdfPrintFrames.at(-1).map(f=>{
    const doc=new DOMParser().parseFromString(f.markup,'text/html');
    const visible=Array.from(doc.body.children).filter(el=>el.style.display!=='none');
    return {sandbox:f.sandbox,images:visible.reduce((n,el)=>n+el.querySelectorAll('img[src^="data:image/"]').length,0),
      tables:visible.filter(el=>el.localName==='table').length};
  }));
  assert.deepEqual(mixedFrames,[{sandbox:'',images:1,tables:1},{sandbox:'',images:0,tables:0}]);
  console.log('Mixed flow verified: 2 pages, variable block heights, whole table and image in prepared print DOM');
  console.log('PDF output verified: single='+one.length+', slides='+slides.length+', flow='+pages.length);
  console.log('Exact Japanese print DOM and actual PDF segment coverage verified (Han identity not verified)');
  // Real sample from Help, including committed editing on the second page.
  await click(page,'helpOpen');await click(page,'helpSample');await settledLoad(page);
  await staticPage(page,1,5);
  const sampleRaw=await source(page);
  assert.equal(sampleRaw,await page.evaluate(()=>fixture));
  const sampleEdited=sampleRaw.replace('窓口の受付時間をお知らせします。','窓口の受付は午前八時半です。');
  assert.notEqual(sampleRaw,sampleEdited);
  await click(page,'pageNext');await staticPage(page,2,5);
  await openDetails(page,'codePanel');await field(page,'code').fill(sampleEdited);
  await click(page,'codeApply');await settledLoad(page);await staticPage(page,2,5);
  const sampleTexts=await page.evaluate(raw=>Array.from(new DOMParser().parseFromString(raw,'text/html').querySelectorAll('.slide'),s=>s.textContent.replace(/\s+/g,'')),sampleEdited);
  const samplePages=await capture(5,sampleTexts);
  // Keep every original assertion, but collect sample failures and continue
  // to the scaled-slide checks. Fail the case after collecting evidence.
  const staticFailures=[],sampleFailed=[];
  const check=(label,fn)=>{
    try{fn();console.log(label+' PASS');return true}
    catch(error){staticFailures.push(error);console.error(label+' FAIL: '+error.message);return false}
  };
  check('Built-in sample page count',()=>assert.equal(samplePages.length,5,'Built-in sample page count'));
  const sourceBlocks=await page.evaluate(raw=>{
    const doc=new DOMParser().parseFromString(raw,'text/html');
    return Array.from(doc.querySelectorAll('.slide')[3].children).filter(e=>e.matches('p,h1')&&e.textContent.trim()).map(e=>e.textContent.replace(/\s+/g,''));
  },sampleEdited);
  const positioned=geometry[4].printed[3],blocks=positioned.inner.blocks;
  let positionedMatches=null;
  // Exact DOM sequence is still checked by capture(). The PDF is checked
  // against every source paragraph and its rendered position, not raw
  // text-item emission order (normal flow precedes absolute boxes).
  try{
    assert.deepEqual(blocks.map(b=>b.text),sourceBlocks);
    assert.equal(blocks.filter(b=>b.position==='absolute').length,2);
    assert.deepEqual(geometry[4].screen[3].inner.blocks,blocks,'Sample block geometry changed in print media');
    positionedMatches=await samplePdfPositionedBlocks(files[4],blocks,positioned.outer.width/positioned.outer.cssWidth);
  }catch(error){staticFailures.push(error);console.error('Built-in sample spatial diagnostic FAIL: '+error.message)}
  for(let i=0;i<5;i++){
    if(!check('Built-in sample page '+(i+1)+' text coverage',()=>{
      assert.ok(samplePages[i]?.startsWith('0'+(i+1)+'/05'),'Built-in sample page order');
      if(i===3){
        assert.ok(positionedMatches,'Sample spatial matching did not complete');
        assert.equal(positionedMatches.length,sourceBlocks.length);
        assert.equal(Array.from(samplePages[i]).length,Array.from(sampleTexts[i]).length,'Sample page 4 full text length');
        for(const [j,block] of sourceBlocks.entries())assertPdfJapaneseCoverage([positionedMatches[j]],[['',block]]);
      }else assertPdfJapaneseCoverage([samplePages[i]],[['',sampleTexts[i]]]);
      assert.doesNotMatch(samplePages[i],/QA-EDITOR-UI|PDF保存|HTMLプレゼンテーションエディター/);
    }))sampleFailed.push(i+1);
  }
  check('Built-in sample old text absent',()=>assert.ok(!samplePages.join('').includes('窓口の受付時間をお知らせします。')));
  const sampleFrames=await page.evaluate(()=>window.qaPdfPrintFrames.at(-1));
  if(sampleFailed.length){
    try{await pdfStaticDiagnostic(files[4],'sample-editor',sampleFailed,sampleTexts,true)}
    catch(error){console.error('PDF static sample diagnostic error: '+error.message)}
    for(const n of sampleFailed){
      try{await pdfStaticControl(page,tmp,sampleFrames[n-1],'sample-direct-'+n,sampleTexts[n-1],false,true)}
      catch(error){console.error('PDF static direct control error: '+error.message)}
    }
  }
  try{await pdfStaticControl(page,tmp,sampleFrames[0],'sample-old-zoom',sampleTexts[0],true)}
  catch(error){console.error('PDF static old zoom control error: '+error.message)}
  await click(page,'undo');await settledLoad(page);assert.equal(await source(page),sampleRaw);
  await click(page,'redo');await settledLoad(page);assert.equal(await source(page),sampleEdited);

  // Horizontal and vertical margins force scaling for both fixtures.
  const cyan='data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2224%22 height=%2224%22%3E%3Crect width=%2224%22 height=%2224%22 fill=%22%2300b4d2%22/%3E%3C/svg%3E';
  const wide='<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}.slide{display:none;position:relative;box-sizing:border-box;margin:24px 64px;background:white;font:16px Arial,sans-serif}.slide.on{display:block}</style></head><body>'+
    [960,1280].map((w,i)=>'<section class="slide'+(i?'':' on')+'" style="width:'+w+'px;height:'+(w*9/16)+'px">'+
    '<span style="position:absolute;right:4px;top:100px">QA-RIGHT-'+w+'</span>'+
    '<span style="position:absolute;left:4px;bottom:4px">QA-BOTTOM-'+w+'</span>'+
    '<div style="position:absolute;right:4px;top:160px;width:24px;height:24px;background:#e600aa"></div>'+
    '<img alt="" src="'+cyan+'" style="position:absolute;right:4px;bottom:4px;width:24px;height:24px"></section>').join('')+'</body></html>';
  await Promise.all([answer(page,true,/原本との差分や未反映の入力を破棄/),loadPayload(page,'pdf-wide-slides.html',wide)]);
  const wideTexts=[960,1280].map(w=>'QA-RIGHT-'+w+'QA-BOTTOM-'+w);
  const widePages=await capture(6,wideTexts);
  check('Wide slides text',()=>assert.deepEqual(widePages,wideTexts,'Wide slide PDF text, page order and edge markers'));
  for(const [index,label,count] of [[1,'800px control',3],[4,'built-in sample',5],[5,'wide slides',2]]){
    const g=geometry[index];
    check('PDF static '+label+' geometry',()=>{
      assert.equal(g.screen.length,count,label+' screen iframe count');
      assert.equal(g.printed.length,count,label+' print iframe count');
      assertPdfSlideGeometry(g.screen,label+' screen');
      assertPdfSlideGeometry(g.printed,label+' print');
      assert.deepEqual(g.printed.map(f=>f.inner.viewport),g.screen.map(f=>f.inner.viewport),label+' print viewport changed');
    });
  }
  const scales=geometry[5].printed.map(({outer:o})=>o.width/o.cssWidth);
  check('Wide slides scaling',()=>{
    assert.equal(scales.length,2);
    assert.ok(scales.every(s=>s<1),'Both wide slide fixtures must exercise scaling');
  });
  try{await assertPdfSlideEdgePaint(files[5],scales);console.log('Wide slides actual PDF edge paint PASS')}
  catch(error){staticFailures.push(error);console.error('Wide slides actual PDF edge paint FAIL: '+error.message)}
  const wideFrames=await page.evaluate(()=>window.qaPdfPrintFrames.at(-1));
  // Direct control with original background CSS, no product color request.
  // Use the 960px fixture only: 1280px cannot fit unscaled on A4.
  try{await pdfStaticControl(page,tmp,wideFrames[0],'wide-direct-background',wideTexts[0],false,true,true)}
  catch(error){console.error('PDF static background direct control error: '+error.message)}
  if(staticFailures.length){
    try{await pdfStaticDiagnostic(files[5],'wide-editor',[1,2],wideTexts,true)}
    catch(error){console.error('PDF static wide diagnostic error: '+error.message)}
  }
  for(let i=0;i<wideFrames.length;i++){
    try{await pdfStaticControl(page,tmp,wideFrames[i],'wide-old-zoom-'+(i+1),wideTexts[i],true)}
    catch(error){console.error('PDF static wide old zoom control error: '+error.message)}
  }
  if(staticFailures.length)throw new AggregateError(staticFailures,'Static PDF regression failed: '+staticFailures.map(e=>e.message).join('; '));
  console.log('Built-in sample: 5 pages, edited text and full page text coverage; wide slides: 2 pages and edge paint verified');
  // Regression for the confirmed short non-slide zoom clipping defect:
  // an unscaled control and two widths requiring shrinkage. No .slide and no
  // long-flow split. Explicit source print color fidelity isolates clipping
  // from the separate browser background setting; the source is unchanged.
  for(const [width,height] of [[680,450],[960,540],[1280,720]]){
    const label='Short non-slide '+width+'x'+height;
    const expected='QA-SHORT-RIGHT-'+width+'QA-SHORT-BOTTOM-'+width;
    const raw='<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}#qa-short-wide{position:relative;box-sizing:border-box;font:16px Arial,sans-serif}#qa-short-square{print-color-adjust:exact;-webkit-print-color-adjust:exact}</style></head><body>'+
      '<div id="qa-short-wide" style="width:'+width+'px;height:'+height+'px">'+
      '<span id="qa-short-right" style="position:absolute;right:4px;top:100px">QA-SHORT-RIGHT-'+width+'</span>'+
      '<span id="qa-short-bottom" style="position:absolute;left:4px;bottom:4px">QA-SHORT-BOTTOM-'+width+'</span>'+
      '<div id="qa-short-square" style="position:absolute;right:4px;top:160px;width:24px;height:24px;background:#e600aa"></div>'+
      '<img id="qa-short-image" alt="" src="'+cyan+'" style="position:absolute;right:4px;bottom:4px;width:24px;height:24px"></div></body></html>';
    await loadPayload(page,'pdf-short-wide-'+width+'.html',raw);
    const idx=files.length,startFailures=staticFailures.length;
    const output=await capture(idx+1,[expected]);
    check(label+' page count and exact edge text',()=>assert.deepEqual(output,[expected]));
    const frame=await page.evaluate(()=>window.qaPdfPrintFrames.at(-1));
    const g=geometry[idx];
    check(label+' print handoff',()=>{
      assert.equal(frame.length,1);assert.equal(frame[0].sandbox,'');
      assert.equal(parseFloat(frame[0].width),width);assert.equal(parseFloat(frame[0].height),height);
      assert.equal(g.shortScreen.length,1);assert.equal(g.shortPrinted.length,1);
      for(const {outer:o,inner:d} of [...g.shortScreen,...g.shortPrinted]){
        assert.deepEqual([o.clientWidth,o.clientHeight],[width,height],label+' outer layout size');
        assert.deepEqual(d.viewport,[width,height],label+' internal viewport');
        assert.deepEqual([d.root.clientWidth,d.root.clientHeight],d.viewport,label+' scrollbar-free root');
        assert.ok(d.root.scrollWidth<=width&&d.root.scrollHeight<=height&&d.body.scrollWidth<=width&&d.body.scrollHeight<=height,label+' scroll extent');
        for(const r of [d.box,d.right,d.bottom,d.square,d.image])assert.ok(r[0]>=-.5&&r[1]>=-.5&&r[2]<=width+.5&&r[3]<=height+.5,label+' content bounds '+JSON.stringify(r));
        assert.ok(d.imageReady,label+' embedded image loaded');
        assert.equal(d.background,'rgb(230, 0, 170)');assert.equal(d.colorAdjust,'exact');
        assert.ok(o.width<=703&&o.height<=1032,label+' portrait printable bounds');
        assert.ok(Math.abs(o.width/width-o.height/height)<.002,label+' uniform scale');
        assert.ok(width===680?Math.abs(o.width/width-1)<.002:o.width/width<1,label+' control/required shrinkage');
        assert.equal(o.zoom,'1',label+' CSS zoom must not shrink the iframe');
        if(width>680){
          assert.equal(o.wrapped,true,label+' scaled frame has a page wrapper');
          assert.match(o.transform,/^scale\(/);
          assert.ok(o.x>=-.5&&o.y>=-.5&&o.x+o.width<=o.parentWidth+.5&&o.y+o.height<=o.parentHeight+.5,label+' wrapper bounds');
          assert.ok(Math.abs(o.width-680)<=.5,label+' portrait fit target');
          assert.ok(o.parentWidth<=680.5&&o.parentHeight<=1000.5,label+' wrapper printable bounds');
        }else assert.equal(o.wrapped,false,label+' unscaled control path');
      }
    });
    if(g.shortPrinted.length===1){
      const scale=g.shortPrinted[0].outer.width/width;
      try{
        await assertPdfSlideEdgePaint(files[idx],[scale],[[[width-28,160],[width-28,height-28]]]);
        console.log(label+' actual PDF edge paint PASS');
      }catch(error){staticFailures.push(error);console.error(label+' actual PDF edge paint FAIL: '+error.message)}
    }else{
      staticFailures.push(Error(label+' no print-media geometry'));
    }
    if(staticFailures.length>startFailures){
      try{await pdfStaticDiagnostic(files[idx],'short-editor-'+width,[1],[expected],true)}
      catch(error){console.error(label+' diagnostic error: '+error.message)}
    }
  }
  if(staticFailures.length)throw new AggregateError(staticFailures,'Short/non-slide PDF regression failed: '+staticFailures.map(e=>e.message).join('; '));
  console.log('Short non-slide PDFs: 680px control, 960px and 1280px scaled documents verified');
  // Conditional C (#67): all explicit print CSS warns before handoff.
  // The within-viewport controls must still print completely. For the
  // exact known overflowing synthetic cases, verify the warning/cancel/
  // state protection and record actual output without calling it complete.
  verifyPdfMediaPaintPolicy();
  // Invalid PDF input must reject even for a fixture with permitted missing paint.
  await assert.rejects(()=>assertPdfSlideEdgePaint(Buffer.from('not a PDF'),[1],null,{kind:'width'}));
  for(const slidesMode of [true,false]){
    for(const [kind,pw,ph] of [['within',900,500],['width',1400,540],['height',960,900]]){
      const mode=slidesMode?'slide':'short',label='Print CSS '+mode+' '+kind;
      const tag=slidesMode?'section':'div',attr=slidesMode?' class="slide on"':'';
      const expected='QA-MEDIA-RIGHT-'+mode+'-'+kind+'QA-MEDIA-BOTTOM-'+mode+'-'+kind;
      const raw='<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}'+
        (slidesMode?'.slide{display:none}.slide.on{display:block}':'')+
        '#qa-media-growth{position:relative;box-sizing:border-box;width:960px;height:540px;font:16px Arial,sans-serif}'+
        '#qa-media-square{print-color-adjust:exact;-webkit-print-color-adjust:exact}'+
        '@media print{#qa-media-growth{width:'+pw+'px;height:'+ph+'px}}</style></head><body>'+
        '<'+tag+attr+' id="qa-media-growth">'+
        '<span id="qa-media-right" style="position:absolute;right:4px;top:100px">QA-MEDIA-RIGHT-'+mode+'-'+kind+'</span>'+
        '<span id="qa-media-bottom" style="position:absolute;left:4px;bottom:4px">QA-MEDIA-BOTTOM-'+mode+'-'+kind+'</span>'+
        '<div id="qa-media-square" style="position:absolute;right:4px;top:160px;width:24px;height:24px;background:#e600aa"></div>'+
        '<img id="qa-media-image" alt="" src="'+cyan+'" style="position:absolute;right:4px;bottom:4px;width:24px;height:24px"></'+tag+'></body></html>';
      await loadPayload(page,'pdf-media-'+mode+'-'+kind+'.html',raw);
      const idx=files.length,startFailures=staticFailures.length;
      const before=await page.evaluate(()=>({source,original,saved,history:editHistory.state(),index:pageState?.index??null,prints:window.qaPdfPrintFrames.length}));
      await Promise.all([answer(page,false,/印刷用CSS.*欠け.*全ページ/),click(page,'pdfSave')]);
      await status(page,'status',/PDF保存を取り消しました/);
      assert.equal(files.length,idx,label+' cancelled PDF count');
      assert.equal(await field(page,'pdfPrintArea').count(),0);
      assert.equal(await page.evaluate(()=>pdfJob),null);
      assert.equal(await field(page,'pdfSave').isEnabled(),true);
      assert.deepEqual(await page.evaluate(()=>({source,original,saved,history:editHistory.state(),index:pageState?.index??null,prints:window.qaPdfPrintFrames.length})),before);
      const output=await capture(idx+1,[expected],true);
      const g=geometry[idx],frame=await page.evaluate(()=>window.qaPdfPrintFrames.at(-1));
      const measured=check(label+' media measurement',()=>{
        assert.equal(frame.length,1);assert.equal(frame[0].sandbox,'');
        assert.equal(g.mediaScreen.length,1);assert.equal(g.mediaPrinted.length,1);
        const a=g.mediaScreen[0],b=g.mediaPrinted[0];
        assert.equal(a.inner.print,false);assert.equal(b.inner.print,true);
        assert.deepEqual(a.inner.box,[0,0,960,540],label+' screen fixture dimensions');
        assert.deepEqual(b.inner.box,[0,0,pw,ph],label+' print fixture dimensions');
        assert.deepEqual(b.inner.viewport,[b.outer.clientWidth,b.outer.clientHeight],label+' measured print frame');
        assertPdfMediaFits(a,label+' screen');
        assert.ok(b.inner.imageReady,label+' embedded image loaded');
        const d=b.inner,[w,h]=d.viewport;
        assert.deepEqual(d.square,[pw-28,160,pw-4,184],label+' CSS square geometry');
        assert.deepEqual(d.image,[pw-28,ph-28,pw-4,ph-4],label+' data image geometry');
        if(kind==='within')assertPdfMediaFits(b,label+' print');
        else if(pw<=w&&ph<=h)assertPdfMediaFits(b,label+' resolved overflow');
        else if(kind==='width'){
          assert.ok(d.root.scrollWidth>=pw&&pw>w&&ph<=h,label+' width-only overflow');
          assert.ok(d.root.scrollHeight<=h+1&&d.body.scrollHeight<=h+1,label+' no height overflow');
        }else{
          assert.ok(d.root.scrollHeight>=ph&&ph>h&&pw<=w,label+' height-only overflow');
          assert.ok(d.root.scrollWidth<=w+1&&d.body.scrollWidth<=w+1,label+' no width overflow');
        }
      });
      if(measured){
        const f=g.mediaPrinted[0],scale=f.outer.width/f.outer.clientWidth;
        const right='QA-MEDIA-RIGHT-'+mode+'-'+kind,bottom='QA-MEDIA-BOTTOM-'+mode+'-'+kind;
        const missingKey=kind==='width'?'right':'bottom',surviving=kind==='width'?bottom:right;
        check(label+' page/edge text',()=>{
          assertPdfMediaText(output,expected,surviving,pdfMediaMissing(kind,f.inner,missingKey),label);
          if(output[0]!==expected)console.log('KNOWN PRINT CSS LIMITATION '+label+' actual='+JSON.stringify(output)+' expected='+JSON.stringify([expected]));
        });
        // Any thrown exception is a test failure. Only the measured color
        // result of an exact known overflow can be logged as missing.
        try{
          await assertPdfSlideEdgePaint(files[idx],[scale],null,{kind,inner:f.inner,slidesMode,label});
          console.log(label+' actual PDF edge paint policy PASS');
        }catch(error){
          staticFailures.push(error);
          console.error('FAIL '+label+' actual PDF edge paint: '+error.message);
        }
      }
      if(kind!=='within'||staticFailures.length>startFailures){
        try{await pdfStaticDiagnostic(files[idx],'media-'+mode+'-'+kind,[1],[expected],true)}
        catch(error){console.error(label+' diagnostic error: '+error.message)}
      }
    }
  }
  if(staticFailures.length)throw new AggregateError(staticFailures,'Print CSS regression failed: '+staticFailures.map(e=>e.message).join('; '));
  console.log('Print CSS: normal controls complete; known overflow cases warning/cancel/continuation verified, visual completeness not guaranteed');
  if(strictJapanese){
    // Preserve the original strict checks; run after the base checks.
    try{assertJapanesePdfText(one,[singleJa,tableJa])}
    catch(error){
      try{await diagnoseSinglePdf(page,tmp,single,files[0])}
      catch(diagnosticError){console.error('PDF direct diagnostic failed:',diagnosticError)}
      throw error;
    }
    assertJapanesePdfText(slides,expectedJa,[slideJa[1]]);
    for(let i=0;i<3;i++)assert.ok(slides[i].includes(expectedJa[i]),'Japanese text printed on wrong page '+(i+1));
    assertJapanesePdfText(pages,[...flowJa,endJa]);
    assert.ok(pages.at(-1).includes(endJa),'Japanese flow end must be on the final page');
    mixedGroups.forEach((group,i)=>assertJapanesePdfText([mixedPages[i]],group.map(segment=>segment[1])));
    for(let i=0;i<5;i++){
      if(i===3)assert.deepEqual(positionedMatches,sourceBlocks,'Strict Japanese positioned sample blocks');
      else assert.equal(samplePages[i],sampleTexts[i],'Strict Japanese built-in sample page '+(i+1));
    }
    console.log('Strict Japanese PDF text verified: single/table, slides, edited text, flow, end, mixed flow and built-in sample');
  }else{
    console.log('DEFERRED #82: strict Japanese PDF extraction (QA_PDF_STRICT_JAPANESE=1 to run); not verified');
  }
});

async function main() {
  const selection = process.env.QA_CASE;
  const smokeCaseNumbers = new Set(['01', '03', '21', '29', '31', '32', '37', '53', '54', '56', '66', '78', '81', '91', '93', '95', '96', '97', '98', '99', '100', '101', '102', '103', '104', '105', '106', '107', '108', '109', '110', '111', '112', '113', '114', '115', '116', '117', '118', '119', '120', '121', '122', '123', '124', '125', '126', '127', '128', '129', '130', '131', '132', '133', '134', '135', '136', '137', '138', '139', '140', '141', '142', '143', '144', '145', '146', '147', '148', '149', '150', '151', '152', '153', '154', '155', '156', '157', '158', '159', '160', '161', '162', '163', '164', '165', '166', '167', '168', '169', '170', '171', '172', '173', '174', '176', '177', '178', '179', '180', '181', '182', '183', '184', '185', '186', '187', '188', '189', '196', '197']);
  // Release checks (#23). The main browser runs representative open, edit and
  // save operations; the other browser runs only what differs between browsers
  // (IME, zoom, pointer and drag geometry, text layout, viewport sizes).
  const releaseSets = {
    'release-main': ['01', '02', '03', '05', '08', '10', '11', '16', '17', '21', '31', '34', '83', '59', '124', '155'],
    'release-diff': ['05', '22', '50', '67', '80', '98', '128', '165'],
  };
  const number = name => name.split(' ', 1)[0];
  const chosen = selection === 'smoke'
    ? cases.filter(({ name, fullOnly }) => !fullOnly && (name.startsWith('175 ') || smokeCaseNumbers.has(number(name))))
    : releaseSets[selection]
      ? cases.filter(({ name }) => releaseSets[selection].includes(number(name)))
      : cases.filter(({ name }) => !selection || name.startsWith(selection));
  if (releaseSets[selection]) assert.equal(chosen.length, releaseSets[selection].length, 'A release case was renamed or removed');
  assert.ok(chosen.length, 'No case matches QA_CASE');
  const started = performance.now();
  const workers = process.env.QA_WORKERS ?? (smoke && !captures ? '2' : '1');
  assert.ok(workers === '1' || workers === '2', 'QA_WORKERS must be 1 or 2');
  console.log(`Running ${chosen.length} cases with up to ${workers} browser worker(s).`);

  let passed = 0;
  if (workers === '1') {
    passed = await runCases(chosen);
  } else {
    // Workers take the next case from one iterator and each launches its own browser.
    const parallel = chosen.filter(({ usesClipboard }) => !usesClipboard);
    const queue = parallel.values();
    const results = await Promise.all(Array.from({ length: Math.min(2, parallel.length) }, () => runCases(queue)));
    passed = results.reduce((total, count) => total + count, 0);

    // The OS clipboard is shared. Wait until both browsers close before opening another.
    const clipboard = chosen.filter(({ usesClipboard }) => usesClipboard);
    if (clipboard.length) passed += await runCases(clipboard);
  }
  console.log(passed + '/' + chosen.length + ' passed; passing cases had no uncaught page errors or HTTP(S) requests.');
  console.log('Browser test total: ' + ((performance.now() - started) / 1000).toFixed(2) + 's');
  if (passed !== chosen.length) process.exitCode = 1;
}

async function runCases(queue) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hpe-qa-'));
  let browser;
  let passed = 0;
  try {
    browser = await chromium.launch({ channel, headless: true, chromiumSandbox: true });
    console.log(process.platform + ' / ' + os.release() + ' / ' + channel + ' ' + browser.version() + ' / file:// / offline');
    for (const { name, run } of queue) {
      const started = performance.now();
      const context = await browser.newContext({ offline: true, viewport: { width: 1440, height: 1200 } });
      let failure;
      try {
        context.setDefaultTimeout(4500);
        const page = await context.newPage();
        const errors = [];
        const network = [];
        page.on('pageerror', (error) => errors.push(error.message));
        context.on('request', (request) => {
          if (/^https?:/i.test(request.url())) network.push(request.url());
        });
        // Case 94 alone needs a capture listener registered before product JS.
        if(name.startsWith('94 '))await page.addInitScript(()=>{
          window.qaDroppedPageResponses=[];
          window.addEventListener('message',e=>{
            const req=typeof pageRequest==='undefined'?null:pageRequest;
            if(!req||!window.qaDropPageResponse||e.source!==document.getElementById('preview')?.contentWindow||e.data?.key!==session||e.data?.seq!==req.seq||e.data?.kind!==window.qaDropPageResponse)return;
            window.qaDroppedPageResponses.push(e.data.kind);window.qaDropPageResponse=null;e.stopImmediatePropagation();
          },true);
        });
        if(name.startsWith('173 '))await page.addInitScript(()=>{
          window.addEventListener('message',e=>{
            if(!window.qaDropSlideDeletionReply||e.source!==document.getElementById('preview')?.contentWindow||
              e.data?.key!==session||e.data?.kind!=='page-delete-checked'||e.data.seq!==pending?.seq)return;
            window.qaDropSlideDeletionReply=false;
            e.stopImmediatePropagation();
          },true);
        });
        if(/^(127|133) /.test(name))await page.addInitScript(()=>{
          window.qaDirectReplies=[];
          window.addEventListener('message',e=>{
            if(!window.qaDropDirectResponse||e.source!==document.getElementById('preview')?.contentWindow||
              e.data?.key!==session||e.data?.kind!=='patched'||!pending?.direct||e.data.seq!==pending.seq)return;
            window.qaDirectReplies.push(new MessageEvent('message',{data:e.data,source:e.source,origin:e.origin}));
            window.qaDropDirectResponse=false;window.qaDroppedDirectResponse=true;e.stopImmediatePropagation();
          },true);
        });
        // Register before product JS, as with cases 94, 127 and 133.
        // Adding a listener during the test is too late for window message events.
        if(name.startsWith('183 '))await page.addInitScript(()=>{
          window.qaCellReplies=[];
          window.addEventListener('message',e=>{
            if(!window.qaHoldCellReply||e.source!==document.getElementById('preview')?.contentWindow||
              e.data?.kind!=='cell-edit-selected'||e.data.key!==session||e.data.cellToken!==cellEditRequest?.token)return;
            window.qaCellReplies.push(new MessageEvent('message',{data:e.data,source:e.source,origin:e.origin}));
            window.qaHoldCellReply=false;e.stopImmediatePropagation();
          },true);
        });
        await page.goto(pathToFileURL(app).href, { timeout: 15000 });
        if(!/^(01|178) /.test(name)){
          await click(page,'startupSample');
          await settledLoad(page);
        }
        await run(page, tmp);
        assert.deepEqual(errors, [], 'Uncaught page errors');
        assert.deepEqual(network, [], 'HTTP(S) requests');
      } catch (error) {
        failure = error?.stack ?? String(error);
      } finally {
        await context.close();
      }
      const elapsed = ((performance.now() - started) / 1000).toFixed(2) + 's';
      if (failure !== undefined) {
        console.error('FAIL ' + name + ' (' + elapsed + ')\n' + failure);
      } else {
        console.log('PASS ' + name + ' (' + elapsed + ')');
        passed++;
      }
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
  return passed;
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
