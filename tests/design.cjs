// 初回、編集への復帰、投影の行き来を実際の表示領域で確認する。
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
let browser;
before(async () => { browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch(); });
after(async () => { await browser.close(); });

async function start(t, width) {
  const page = await browser.newPage({ viewport: {width, height: 844}, isMobile: width < 600, hasTouch: width < 600 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(60000);
  await page.route('https://generativelanguage.googleapis.com/**', route => route.abort());
  await page.goto(process.env.BASE_URL || 'http://127.0.0.1:19020/');
  await page.waitForSelector('#run-btn:enabled');
  return page;
}

const code = page => page.locator('#panel-code .CodeMirror');
const edit = (page, text) => code(page).evaluate((el, text) => el.CodeMirror.setValue(text), text);
async function inView(p, selector) {
  const box = await p.locator(selector).first().boundingBox();
  const {width, height} = p.viewportSize();
  assert.ok(box && box.y >= -1 && box.x >= -1 && box.y + box.height <= height + 1 && box.x + box.width <= width + 1,
    selector + ' ' + JSON.stringify(box));
}
test('拡大して実行しても入力待ちが隠れず、止めて再開できる', async t => {
  const p = await start(t, 1280);
  await p.click('#panel-code .panel-max');
  await p.click('#run-btn');
  await p.waitForSelector('#runtime-input-container.is-asking', {state:'attached'});
  await inView(p, '#runtime-input');
  await p.fill('#runtime-input', '未送信');
  await p.click('#runtime-stop');
  await p.waitForSelector('#output:has-text("止めました")');
  await p.click('#run-btn');
  await p.fill('#runtime-input','青空');
  await p.press('#runtime-input','Enter');
  await p.waitForSelector('#output:has-text("ようこそ 青空")');
  assert.doesNotMatch(await p.textContent('#output'), /未送信/);
});

test('投影時のコードと図と値に同じ停止位置を示し、表記を替えても保つ', async t => {
  const p = await start(t,1280);
  await edit(p, 'total = 5\ntotal += 7\nprint(total)');
  await p.click('#step-btn');
  await p.keyboard.press('ArrowRight');
  await p.keyboard.press('ArrowRight');
  await inView(p, '#panel-flow');
  await p.waitForSelector('#flowchart .step-active .label');
  for (const s of ['.step-line-gutter .CodeMirror-linenumber','#flowchart .step-active .label',
      '.var-card.is-changed .var-now','#step-next','#output']) await inView(p,s);
  assert.equal(await p.textContent('.var-card.is-changed .var-now'),'12');
  assert.match(await p.textContent('#flow-position'), /次.*3 行目/);
  await inView(p, '#flowchart .trace-pointer');
  assert.equal(await p.textContent('#flowchart .trace-pointer'),'3');
  await p.click('#flow-ktph');
  await p.waitForSelector('#flowchart pre .step-active');
  assert.equal(await p.textContent('#flow-title'), '共通テスト表記');
  assert.match(await p.textContent('#flow-position'), /次.*3 行目/);
  await p.click('#panel-flow .panel-max');
  await p.keyboard.press('Escape');
  assert.equal(await p.isVisible('#step-panel'),true);
  await p.keyboard.press('Escape');
  assert.equal(await p.isVisible('#step-panel'),false);
  await p.click('[data-layout="4"]');
  for (const id of ['code','flow','blocks','output']) await inView(p, '#panel-'+id);
});

for (const width of [390,320]) test('手元で入力、例外行に戻り、キーボードで修正・再実行 '+width, async t=>{
  const p=await start(t,width);
  await inView(p,'#output');
  await p.tap('#run-btn');
  await p.waitForSelector('#runtime-input');
  await inView(p,'#runtime-input');
  await inView(p,'#runtime-stop');
  await inView(p,'#run-btn');
  assert.equal(await p.textContent('#run-state'), '入力待ち');
  assert.ok(await p.locator('#run-state').evaluate(el =>
    el.getBoundingClientRect().right <= el.parentElement.getBoundingClientRect().right + 1));
  await p.tap('#runtime-stop');
  await p.waitForSelector('#output:has-text("止めました")');
  await edit(p,'cost = 24\nsize = 0\nprint(cost // size)');
  await p.tap('[role=tab][data-stage=panel-flow]');
  await p.tap('#run-btn');
  await p.waitForSelector('#output:has-text("ZeroDivisionError")');
  await inView(p,'#locate-error');
  assert.match(await p.textContent('#locate-error'), /3 行目/);
  await p.tap('#locate-error');
  assert.equal(await code(p).evaluate(e=>e.CodeMirror.getCursor().line),2);
  // タブを開いた直後は CodeMirror が行番号の DOM を作り直す。
  // 同じ描画フレームでエラー行の番号と表示位置の両方を確かめる。
  await p.waitForFunction(() => {
    const number = document.querySelector('.step-fault-gutter .CodeMirror-linenumber');
    if (number?.textContent.trim() !== '3') return false;
    const r = number.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 &&
      r.right <= innerWidth && r.bottom <= innerHeight;
  }, null, {timeout: 1500});
  await p.keyboard.press('ArrowUp');
  await p.keyboard.press('End');
  await p.keyboard.press('Backspace');
  await p.keyboard.insertText('4');
  await p.keyboard.press('Control+Enter');
  await p.waitForSelector('#output:has-text("6")', {timeout:5000});
  assert.equal(await p.textContent('#output'),'6\n');
  assert.equal(await p.isVisible('#locate-error'),false);
  await p.tap('#step-btn');
  await p.keyboard.press('ArrowRight');
  await p.keyboard.press('ArrowRight');
  await inView(p,'.var-card.is-changed .var-now');
  await inView(p,'#step-next');
  await inView(p,'#output');
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0);
});

test('表示タブの矢印では実行位置を動かさず、画面幅が変わっても元の配置に戻る', async t => {
  const p = await start(t, 1280);
  await p.focus('[data-layout="3"]');
  await p.keyboard.press('ArrowLeft');
  await inView(p, '#panel-blocks');
  await p.setViewportSize({width: 390, height: 844});
  await edit(p, 'values = [2, 9]\ni = 2\nprint(values[i])');
  await p.click('#step-btn');
  await p.waitForSelector('#step-next');
  await p.keyboard.press('End');
  const step = await p.textContent('#step-label');
  await p.focus('[role=tab][data-stage=panel-code]');
  await p.keyboard.press('ArrowRight');
  await p.waitForSelector('#flowchart .trace-pointer');
  assert.equal(await p.textContent('#flowchart .trace-pointer'), '3');
  assert.equal(await p.textContent('#step-label'), step);
  assert.match(await p.textContent('#step-caption'), /i = 2/);
  await p.setViewportSize({width: 1280, height: 844});
  await p.click('#step-exit');
  await inView(p, '#panel-blocks');
  await p.click('#locate-error');
  assert.equal(await code(p).evaluate(e => e.CodeMirror.getCursor().line), 2);
  await p.keyboard.press('ArrowUp');
  await p.keyboard.press('End');
  await p.keyboard.press('Backspace');
  await p.keyboard.insertText('1');
  await p.keyboard.press('Control+Enter');
  await p.waitForSelector('#output:has-text("9")');
  assert.equal(await p.textContent('#output'), '9\n');
  assert.equal(await p.isVisible('#locate-error'), false);
});

test('字下げを直した瞬間に古い案内を消し、再び誤ったら案内し直す', async t => {
  const p = await start(t, 390);
  const source = 'for i in range(3):\nprint(i)';
  const tip = p.locator('#panel-code .indent-chip button');
  p.setDefaultTimeout(10000);
  await edit(p, source);
  await tip.waitFor({state:'visible'});
  await p.tap('#run-btn');
  await p.tap('#locate-error');
  await p.keyboard.press('Home');
  await p.keyboard.insertText('    ');
  assert.equal(await code(p).evaluate(el => el.CodeMirror.getLine(1)), '    print(i)');
  assert.equal(await tip.count(), 0);
  await p.keyboard.press('Control+Enter');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal(await p.textContent('#output'), '0\n1\n2\n');
  await edit(p, source);
  await tip.tap();
  assert.equal(await code(p).evaluate(el => el.CodeMirror.getLine(1)), '    print(i)');
  assert.equal(await tip.count(), 0);
});

async function checkLoopPosition(p) {
  await p.waitForSelector('#flowchart .trace-pointer', {timeout: 8000});
  const active = p.locator('#flowchart g.node.step-active');
  assert.deepEqual(await active.locator('.nodeLabel').allTextContents(), ['次の値がある？']);
  const panel = await p.locator('#flowchart').evaluate(el => el.parentElement.getBoundingClientRect().toJSON());
  for (const part of ['polygon', '.trace-pointer']) {
    const r = await active.locator(part).boundingBox();
    assert.ok(r && r.y >= panel.top && r.y+r.height <= panel.bottom &&
      r.x >= panel.left && r.x+r.width <= panel.right, part+' '+JSON.stringify({r,panel}));
  }
  const marker = active.locator('.trace-pointer');
  assert.equal(await marker.textContent(), '1');
  assert.ok(await marker.evaluate(el =>
    getComputedStyle(el.querySelector('path')).fill !== getComputedStyle(el.querySelector('text')).fill));
}

for (const width of [1280,390,320]) test('反復の次の位置は判定1つで、範囲を抜けたら最後の値を保つ '+width, async t => {
  const p = await start(t, width);
  await edit(p, 'for n in range(7, 1, -2):\n    print(n)\nprint(n)');
  await p.click('#step-btn');
  await p.waitForSelector('#step-next');
  for (let i = 0; i < 4; i++) await p.keyboard.press('ArrowRight');
  if (width < 600) await p.tap('[data-stage=panel-flow][role=tab]');
  await checkLoopPosition(p);
  await inView(p, '#flowchart .trace-pointer');
  assert.equal(await p.textContent('#output'), '7\n5\n');
  assert.equal(await p.textContent('.var-now'), '5');
  await p.click('#step-next');
  assert.equal(await p.textContent('#flowchart .trace-pointer'), '2');
  assert.equal(await p.textContent('.var-now'), '3');
  await p.keyboard.press('End');
  assert.equal(await p.textContent('#output'), '7\n5\n3\n3\n');
  await p.click('#step-exit');
  assert.doesNotMatch(await p.innerText('#panel-output .panel-title'), /途中/);
});

for (const lesson of [false, true]) test('反復を途中で終了した出力を区別し、再実行で解除 '+(lesson?'レッスン':'自由制作'), async t => {
  const p = await start(t, 390);
  if (lesson) {
    await p.goto(new URL('lessons.html#intro#for-basic', p.url()).href);
    await p.waitForSelector('#run-btn:enabled');
    await p.tap('[data-stage=flow]');
    await p.waitForSelector('#flowchart svg');
  } else {
    await edit(p, 'for i in range(3):\n    print(i)');
  }
  await p.tap('#step-btn');
  await p.tap('#step-next');
  await p.tap('#step-next');
  if (lesson) await checkLoopPosition(p);
  await p.tap('#step-exit');
  const heading = p.locator('#panel-output .panel-title');
  assert.equal(await p.textContent('#output'), '0\n');
  assert.match(await heading.innerText(), /途中の出力/);
  assert.equal(await p.locator('#output .step-output-new').count(), 0);
  await p.tap('#run-btn');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal(await p.textContent('#output'), '0\n1\n2\n');
  assert.doesNotMatch(await heading.innerText(), /途中/);
});

test('閉じたヒント欄を飛ばし、開いた欄だけをキーで操作できる', async t => {
  const p = await start(t, 390);
  const toggle = p.locator('#toggle-sidebar');
  const inSidebar = () => p.evaluate(() => !!document.activeElement.closest('#sidebar'));
  // macOS の WebKit は標準設定でリンクへ進むときに Option + Tab を使う。
  const linkKey = process.platform === 'darwin' && process.env.ENGINE === 'webkit' ? 'Alt+Tab' : 'Tab';
  for (const key of new Set(['Tab', linkKey])) {
    await p.focus('.mode-switch a:last-child');
    await p.keyboard.press(key);
    assert.equal(await inSidebar(), false);
  }
  await toggle.press('Enter');
  await p.focus('.mode-switch a:last-child');
  for (const [item, key] of [['#welcome-box summary', 'Tab'], ['#welcome-box a', linkKey]]) {
    await p.keyboard.press(key);
    await inView(p, item);
    assert.ok(await p.locator(item).evaluate(el => {
      const r = el.getBoundingClientRect();
      return el === document.activeElement && el.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
    }));
  }
  await p.keyboard.press('Escape');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
});

test('補助操作はキーボードで開閉でき、文字の拡大と復帰ができる', async t => {
  const p = await start(t, 320);
  const menu = '#panel-code summary';
  const font = () => code(p).evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  const original = await font();
  await p.focus(menu);
  await p.keyboard.press('Enter');
  await inView(p, '#code-format');
  await p.click('#code-options .code-zoom button:last-child');
  assert.ok(await font() > original);
  await p.click('#code-options .code-zoom-value');
  assert.equal(await font(), original);
  await p.keyboard.press('Escape');
  assert.equal(await p.isVisible('#code-format'), false);
  assert.equal(await p.locator(menu).evaluate(e => e === document.activeElement), true);
  await edit(p, 'try:\n    print(2)\nfinally:\n    print(5)');
  await p.waitForSelector('#sync-chip.is-warn');
  await inView(p, '#sync-chip');
  assert.equal(await p.locator('#sync-chip').evaluate(el => el.scrollWidth > el.clientWidth), false);
});
