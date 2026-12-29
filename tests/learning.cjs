// 授業での入力・予想・修正を、架空のコードと端末内で完結する応答で確認する。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const base = process.env.BASE_URL || 'http://127.0.0.1:19020/';
let browser;
before(async () => { browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch(); });
after(async () => { await browser?.close(); });

async function open(t, path = '', width = 1280, ai = false) {
  const page = await browser.newPage({
    viewport: { width, height: width === 390 ? 844 : 720 },
    hasTouch: width === 390, isMobile: width === 390,
  });
  page.setDefaultTimeout(60000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.route('https://generativelanguage.googleapis.com/**', route => route.abort());
  if (ai) await page.addInitScript(() => localStorage.setItem('gemini_api_key', 'local-test'));
  await page.goto(new URL(path, base).href);
  await page.waitForSelector('#loader', { state: 'hidden' });
  return page;
}

const editor = p => p.locator('#stage-python .CodeMirror, #panel-code .CodeMirror').first();
const edit = (p, code) => editor(p).evaluate((el, c) => el.CodeMirror.setValue(c), code);
const read = p => editor(p).evaluate(el => el.CodeMirror.getValue());

test('AI 修正は編集や問題移動を越えて適用されず、確認と取り消しができる', async t => {
  const p = await open(t, 'lessons.html', 1280, true);
  const api = 'https://generativelanguage.googleapis.com/**';
  const fixed = 'print(90)\n';
  const reply = route => route.fulfill({ json: {
    candidates: [{ content: { parts: [{ text: '```python\n' + fixed + '```' }] } }],
  } });
  await p.click('#free-coding');
  assert.equal(await p.isVisible('#check-btn'), false);
  await edit(p, 'print(9)');
  async function delayWhile(change) {
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    await p.route(api, async route => {
      await waiting;
      await reply(route);
    }, { times: 1 });
    const sent = p.waitForRequest(api);
    await p.click('#ai-fix-code');
    await sent;
    await change();
    release();
    await p.waitForFunction(() => !document.getElementById('ai-fix-code').disabled);
    assert.equal(await p.isVisible('dialog[open]'), false);
  }
  const edited = 'print(9)\nprint(10)';
  await delayWhile(() => edit(p, edited));
  assert.equal(await read(p), edited);
  await delayWhile(async () => {
    await p.click('#free-coding');
    await edit(p, edited);
  });
  assert.equal(await read(p), edited);
  await p.route(api, reply);
  await p.click('#ai-fix-code');
  await p.waitForSelector('dialog[open] pre');
  assert.equal(await p.textContent('dialog pre'), fixed);
  assert.equal(await read(p), edited);
  await p.keyboard.press('Escape');
  await p.waitForSelector('#ai-fix-code:enabled');
  assert.equal(await read(p), edited);
  await p.click('#ai-fix-code');
  await p.click('dialog[open] [data-role=ok]');
  assert.equal(await read(p), fixed);
  await p.click('#code-undo');
  assert.equal(await read(p), edited);
});

test('スケッチでも待っている間の追記を守り、確認した修正だけを適用する', async t => {
  const p = await open(t, 'drawing.html', 1280, true);
  if (!await p.isVisible('#ai-box summary')) await p.click('#toggle-sidebar');
  await p.click('#ai-box summary');
  await edit(p, 'circle(20, 20, 10)');
  const edited = 'circle(20, 20, 10)\ncircle(40, 40, 10)';
  const fixed = 'circle(30, 30, 20)\n';
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const sent = p.waitForRequest('https://generativelanguage.googleapis.com/**');
  await p.route('https://generativelanguage.googleapis.com/**', async route => {
    await waiting;
    await route.fulfill({ json: {
      candidates: [{ content: { parts: [{ text: '```python\n' + fixed + '```' }] } }],
    } });
  });
  await p.click('#ai-fix-code');
  await sent;
  await edit(p, edited);
  release();
  await p.waitForFunction(() => !document.getElementById('ai-fix-code').disabled);
  assert.equal(await read(p), edited);
  await p.click('#ai-fix-code');
  await p.waitForSelector('dialog[open] pre');
  assert.equal(await p.textContent('dialog pre'), fixed);
  assert.equal(await read(p), edited);
  await p.click('dialog[open] [data-role=ok]');
  assert.equal(await read(p), fixed);
  await p.click('#code-undo');
  assert.equal(await read(p), edited);
});

async function send(p, value) {
  await p.fill('#runtime-input', value);
  await p.press('#runtime-input', 'Enter');
}
async function traceEnd(p) {
  await p.click('#step-btn');
  await p.waitForSelector('#step-next');
  await p.keyboard.press('End');
}

test('入力待ちからステップに移ると今回の入力だけを使う。入力不足と空の回答を区別する', async t => {
  const p = await open(t);
  await edit(p, 'a = input("A?")\nb = input("B?")\nprint(a + b)');
  await p.click('#run-btn');
  await send(p, 'old');
  await send(p, 'value');
  await p.waitForSelector('#step-inputs.is-visible');
  await p.click('#run-btn');
  await send(p, 'X');
  await p.fill('#runtime-input', 'pending');
  await traceEnd(p);
  assert.equal(await p.inputValue('#step-input-values'), 'X');
  assert.match(await p.textContent('#step-caption'), /2 行目.*2 つ目の入力/);
  assert.equal(await p.textContent('#output'), 'A?X\nB?');
  assert.deepEqual(await p.locator('.var-name').allTextContents(), ['a']);
  await p.click('#step-first');
  assert.doesNotMatch(await p.textContent('#step-caption'), /足りません/);
  await p.click('#step-exit');
  await p.fill('#step-input-values', 'X\nY');
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), 'A?X\nB?Y\nXY\n');
  await p.click('#step-exit');
  await p.fill('#step-input-values', '');
  await p.click('#run-btn');
  await send(p, 'X');
  await send(p, '');
  await p.waitForSelector('#step-inputs.is-visible');
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), 'A?X\nB?\nX\n');
  assert.match(await p.textContent('#step-caption'), /終わりました/);
  await p.click('#step-exit');
  await p.click('#run-btn');
  await p.fill('#runtime-input', '未送信');
  await p.click('#runtime-stop');
  await p.waitForSelector('#runtime-input', { state: 'hidden' });
  assert.equal(await p.inputValue('#runtime-input'), '');
  await edit(p, 'print(42)');
  await p.click('#run-btn');
  await p.waitForSelector('#output:has-text("42")');
});

test('レッスンでも実行で送った入力をステップで追い、編集後に使い回さない', async t => {
  const p = await open(t, 'lessons.html');
  await p.click('#free-coding');
  await edit(p, 'x = int(input())\nprint(x * 2)');
  await p.click('#run-btn');
  await send(p, '7');
  await p.waitForSelector('#output:has-text("14")');
  await traceEnd(p);
  assert.match(await p.textContent('#output'), /\n14\n$/);
  await edit(p, 'a = input()\nprint("hello", a)');
  await traceEnd(p);
  assert.match(await p.textContent('#step-caption'), /1 つ目の入力/);
  assert.doesNotMatch(await p.textContent('#output'), /hello|7/);
});

test('追う問題は予想が先。空白では解除せず、間違えても解答は自分で開ける', async t => {
  const p = await open(t, 'lessons.html#intro#var-trace', 1280, true);
  await p.waitForSelector('#trace-answer');
  assert.equal(await p.isVisible('#ai-fix-code'), false);
  assert.equal(await p.isVisible('#ai-box'), false);
  assert.match(await p.textContent('#output'), /予想/);
  await p.fill('#trace-answer', '　 ');
  await p.click('#check-btn');
  assert.equal(await p.isDisabled('#step-btn'), true);
  await p.fill('#trace-answer', '3');
  await p.press('#trace-answer', 'Enter');
  await p.waitForSelector('#step-btn:enabled');
  assert.equal(await p.isVisible('#ai-fix-code'), true);
  await p.click('#check-btn');
  assert.equal(await p.isVisible('#hint-text'), true);
  assert.doesNotMatch(await p.innerText('#check-result'), /正解.*8/);
  assert.equal(await p.isVisible('#explain-text'), false);
  await traceEnd(p);
  assert.equal((await p.textContent('#output')).trim(), '8');
  await p.click('#check-result summary');
  assert.match(await p.innerText('#check-result'), /8/);
  await p.fill('#trace-answer', '8');
  await p.click('#check-btn');
  assert.match(await p.textContent('#check-result'), /正解/);
});

test('スマホで予想して進むと、レッスンの実行行と変数と出力が同時に読める', async t => {
  const p = await open(t, 'lessons.html#intro#var-trace', 390);
  await p.fill('#trace-answer', '3');
  for (const id of ['check-btn', 'step-btn', 'step-next', 'step-next']) await p.tap('#' + id);
  assert.equal(await p.textContent('.var-card.is-changed .var-now'), '8');
  for (const selector of ['#stage-python .step-line', '#step-exit', '.var-card.is-changed .var-now', '#output']) {
    assert.ok(await p.locator(selector).evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight + 1 && r.left >= 0 && r.right <= innerWidth + 1;
    }), selector);
  }
  await p.tap('#step-exit');
  assert.equal(await p.isVisible('#step-next'), false);
});

test('入門の最初のヒントは着眼点だけを示す', async t => {
  const p = await open(t, 'lessons.html#intro#input-write');
  await p.click('#hint-box summary');
  assert.doesNotMatch(await p.innerText('#hint-text'), /print\(a \+ b\)|a = int/);
  await p.click('#hint-text button');
  assert.match(await p.innerText('#hint-text'), /int/);
});

for (const width of [1280, 390]) {
  test(`長い反復を行き来しても実行行、変わった値、出力が同時に見える（${width}）`, async t => {
    const p = await open(t, '', width);
    const lines = Array.from({ length: 24 }, (_, n) => 'v' + n + ' = ' + n);
    lines.push('total = 0', 'for i in range(4):', '    if i % 2 == 0:', '        total += i', '    print(total)');
    await edit(p, lines.join('\n'));
    await p.click('#step-btn');
    await p.waitForSelector('#step-next');
    const jump = index => p.locator('#step-slider').evaluate((s, i) => {
      s.value = i;
      s.dispatchEvent(new Event('input'));
    }, index);
    await jump(35);
    assert.equal(await p.textContent('.var-card.is-changed .var-name'), 'total');
    assert.equal(await p.textContent('.var-card.is-changed .var-now'), '2');
    for (const selector of ['.step-line', '.var-card.is-changed .var-now', '#step-next', '#output']) {
      await p.waitForFunction(sel => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
          if (getComputedStyle(node).overflowY === 'visible') continue;
          const box = node.getBoundingClientRect();
          if (rect.top < box.top - 1 || rect.bottom > box.bottom + 1) return false;
        }
        return rect.top >= 0 && rect.bottom <= innerHeight + 1;
      }, selector, { timeout: 3500 }).catch(error => {
        throw new Error(selector + ' が表示範囲に収まりません', { cause: error });
      });
    }
    await p.keyboard.press('ArrowLeft');
    assert.match(await p.textContent('#step-caption'), /成り立つ/);
    await p.keyboard.press('ArrowLeft');
    assert.match(await p.textContent('#step-caption'), /3 回目/);
    await jump(31);
    assert.match(await p.textContent('#step-caption'), /成り立たない/);
    await p.keyboard.press('End');
    assert.equal(await p.textContent('#output'), '0\n0\n2\n2\n');
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  });
}

test('図の再描画・表記・ブロックでも現在の行を見失わない', async t => {
  const p = await open(t);
  await edit(p, 'total = 1\nif total > 0:\n    print(total)');
  await p.click('#step-btn');
  await p.click('#step-next');
  await p.click('[data-stage="panel-flow"][role=tab]');
  await p.click('#flow-refresh');
  await p.waitForSelector('#flowchart g.node.step-active:has-text("total")', { timeout: 6000 });
  await p.click('#flow-ktph');
  await p.waitForSelector('#flowchart pre .step-active:has-text("もし")', { timeout: 3500 });
  await p.click('#step-next');
  assert.match(await p.textContent('#flowchart pre .step-active'), /表示する/);
  await p.click('[data-stage="panel-blocks"][role=tab]');
  await p.waitForSelector('.step-block');
  const codeTab = '[data-stage="panel-code"][role=tab]';
  const gutter = p.locator('#panel-code .step-line-gutter .CodeMirror-linenumber');
  await p.click(codeTab);
  assert.deepEqual(await gutter.allTextContents(), ['3']);
  for (const [button, number] of [['prev', '2'], ['next', '3']]) {
    await p.click('[data-stage="panel-flow"][role=tab]');
    await p.click('#step-' + button);
    await p.click(codeTab);
    assert.deepEqual(await gutter.allTextContents(), [number]);
  }
});

test('通常実行とステップ実行を交互に使っても配列の値と型を読める', async t => {
  const p = await open(t, 'lessons.html#kyotsu#bubble-1pass');
  await p.fill('#trace-answer', '[5, 2, 9, 1, 7]');
  await p.click('#check-btn');
  await traceEnd(p);
  assert.deepEqual(await p.locator('.var-item-value').allTextContents(), ['2', '5', '1', '7', '9']);
  await p.click('#run-btn');
  await p.waitForSelector('#output:has-text("Data =")');
  assert.match(await p.textContent('#output'), /Data = \[2, 5, 1, 7, 9\]/);
  await traceEnd(p);
  assert.deepEqual(await p.locator('.var-item-value').allTextContents(), ['2', '5', '1', '7', '9']);
});

// 実際の書き直しと同じように、変更する行だけを選び、キーボードから置き換える。
async function replaceLine(p, number, text) {
  await editor(p).evaluate((el, line) => {
    const cm = el.CodeMirror;
    cm.focus();
    cm.setSelection({ line, ch: 0 }, { line, ch: cm.getLine(line).length });
  }, number - 1);
  await p.keyboard.insertText(text);
  assert.equal((await read(p)).split('\n')[number - 1], text);
}

test('一行修正したら前の予想・解説・実行結果を外し、編集後の予想を教材の成績に混ぜない', async t => {
  const p = await open(t, 'lessons.html#intro#for-trace');
  const guess = async value => {
    await p.fill('#trace-answer', value);
    await p.press('#trace-answer', 'Enter');
  };
  const progress = () => p.evaluate(() => {
    const { solved, tried, first } = JSON.parse(localStorage.getItem('easycode_lessons_progress'));
    return { solved, tried, first };
  });
  await guess('15');
  await traceEnd(p);
  const original = await progress();
  assert.equal(await p.isVisible('#explain-text'), true);
  await replaceLine(p, 3, '    goukei = i');
  assert.equal(await p.inputValue('#trace-answer'), '');
  assert.equal(await p.isVisible('#explain-text'), false);
  assert.equal(await p.textContent('#check-result'), '');
  assert.doesNotMatch(await p.textContent('#output'), /15/);
  assert.equal(await p.isDisabled('#step-btn'), true);
  assert.equal(await p.textContent('#step-vars'), '');
  await guess('5');
  await p.click('#step-btn');
  assert.match(await p.textContent('#step-label'), /^1 \//);
  assert.doesNotMatch(await p.textContent('#check-result'), /一致|正解|もう一度/);
  await p.keyboard.press('End');
  assert.equal(await p.textContent('#output'), '5\n');
  assert.match(await p.textContent('#check-result'), /予想どおり/);
  await replaceLine(p, 3, '    goukei += i');
  await guess('5');
  await p.click('#run-btn');
  await p.waitForSelector('#output:has-text("15")');
  assert.match(await p.textContent('#check-result'), /予想と違/);
  assert.deepEqual(await progress(), original);
  await replaceLine(p, 3, '    goukei = goukei + i');
  assert.equal(await p.inputValue('#trace-answer'), '');
  await guess('15');
  assert.match(await p.textContent('#check-result'), /正解/);
  assert.equal(await p.isVisible('#explain-text'), true);
});

test('一行修正した追う問題の下書きを開き直しても、入力の表示を出力に数えない', async t => {
  const p = await open(t, 'lessons.html#intro#input-trace', 390);
  await replaceLine(p, 2, 'print(kazu * 4)');
  // 問題文は Python の準備より先に開く。予想を決めて実行できる状態から開き直す。
  await p.fill('#trace-answer', '14');
  await p.tap('#check-btn');
  await p.waitForSelector('#step-btn:enabled');
  await p.reload();
  await p.waitForSelector('#loader', { state: 'hidden' });
  assert.match(await read(p), /kazu \* 4/);
  assert.equal(await p.inputValue('#trace-answer'), '');
  await p.fill('#trace-answer', '28');
  await p.tap('#check-btn');
  await traceEnd(p);
  assert.match(await p.textContent('#output'), /7\n28\n$/);
  assert.match(await p.textContent('#check-result'), /予想どおり/);
  await p.tap('#run-btn');
  await p.waitForSelector('#output:has-text("28")');
  assert.match(await p.textContent('#check-result'), /予想どおり/);
});

test('一行修正の前後で自由制作の入力と履歴を分け、値が変わった行に戻れる', async t => {
  const p = await open(t);
  const score = p.locator('.var-card').filter({ hasText: 'score' });
  const points = async n => {
    await p.click('#run-btn');
    await send(p, n);
    await p.waitForSelector('#step-inputs.is-visible');
    await traceEnd(p);
  };
  await edit(p, 'score = int(input("最初の点は？"))\nfor point in [2, 5, 4]:\n    score = point\nprint(score)');
  await points('7');
  assert.match(await score.textContent(), /7 → 2 → 5 → 4/);
  await replaceLine(p, 3, '    score = score + point');
  assert.equal(await p.isVisible('#step-panel'), false);
  assert.equal(await p.inputValue('#step-input-values'), '');
  assert.doesNotMatch(await p.textContent('#output'), /7|4/);
  assert.equal(await p.isVisible('dialog[open]'), false);
  await points('-1');
  assert.match(await score.textContent(), /-1 → 1 → 6 → 10/);
  assert.equal(await p.textContent('#output'), '最初の点は？-1\n10\n');
  const jump = score.getByRole('button', { name: /3 行目/ });
  await jump.focus();
  await p.keyboard.press('Enter');
  assert.match(await p.textContent('#step-caption'), /3 行目.*score が 6 → 10/);
  assert.equal(await p.textContent('.step-done-gutter .CodeMirror-linenumber'), '3');
  assert.doesNotMatch(await p.textContent('#output'), /10/);
  await p.keyboard.press('End');
  assert.match(await p.textContent('#output'), /10\n$/);
});

test('入力待ち中の一行修正で前の送信値や中止メッセージが残らない', async t => {
  const p = await open(t, 'lessons.html');
  await p.click('#free-coding');
  await edit(p, 'a = input()\ntry:\n    b = input()\nfinally:\n    print("終了処理")\nprint(a)');
  await p.click('#run-btn');
  await send(p, '前回');
  await p.fill('#runtime-input', '未送信');
  await replaceLine(p, 6, 'print(a + b)');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal(await p.inputValue('#runtime-input'), '');
  assert.doesNotMatch(await p.textContent('#output'), /前回|未送信|止めました|終了処理/);
  await traceEnd(p);
  assert.match(await p.textContent('#step-caption'), /1 つ目の入力/);
  await p.click('#run-btn');
  await send(p, '青');
  await send(p, '空');
  await p.waitForSelector('#output:has-text("青空")');
  assert.equal(await p.isVisible('dialog[open]'), false);
});

test('手入力は同じコードで保ち、一行修正後の新しい入力には混ぜない', async t => {
  const p = await open(t);
  await edit(p, 's = int(input())\nfor n in [4, -3, 2]:\n    s = n\nprint(s)');
  await p.fill('#step-input-values', '99');
  await traceEnd(p);
  await replaceLine(p, 3, '    s += n');
  assert.equal(await p.inputValue('#step-input-values'), '');
  assert.equal(await p.isVisible('#reuse-inputs'), true);
  await p.click('#run-btn');
  await p.fill('#runtime-input', '10');
  // 送信直後、まだ Python が計算中なら、空の欄を「直前の実行から」と表示しない。
  const premature = await p.evaluate(() => {
    document.getElementById('runtime-input-submit').click();
    return document.getElementById('run-btn').disabled &&
      document.getElementById('step-inputs').classList.contains('is-visible');
  });
  assert.equal(premature, false);
  await p.waitForSelector('#step-inputs.is-visible');
  assert.equal(await p.inputValue('#step-input-values'), '10');
  assert.equal(await p.textContent('#output'), '10\n13\n');
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), '10\n13\n');
  assert.match(await p.textContent('#step-vars'), /10 → 14 → 11 → 13/);
  await p.click('#step-exit');
  await p.click('#reuse-inputs');
  assert.equal(await p.inputValue('#step-input-values'), '99');
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), '99\n102\n');
  await p.click('#step-exit');
  await p.click('#clear-btn');
  await p.click('dialog [data-role=ok]');
  await edit(p, 'print(input())');
  assert.equal(await p.isVisible('#reuse-inputs'), false);
});

test('一行修正で同じ入力の上書きと累積を見比べ、タッチで変わった行に戻る', async t => {
  const p = await open(t, '', 390);
  await edit(p, 's = 10\nfor n in [4, -3, 2]:\n    s = n\nprint(s)');
  const score = p.locator('.var-card').filter({ hasText: /^s/ });
  const last = async () => {
    await p.tap('#step-btn');
    await p.waitForSelector('#step-next');
    await p.keyboard.press('End');
  };
  await last();
  assert.equal(await p.textContent('#output'), '2\n');
  assert.match(await score.textContent(), /10 → 4 → -3 → 2/);
  await score.getByRole('button', { name: /3 行目/ }).tap();
  assert.match(await p.textContent('#step-caption'), /3 行目.*s が -3 → 2/);
  await replaceLine(p, 3, '    s = s + n');
  await last();
  assert.equal(await p.textContent('#output'), '13\n');
  assert.match(await score.textContent(), /10 → 14 → 11 → 13/);
  await score.getByRole('button', { name: /3 行目/ }).tap();
  assert.match(await p.textContent('#step-caption'), /3 行目.*s が 11 → 13/);
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
});

test('選択肢を含む問題の一行修正は最後の出力を使い、元に戻すと未選択になる', async t => {
  const p = await open(t, 'lessons.html#kyotsu#reset-position');
  await p.locator('input[name=trace-choice]').first().check();
  await p.click('#check-btn');
  await p.click('[data-stage="python"][role=tab]');
  await replaceLine(p, 5, '        goukei = Ten[i][j]');
  await p.fill('#trace-answer', '6');
  await p.click('#check-btn');
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), '2\n4\n6\n');
  assert.match(await p.textContent('#check-result'), /予想どおり/);
  await p.click('#code-restore');
  await p.click('dialog [data-role=ok]');
  await p.waitForSelector('input[name=trace-choice]');
  assert.equal(await p.locator('input[name=trace-choice]:checked').count(), 0);
  assert.equal(await p.isDisabled('#step-btn'), true);
});

test('一行修正後に図が描き終わってもスマホの入力欄と出力を画面外へ戻さない', async t => {
  const p = await open(t, '', 390);
  await edit(p, 's = int(input())\nfor n in [4, -3, 2]:\n    s = n\nprint(s)');
  await replaceLine(p, 3, '    s += n');
  await p.tap('#run-btn');
  await p.waitForSelector('#runtime-input');

  // 編集直後に実行し、入力や結果の表示より後に図が完成する順番を再現する。
  // 図のボタンへ自動スクロールしないよう、ページ内から描き直しを要求する。
  async function redrawWhileReading(selector) {
    const previous = await p.evaluate(() => {
      const id = document.querySelector('#flowchart svg')?.id;
      document.getElementById('flow-refresh').click();
      return id;
    });
    await p.waitForFunction(id => {
      const svg = document.querySelector('#flowchart svg');
      return svg && svg.id !== id;
    }, previous);
    const box = await p.locator(selector).boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 844, selector + ' の上端 ' + box.y);
  }
  await redrawWhileReading('#runtime-input');
  await send(p, '10');
  await p.waitForSelector('#step-inputs.is-visible');
  await redrawWhileReading('#output');
  assert.equal(await p.textContent('#output'), '10\n13\n');
});

const nestedRows = [
  'def tally(rows):', '    total = 0', '    for row in rows:',
  '        for j in range(len(row) + 1):', '            if row[j] > 0:',
  '                total += row[j]', '    return total',
  'values = [[4, -2], [5, 1]]', 'print(tally(values))',
].join('\n');

test('原因行を関数内の添字と照合し、図・表記・ブロックを経て一行直す', async t => {
  const p = await open(t);
  await edit(p, nestedRows);
  await p.click('#run-btn');
  await p.waitForSelector('#output:has-text("IndexError")');
  assert.match(await p.textContent('#output'), /5 行目/);
  await traceEnd(p);
  assert.match(await p.textContent('#step-caption'), /5 行目.*row\[j\]/);
  assert.match(await p.textContent('#step-vars'), /j整数2/);
  assert.match(await p.textContent('#step-caption'), /j = 2/);
  const position = await p.textContent('#step-label');
  await p.click('[data-stage=panel-flow][role=tab]');
  await p.waitForSelector('#flowchart g.node.step-active:has-text("row")', { timeout: 7000 });
  await p.click('#flow-ktph');
  await p.waitForSelector('#flowchart pre .step-active:has-text("row")', { timeout: 4000 });
  await p.click('[data-stage=panel-blocks][role=tab]');
  await p.waitForSelector('.step-block', { timeout: 4000 });
  await p.click('[data-stage=panel-code][role=tab]');
  assert.equal(await p.textContent('#step-label'), position);
  assert.equal(await read(p), nestedRows);
  await p.click('#step-prev');
  assert.match(await p.textContent('#step-caption'), /次5 行目/);
  await replaceLine(p, 4, '        for j in range(len(row)):');
  await p.click('#run-btn');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal(await p.textContent('#output'), '10\n');
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), '10\n');
});

test('原因行は finally の行ではなく除算した行。自由に書くの修正は再読込でも続けられる', async t => {
  const p = await open(t, 'lessons.html#intro#for-trace', 390);
  await p.tap('#free-coding');
  const src = 'def share(n):\n    try:\n        return 12 // n\n    finally:\n        print("済")\nprint(share(0))';
  await edit(p, src);
  await traceEnd(p);
  assert.match(await p.textContent('#step-caption'), /3 行目.*12 \/\/ n/);
  assert.match(await p.textContent('#step-vars'), /n整数0/);
  assert.match(await p.textContent('#output'), /済.*ZeroDivisionError/s);
  await replaceLine(p, 6, 'print(share(4))');
  await p.tap('#run-btn');
  await p.waitForSelector('#output:has-text("済")');
  await p.reload();
  await p.waitForSelector('#loader', { state: 'hidden' });
  assert.equal(await p.textContent('#problem-title'), '自由に書く');
  assert.equal(await read(p), src.replace('share(0)', 'share(4)'));
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), '済\n3\n');
});

test('原因行と手掛かりは構文ミスでもスマホのステップ実行から読める', async t => {
  const p = await open(t, '', 390);
  await edit(p, 'points = [3, 6]\nfor v in points\n    print(v)');
  await p.tap('#step-btn');
  await p.waitForSelector('#run-btn:enabled');
  assert.match(await p.textContent('#output'), /2 行目[\s\S]*for v in points/);
  const box = await p.locator('#output').boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= 845);
  assert.equal(await p.isVisible('#step-panel'), false);
  await replaceLine(p, 2, 'for v in points:');
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), '3\n6\n');
});

test('入力のある関数を別の関数から呼び、中止、例外、再実行、ステップを行き来する', async t => {
  const p = await open(t, '', 390);
  const src = 'def read_n():\n    return int(input("人数？"))\ndef cost():\n    return read_n() * 7\nprint(cost())';
  await edit(p, src);
  await p.tap('#run-btn');
  await p.waitForSelector('#runtime-input:visible, #output:has-text("SyntaxError")');
  assert.equal(await p.isVisible('#runtime-input'), true);
  await p.tap('#runtime-stop');
  await p.waitForSelector('#run-btn:enabled');
  await p.tap('#run-btn');
  await send(p, 'x');
  await p.waitForSelector('#run-btn:enabled');
  assert.match(await p.textContent('#output'), /2 行目[\s\S]*ValueError/);
  await p.tap('#run-btn');
  await send(p, '6');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal(await p.textContent('#output'), '人数？6\n42\n');
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), '人数？6\n42\n');
  assert.equal(await read(p), src);
});

test('入力のあるループが0回なら入力不要。通ったときだけ不足の行で止まる', async t => {
  const p = await open(t);
  await edit(p, 'for item in []:\n    print(input("品名？"))\nprint("完了")');
  await p.click('#step-btn');
  assert.equal(await p.isVisible('#step-next'), true);
  await p.keyboard.press('End');
  assert.equal(await p.textContent('#output'), '完了\n');
  await replaceLine(p, 1, 'for item in [1]:');
  await traceEnd(p);
  assert.match(await p.textContent('#step-caption'), /2 行目.*1 つ目/);
  assert.doesNotMatch(await p.textContent('#output'), /完了/);
});

test('同期前のブロック操作で新しいPythonの追記を消さず、再同期したら両方の編集を試せる', async t => {
  const p = await open(t);
  const prefix = 'points = [6, 9]\nprint(points[0])';
  const src = prefix + '\nprint([v**2 for v in points]) # 追加';
  await edit(p, prefix);
  await p.waitForFunction(() => Blockly.getMainWorkspace().getAllBlocks(false).some(b => b.getFieldValue('NUM') === 6));
  const changeBlock = () => p.evaluate(() => {
    const block = Blockly.getMainWorkspace().getAllBlocks(false).find(b => b.getFieldValue('NUM') === 6);
    block.setFieldValue(8, 'NUM');
  });
  await edit(p, src);
  await changeBlock();
  await p.waitForTimeout(1600);
  assert.equal(await read(p), src);
  await changeBlock();
  await p.waitForFunction(() => document.querySelector('#panel-code .CodeMirror').CodeMirror.getValue().includes('[8, 9]'));
  await p.click('#run-btn');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal(await p.textContent('#output'), '8\n[64, 81]\n');
  const revised = await read(p);
  const [file] = await Promise.all([p.waitForEvent('download'), p.click('#code-download')]);
  assert.equal(await require('node:fs/promises').readFile(await file.path(), 'utf8'), revised);
  await p.reload();
  await p.waitForSelector('#loader', { state: 'hidden' });
  assert.equal(await read(p), revised);
});

test('同期前にキーボードで空にして再読込しても前のブロックから復活しない', async t => {
  const p = await open(t);
  await edit(p, 'print(583)');
  await p.waitForFunction(() => Blockly.getMainWorkspace().getAllBlocks(false).some(b => b.getFieldValue('NUM') === 583));
  await editor(p).evaluate(e => { e.CodeMirror.focus(); e.CodeMirror.execCommand('selectAll'); });
  await p.keyboard.press('Backspace');
  assert.equal(await read(p), '');
  await p.reload();
  await p.waitForSelector('#loader', { state: 'hidden' });
  assert.equal(await read(p), '');
});

test('入門の入力課で自分で送った値を追い、次の予想問題では指定値に戻る', async t => {
  const p = await open(t, 'lessons.html#intro#input-basic', 390);
  await p.tap('#run-btn');
  await p.waitForSelector('#runtime-input:visible, #output:has-text("たろう")');
  assert.equal(await p.isVisible('#runtime-input'), true);
  await p.waitForFunction(() => {
    const r = document.querySelector('#runtime-input').getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight + 1;
  }, null, { timeout: 3000 });
  await send(p, 'ミント');
  await p.waitForSelector('#run-btn:enabled');
  assert.match(await p.textContent('#output'), /こんにちは ミント さん/);
  await traceEnd(p);
  assert.match(await p.textContent('#output'), /名前は？ミント\nこんにちは ミント さん/);
  await p.tap('#step-exit');
  await p.evaluate(() => { location.hash = 'intro#input-trace'; });
  await p.fill('#trace-answer', '21');
  await p.tap('#check-btn');
  await traceEnd(p);
  assert.equal(await p.textContent('#output'), '7\n21\n');
});

test('原因行の図の文字とブロックの先頭が狭い表示枠の中にある', async t => {
  const p = await open(t, '', 390);
  await edit(p, nestedRows);
  await traceEnd(p);
  const inPanel = async (frame, label) => {
    await p.waitForFunction(([frame, label]) => {
      const panel = document.querySelector(frame).getBoundingClientRect();
      const text = document.querySelector(label)?.getBoundingClientRect();
      return text && text.height >= 12 && text.top >= panel.top && text.bottom <= panel.bottom
        && text.left >= panel.left && text.right <= panel.right;
    }, [frame, label], { timeout: 5000 });
  };
  await p.tap('[role=tab][data-stage=panel-flow]');
  await p.waitForSelector('#flowchart .step-active');
  await inPanel('#flow-body', '#flowchart .step-active .label');
  await p.tap('[role=tab][data-stage=panel-blocks]');
  await inPanel('#blockly-area', '.step-block .blocklyText');
  const start = await p.locator('.step-block .blocklyText').first().boundingBox();
  const menu = await p.locator('.blocklyToolboxDiv').first().boundingBox();
  assert.ok(start.x >= menu.x + menu.width);
  await p.tap('[role=tab][data-stage=panel-code]');
  await inPanel('#panel-code', '.step-fault-gutter .CodeMirror-linenumber');
  assert.match(await p.textContent('#step-caption'), /row = \[4, -2\].*j = 2/);
  assert.match(await p.textContent('#output'), /IndexError.*番号/);
});

test('変換できない複合文を残して別のブロックを編集し、再読込後も状態を示す', async t => {
  const p = await open(t);
  const raw = 'try:\n    print(points[1])\nexcept IndexError:\n    print("範囲")\nfinally:\n    print("完了")';
  await edit(p, 'points = [6, 9]\n' + raw + '\nprint(points[0])');
  await p.waitForFunction(() => Blockly.getMainWorkspace().getAllBlocks(false).some(b => b.type === 'py_raw'), null, { timeout: 5000 });
  await p.evaluate(() => {
    Blockly.getMainWorkspace().getAllBlocks(false).find(b => b.getFieldValue('NUM') === 6).setFieldValue(8, 'NUM');
  });
  await p.waitForFunction(() => document.querySelector('#panel-code .CodeMirror').CodeMirror.getValue().includes('[8, 9]'));
  assert.ok((await read(p)).includes(raw));
  await p.reload();
  await p.waitForSelector('#loader', { state: 'hidden' });
  assert.ok((await read(p)).includes(raw));
  await p.click('#run-btn');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal(await p.textContent('#output'), '9\n完了\n8\n');
  assert.match(await p.textContent('#sync-chip'), /ブロックにできず/);
});

test('入門の入力課でも送信前に中止して、別の値でやり直せる', async t => {
  const p = await open(t, 'lessons.html#intro#input-basic', 390);
  await p.tap('#run-btn');
  await p.fill('#runtime-input', '途中');
  assert.equal(await p.isVisible('#runtime-stop'), true);
  await p.tap('#runtime-stop');
  await p.waitForSelector('#output:has-text("止めました")');
  await p.tap('#run-btn');
  await p.waitForSelector('#runtime-input');
  assert.equal(await p.inputValue('#runtime-input'), '');
  await send(p, 'ユズ');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal(await p.textContent('#output'), '名前は？ユズ\nこんにちは ユズ さん\n');
});

test('実行直後も以前の図やブロックと新しい結果が混ざらない', async t => {
  const p = await open(t);
  await p.waitForSelector('#flowchart svg');
  await p.waitForSelector('#run-btn:enabled');
  const code = 'pieces = [37]\nprint(pieces[1])';
  const previous = await p.textContent('#flowchart');
  const first = await editor(p).evaluate((e, src) => {
    e.CodeMirror.setValue(src);
    document.getElementById('run-btn').click();
    return {
      flow: document.getElementById('flowchart').textContent,
      blocks: Blockly.getMainWorkspace().getAllBlocks(false).map(b => b.getFieldValue('NUM')),
    };
  }, code);
  assert.ok(first.blocks.includes(37), '入力前のブロックが残っている');
  assert.notEqual(first.flow, previous);
  await p.waitForSelector('#output:has-text("IndexError")');
  await p.waitForSelector('#flowchart .node:has-text("pieces")');
  assert.equal(await read(p), code);
  await replaceLine(p, 2, 'print(pieces[0])');
  await p.click('#run-btn');
  await p.waitForSelector('#run-btn:enabled');
  assert.equal(await p.textContent('#output'), '37\n');
});

test('自由制作へ移ると前の課を現在位置として示さない', async t => {
  const p = await open(t, 'lessons.html#intro#for-trace');
  const selected = p.locator('#nav-body .lesson-item[aria-current=true]');
  assert.equal(await selected.count(), 1);
  await p.click('#free-coding');
  assert.equal(await p.textContent('#problem-title'), '自由に書く');
  assert.equal(await selected.count(), 0);
  await p.evaluate(() => { location.hash = 'intro#for-trace'; });
  await p.waitForSelector('#trace-answer');
  assert.equal(await selected.count(), 1);
});
