// 静的サーバーを起動し、Playwright が使える環境で node --test tests/classroom.cjs
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser.close(); });

async function open(t, path = '', width = 1280) {
  const page = await browser.newPage({ viewport: { width, height: 840 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.goto(new URL(path, process.env.BASE_URL || 'http://127.0.0.1:19020/').href);
  return page;
}

async function edit(page, code) {
  await page.locator('.CodeMirror').first().evaluate((el, value) => el.CodeMirror.setValue(value), code);
}

test('文字列と注釈内の input は変換せず、空白を挟んだ入力とメソッド連結は実行する', async t => {
  const p = await open(t);
  await edit(p, 'print("input()")  # input()\n');
  await p.click('#run-btn');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal((await p.textContent('#output')).trim(), 'input()');
  assert.equal(await p.isVisible('#step-inputs'), false);
  await edit(p, 'print(input ("値").strip())');
  await p.click('#run-btn');
  await p.fill('#runtime-input', '  test  ');
  await p.press('#runtime-input', 'Enter');
  await p.waitForFunction(() => document.querySelector('#output').textContent.trim().endsWith('test'));
});

test('入力待ちで全消去すると実行・ステップの値と出力も空になる', async t => {
  const p = await open(t);
  await p.fill('#step-input-values', '仮の値');
  await p.click('#run-btn');
  await p.fill('#runtime-input', '入力途中');
  await p.click('#clear-btn');
  await p.click('dialog [data-role=ok]');
  await p.waitForSelector('#runtime-input', { state: 'hidden' });
  await p.waitForFunction(() => document.querySelector('.CodeMirror').CodeMirror.getValue() === '');
  assert.equal(await p.inputValue('#runtime-input'), '');
  assert.equal(await p.inputValue('#step-input-values'), '');
  assert.equal(await p.textContent('#output'), '');
  await p.click('#run-btn');
  assert.match(await p.textContent('#output'), /コードがありません/);
});

test('実行からステップ実行へ進み、表記を保って編集・再描画できる', async t => {
  const p = await open(t);
  await p.click('#run-btn');
  await p.fill('#runtime-input', 'テスト');
  await p.click('#runtime-input-submit');
  await p.waitForFunction(() => document.querySelector('#output').textContent.split('ようこそ').length === 4);
  await p.click('#step-btn');
  await p.click('#step-next');
  await p.click('#step-exit');
  await p.click('[data-layout="2"]');
  await p.click('[data-stage="panel-flow"][role=tab]');
  await p.click('#flow-ktph');
  await edit(p, 'print(1234)');
  await p.click('#flow-refresh');
  await p.waitForSelector('#flowchart pre:has-text("1234")', { timeout: 5000 });
  await p.click('#flow-ktph');
  await p.waitForSelector('#flowchart svg');
  await p.click('[data-stage="panel-blocks"][role=tab]');
  await p.waitForSelector('.blocklyBlockCanvas .blocklyDraggable');
});

test('入門の例題を動かして出力を確認する', async t => {
  const p = await open(t, 'lessons.html');
  await p.click('#run-btn');
  await p.waitForSelector('#output:has-text("こんにちは")');
});

test('サンプルの円を描画して停止し、全消去で白紙に戻す', async t => {
  const p = await open(t, 'drawing.html');
  await p.click('[data-stage="panel-samples"][role=tab]');
  await p.locator('.sample-item').first().click();
  await p.click('#run-btn');
  await p.waitForFunction(() => {
    const ctx = document.querySelector('#canvas').getContext('2d');
    return ctx.getImageData(200, 200, 1, 1).data[0] !== ctx.getImageData(10, 10, 1, 1).data[0];
  });
  await p.click('#stop-btn');
  await p.click('#clear-btn');
  await p.click('dialog [data-role=ok]');
  await p.waitForFunction(() => document.querySelector('#canvas').getContext('2d').getImageData(10, 10, 1, 1).data[0] === 255);
});

test('構文エラーを直し、全消去を取り消してから通常実行できる', async t => {
  const p = await open(t, '', 390);
  await edit(p, 'print(');
  await p.click('#run-btn');
  await p.waitForSelector('#output:has-text("1 行目")', { timeout: 6000 });
  await edit(p, 'print("Hello")');
  await p.click('#clear-btn');
  await p.keyboard.press('Escape');
  await p.click('#run-btn');
  await p.waitForSelector('#output:has-text("Hello")');
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), 390);
});

test('つまずき解説は途中の編集欄に飛ばずページ先頭から開く', async t => {
  const p = await open(t, 'tips.html', 390);
  await p.waitForSelector('.CodeMirror');
  assert.equal(await p.evaluate(() => window.scrollY), 0);
});

test('実行後に追記すると前のコード用の修正ボタンは残らない', async t => {
  const p = await open(t);
  await edit(p, 'if True\n    print(1)');
  await p.click('#run-btn');
  await p.waitForSelector('#fix-note button');
  await edit(p, 'if True\n    print(1)\nprint(2)');
  assert.equal(await p.locator('#fix-note button').count(), 0);
});

test('誤入力を直して再実行した値を追い、手で用意した入力は残す', async t => {
  const p = await open(t);
  await edit(p, 'x = int(input())\nprint(x * 2)');
  for (const value of ['abc', '7', '8']) {
    if (value === '8') await p.fill('#step-input-values', '0');
    await p.click('#run-btn');
    await p.fill('#runtime-input', value);
    await p.press('#runtime-input', 'Enter');
    await p.waitForSelector('#run-btn:enabled');
    assert.equal(await p.inputValue('#step-input-values'), value === '8' ? '0' : value);
  }
  await p.click('#step-btn');
  await p.waitForSelector('#step-next');
  await p.keyboard.press('End');
  assert.match(await p.textContent('#output'), /\n0\s*$/);
  await edit(p, 'print(123)');
  assert.equal(await p.isVisible('#step-panel'), false);
});
