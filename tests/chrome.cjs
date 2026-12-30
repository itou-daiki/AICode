// 通常画面の行き来と、実行を中断しない明暗切替。tests/design.cjs と同じローカルサーバーを使う。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { chromium, webkit } = require('playwright');
const pages = ['index', 'lessons', 'drawing', 'python-guide', 'tips', 'drawing-samples'];
const base = process.env.BASE_URL || 'http://127.0.0.1:19020/';
const toggle = '[data-dit-theme-toggle]';

test('初期描画の前に共通の明暗設定を読み、ロゴと制作リンクの行き先を分ける', () => {
  for (const name of [...pages, 'problems']) {
    const html = readFileSync(name + '.html', 'utf8');
    assert.match(html, /<head>\s*<meta charset="UTF-8">\s*<script src="module\/dit-theme.js"><\/script>/, name);
    assert.equal(html.match(/data-dit-theme-toggle/g)?.length, 1, name);
    assert.equal(html.match(/data-dit-logo href="https:\/\/dit-lab.jp\/"/g)?.length, 1, name);
    assert.equal(html.match(/href="https:\/\/dit-lab.jp\/profile\/"[^>]*>Created by Dit-Lab,\(Daiki ITO\)<\/a>/g)?.length, 2, name);
  }
});

async function open(t, options = {}) {
  const browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 844 }, colorScheme: 'light', ...options });
  page.setDefaultTimeout(45000);
  await page.route('https://generativelanguage.googleapis.com/**', route => route.abort());
  return page;
}

async function visit(p, name) {
  await p.goto(new URL(name, base).href);
  await p.locator('#loader').waitFor({ state: 'hidden' });
  await p.evaluate(() => document.fonts.ready);
}

async function theme(p, expected) {
  await p.waitForSelector('html[data-theme="' + expected + '"]');
  assert.equal(await p.getAttribute(toggle, 'aria-pressed'), String(expected === 'dark'));
  assert.equal(await p.getAttribute(toggle, 'aria-label'), 'ダークモード');
}

test('教材を移っても左のロゴ、制作リンク2か所、右端の明暗切替を隠さない', async t => {
  const p = await open(t, { colorScheme: 'dark' });
  for (const name of pages) {
    await visit(p, name + '.html');
    await theme(p, 'dark');
    assert.equal(await p.locator('header [data-dit-logo] img[alt="Dit-Lab."]').count(), 1);
    assert.equal(await p.locator('footer [data-dit-credit="footer"]').count(), 1);
    for (const width of [1280, 390, 320]) {
      await p.setViewportSize({ width, height: 844 });
      await p.evaluate(() => window.scrollTo(0, 0));
      await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const errors = await p.evaluate(() => {
        const issues = [];
        const box = s => document.querySelector(s).getBoundingClientRect();
        const logo = box('[data-dit-logo]');
        const app = box('.brand-name');
        const credit = box('header [data-dit-credit]');
        const button = box('[data-dit-theme-toggle]');
        if (button.width !== 44 || button.height !== 44 || button.right < innerWidth - 34 ||
            Math.abs(logo.y - button.y) > 1 || logo.left > 34) issues.push('ロゴと切替');
        if (app.left < logo.right || app.bottom > credit.top + 1 || credit.right > button.left) issues.push('名前と制作リンク');
        if (document.documentElement.scrollWidth > innerWidth) issues.push('横はみ出し');
        for (const el of document.querySelectorAll('header :is(a,button)')) {
          const r = el.getBoundingClientRect();
          if (!r.width) continue;
          if (r.left < -1 || r.right > innerWidth + 1 ||
              !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) issues.push(el.id || el.textContent);
        }
        return issues;
      });
      assert.deepEqual(errors, [], name + ' ' + width + ' ' + errors.join(','));
    }
    await p.locator('footer [data-dit-credit]').scrollIntoViewIfNeeded();
    const footer = await p.locator('footer [data-dit-credit]').boundingBox();
    assert.ok(footer.y >= 0 && footer.y + footer.height <= 845, name);
    const topic = {tips: 'indent', 'python-guide': 'control'}[name];
    if (topic) {
      const link = p.locator('#toc-links a[href="#' + topic + '"]');
      await link.click();
      await p.waitForSelector('#toc-links a[href="#' + topic + '"][aria-current="location"]');
      assert.equal(await p.locator('#toc-links [aria-current="location"]').count(), 1);
    }
  }
});

test('手動の選択を再読込で復元し、実行行と入力を保持する。投影と印刷からは外す', async t => {
  const p = await open(t);
  await visit(p, '');
  await theme(p, 'light');
  await p.focus('header [data-dit-credit]');
  // macOS の WebKit ではリンクやボタンも巡回する Option + Tab を使う。
  const allControls = process.platform === 'darwin' && process.env.ENGINE === 'webkit';
  await p.keyboard.press(allControls ? 'Alt+Tab' : 'Tab');
  assert.ok(await p.locator(toggle).evaluate(el => el === document.activeElement));
  await p.keyboard.press('Space');
  await theme(p, 'dark');
  assert.equal(await p.evaluate(() => localStorage.getItem('dit-lab-theme')), 'dark');
  await p.reload();
  await p.locator('#loader').waitFor({ state: 'hidden' });
  await theme(p, 'dark');
  const editor = p.locator('#panel-code .CodeMirror');
  await editor.evaluate(el => el.CodeMirror.setValue('x = 4\nx += 9\nprint(x)'));
  await p.click('#step-btn');
  await p.click('#step-next');
  await p.click('#step-next');
  await p.waitForSelector('#flowchart .trace-pointer');
  const state = () => p.evaluate(() => ['#step-label', '.var-card.is-changed .var-now', '#flowchart .trace-pointer']
    .map(s => document.querySelector(s).textContent));
  const before = await state();
  assert.deepEqual(before.slice(1), ['13','3']);
  const pointer = p.locator('#flowchart .trace-pointer text');
  const darkInk = await pointer.evaluate(el => getComputedStyle(el).fill);
  assert.equal(darkInk, await p.locator('#run-btn').evaluate(el => getComputedStyle(el).color));
  const darkNode = await p.locator('#flowchart g.node rect').first().evaluate(el => getComputedStyle(el).fill);
  await p.click(toggle);
  await theme(p, 'light');
  assert.deepEqual(await state(), before);
  assert.notEqual(await pointer.evaluate(el => getComputedStyle(el).fill), darkInk);
  assert.notEqual(await p.locator('#flowchart g.node rect').first().evaluate(el => getComputedStyle(el).fill), darkNode);
  await p.click('#panel-flow .panel-max');
  const chrome = '[data-dit-logo]:visible, [data-dit-credit]:visible, [data-dit-theme-toggle]:visible';
  assert.equal(await p.locator(chrome).count(), 0);
  await p.keyboard.press('Escape');
  await p.click('#step-exit');
  await editor.evaluate(el => el.CodeMirror.setValue('print(input())'));
  await p.click('#run-btn');
  await p.fill('#runtime-input', 'かもめ');
  await p.click(toggle);
  assert.equal(await p.inputValue('#runtime-input'), 'かもめ');
  await p.press('#runtime-input', 'Enter');
  await p.waitForSelector('#output:has-text("かもめ")');
  await p.emulateMedia({ media: 'print' });
  assert.equal(await p.locator(chrome).count(), 0);
});

test('保存が禁止されてもOSの変更とボタンによる明暗切替が働く', async t => {
  const p = await open(t, { viewport: {width: 320, height: 844} });
  await p.addInitScript(() => Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('disabled', 'SecurityError'); }
  }));
  await visit(p, 'drawing-samples.html');
  await theme(p, 'light');
  await p.emulateMedia({ colorScheme: 'dark' });
  await theme(p, 'dark');
  await p.click(toggle);
  await theme(p, 'light');
  await p.reload();
  await theme(p, 'dark');
});

test('狭い画面の入力エラーで行番号だけでなく例外の種類まで読める', async t => {
  const p = await open(t, { viewport: {width: 320, height: 844}, colorScheme: 'dark', isMobile: true, hasTouch: true });
  await visit(p, '');
  await p.locator('#panel-code .CodeMirror').evaluate(el => el.CodeMirror.setValue('n = int(input("数 "))\nprint(18 // n)'));
  await p.tap('#run-btn');
  await p.fill('#runtime-input', '0');
  await p.press('#runtime-input', 'Enter');
  await p.waitForSelector('.run-error:has-text("ZeroDivisionError")');
  assert.match(await p.textContent('#locate-error'), /2 行目/);
  const visible = await p.locator('.run-error').evaluate(el => {
    const node = el.firstChild;
    const type = 'ZeroDivisionError';
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, node.textContent.indexOf(type) + type.length);
    const box = range.getBoundingClientRect();
    const output = el.parentElement.getBoundingClientRect();
    return box.top >= output.top && box.bottom <= output.bottom && box.bottom <= innerHeight;
  });
  assert.ok(visible);
});
