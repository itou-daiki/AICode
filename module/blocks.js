// module/blocks.js - ブロックモードの画面周り
//
// コード ⇄ ブロック ⇄ フローチャートの同期は module/workbench.js が受け持つ。
// このファイルは「実行」「ステップ実行」「画面の切り替え」を担当する。

import { createWorkbench } from './workbench.js';
import { recordTrace, namesInLine } from './stepper.js';
import {
  describeStep, renderStepCaption, renderStepOutput, finishStepOutput, markStepLines, renderVariables,
  explainLine, annotateStep, variableHistory, showRunError, traceErrorText,
} from './stepview.js';
import { showBlockAt } from './blockscope.js';
import {
  confirmDialog, toast, dismissHint, initSidebar, initTabs, initMaximize,
  takeCodeFromUrl, makeShareUrl, showShareDialog, showFix, safeStorage, bootPython,
  makeEditorFriendly, bindRunShortcut, addTextSizeControl, addCodeZoom, addBlocksZoom, addOutputZoom,
} from './ui.js';
import { appendTypedInput, inputLines } from './lessons-run.js';
import { addHalfWidthControl } from './halfwidth.js';
import { addTipsLinks } from './tipslinks.js';
import { runUserCode, needsInput, suggestFix } from './pyrun.js';
import { noticeCommonMistakes } from './pyfix.js';
import { setIconLabel } from './icons.js';
import { attachSymbolBar } from './symbolbar.js';
// AI は任意だが、キーの保存欄はこの画面にもあるので読み込んでおく
import './ai.js';

const STORAGE_KEY = 'easycode_blocks_workspace_v2';
const FIRST_VISIT_KEY = 'easycode_blocks_seen';
const LAYOUT_KEY = 'easycode_layout';

const STARTER_CODE = `print("こんにちは、easyCode!")
name = input("名前は？")
for count in range(3):
    print("ようこそ " + name)
`;

let bench = null;
let pyodide = null;
let layout = '3';
const compact = matchMedia('(max-width: 1000px)');
let layoutBeforeStep = null;
let maximize = null;
let stageTabs = null;

let isWaitingForInput = false;
let inputCallback = null;
/** 入力待ちをやめるときに、待っている input() を止めるための関数 */
let inputReject = null;
/** 入力待ちのまま止めたか（止めたときは、エラーの説明を出さない） */
let runCancelled = false;
/** 今動いている実行（止めたあと、終わるのを待ってから次を始める） */
let currentRun = null;
let editRevision = 0;
/** ステップ実行の状態 */
const step = { list: [], index: 0, active: false, error: null, truncated: false };

const $ = (id) => document.getElementById(id);



/* ============================================================
 * 1. 実行
 * ========================================================== */

/** 実行時の input() 用フォームを用意する */
function setupRuntimeInput() {
  const container = $('runtime-input-container');
  const input = $('runtime-input');

  const send = () => {
    if (!isWaitingForInput || !inputCallback) return;
    const value = input.value;
    input.value = '';
    container.style.display = 'none';
    container.classList.remove('is-asking', 'is-flash');
    // ステップ用の欄は、実行が終わり値を転記したところで表示する。
    typedInputs.push(value);
    isWaitingForInput = false;
    appendTypedInput($('output'), value);

    const callback = inputCallback;
    inputCallback = null;
    inputReject = null;
    $('run-btn').disabled = true;
    callback(value);
  };

  $('runtime-input-submit').addEventListener('click', send);
  $('runtime-stop').addEventListener('click', async () => {
    if (cancelInputWait()) await currentRun;
    $('run-btn').focus({ preventScroll: true });
  });
  input.addEventListener('keypress', (e) => { if (e.key === 'Enter' && !e.isComposing) send(); });
}

/** Python の input() をブラウザの入力欄に置き換える */
function createCustomInput() {
  // input("名前は？") の「名前は？」を、出力と入力欄の両方に出す。
  // これが無いと、何を聞かれているのか分からないまま入力することになる。
  return (prompt = '') => new Promise((resolve, reject) => {
    isWaitingForInput = true;
    $('run-state').textContent = '入力待ち';
    setIconLabel($('run-btn'), 'run', '再実行');
    inputCallback = resolve;
    inputReject = reject;
    // 答えずに、コードを直して実行し直したいこともある。入力待ちのあいだは「実行」を押せるようにする
    $('run-btn').disabled = false;

    const question = String(prompt ?? '');
    if (question) $('output').append(question);
    $('runtime-input-label').textContent = question || '値を入力';

    const container = $('runtime-input-container');
    container.style.display = 'flex';
    // どこに打てばよいか分かるように、欄を目立たせて 1 回だけ光らせる
    container.classList.add('is-asking');
    container.classList.remove('is-flash');
    void container.offsetWidth;
    container.classList.add('is-flash');
    updateStepInputs();
    $('runtime-input').focus();
  });
}

/**
 * 入力待ちをやめて、実行を止める（入力欄が出たまま残らないように）
 * @returns {boolean} 入力待ちだったか
 */
function cancelInputWait() {
  if (!isWaitingForInput) return false;
  runCancelled = true;
  const reject = inputReject;
  isWaitingForInput = false;
  inputCallback = null;
  inputReject = null;
  $('runtime-input-container').style.display = 'none';
  $('runtime-input-container').classList.remove('is-asking', 'is-flash');
  $('runtime-input').value = '';
  if (reject) reject(new Error('入力を待たずに止めました'));
  return true;
}

/** 実行した版の行にだけ戻れるよう、再実行・編集と同時に解除する。 */
function setFault(line) {
  const jump = $('locate-error');
  jump.hidden = !line;
  jump.dataset.line = line || '';
  jump.textContent = line ? `${line} 行目へ` : '';
  $('run-state').textContent = line ? 'エラー' : '';
}

function returnToCode(line) {
  if (document.body.classList.contains('has-max')) maximize.reset();
  if (step.active) exitStepMode();
  stageTabs.select('panel-code');
  bench.editor.refresh();
  if (line) {
    const row = Math.max(0, Math.min(line - 1, bench.editor.lineCount() - 1));
    bench.editor.setCursor(row, 0);
    markStepLines(bench.editor, { fault: row + 1 });
  }
  bench.editor.focus();
  if (compact.matches) $('panel-code').scrollIntoView({ block: 'nearest' });
}

/** コードをふつうに実行する（入力待ちのときに押されたら、前の実行を止めてから始め直す） */
async function runCode() {
  if (cancelInputWait() && currentRun) await currentRun.catch(() => {});
  currentRun = runCodeOnce();
  await currentRun;
}

async function runCodeOnce() {
  dismissHint();
  exitStepMode();
  if (document.body.classList.contains('has-max')) maximize.reset();
  setFault(null);
  bench.syncForRun();
  markStepLines(bench.editor, {}, { scroll: false });
  if (matchMedia('(max-width: 1000px)').matches) $('panel-output').scrollIntoView({ block: 'nearest' });

  const output = $('output');
  const button = $('run-btn');
  const revision = editRevision;
  const code = bench.getCode();

  if (!code.trim()) {
    output.textContent = '実行するコードがありません。ブロックを置くか、コードを書いてください。';
    return;
  }

  output.textContent = '';
  // 前のエラーに向けた案内は、動かしなおしたら消す
  showFix(null);
  showCommonNotes([]);
  $('runtime-input-container').style.display = 'none';
  isWaitingForInput = false;
  inputCallback = null;
  runCancelled = false;
  typedInputs.length = 0;
  if (!manualStepInputs) $('step-input-values').value = '';
  button.disabled = true;
  $('run-state').textContent = '実行中';

  try {
    pyodide.globals.set('custom_input', createCustomInput());
    const result = await runUserCode(pyodide, code, { element: output, browserInput: true });
    if (revision !== editRevision) return;
    if (runCancelled) {
      output.append('\n（入力を待たずに、実行を止めました）');
    } else if (result.error) {
      setFault(result.error.line);
      showRunError(bench.editor, output, result.error, code);
      if (bench.getCode() === code) showFix(suggestFix(code, result.error), applyFix, result.error);
    } else {
      $('run-state').textContent = '完了';
      if (!output.textContent) output.textContent = '(出力なし)';
      // エラーにはならないが、思ったとおりに動かないかもしれない書き方を、出力の下に小さく書く
      showCommonNotes(noticeCommonMistakes(code));
    }
  } catch (error) {
    if (revision !== editRevision) return;
    if (runCancelled) {
      output.append('\n（入力を待たずに、実行を止めました）');
    } else {
      console.error('実行エラー:', error);
      output.append('\nエラー: ' + error);
    }
  } finally {
    if (revision !== editRevision) output.replaceChildren();
    else if (runCancelled) $('run-state').textContent = '中止';
    else if ($('run-state').textContent === '実行中') $('run-state').textContent = '';
    setIconLabel(button, 'run', '実行');
    button.disabled = false;
    $('runtime-input-container').style.display = 'none';
    $('runtime-input-container').classList.remove('is-asking', 'is-flash');
    isWaitingForInput = false;
    inputCallback = null;
    // 実行で打った値を、ステップ実行の欄に写しておく（打ち直さなくてよい）
    const box = $('step-input-values');
    if (!manualStepInputs) box.value = typedInputs.join('\n');
    updateStepInputs();
  }
}

/**
 * 出力の下に「気づいたこと」を出す（空の配列なら消す）
 * @param {string[]} notes
 */
function showCommonNotes(notes) {
  $('common-notes')?.remove();
  if (!notes.length) return;
  const box = document.createElement('div');
  box.id = 'common-notes';
  box.className = 'note is-warn common-notes';
  for (const text of notes) {
    const p = document.createElement('p');
    p.textContent = text;
    box.appendChild(p);
  }
  $('output').after(box);
}

/**
 * 「直す」ボタンが押されたときの動き
 *
 * 学習者のコードに、直した内容を実際に入れる。押したあとの画面で、
 * 自分のコードが変わったのが見えるようにする。
 * @param {string} code 直したコード
 * @param {number} line 直した行
 */
function applyFix(code, line) {
  bench.setCode(code);
  const at = Math.max(0, Math.min(line - 1, bench.editor.lineCount() - 1));
  bench.editor.setCursor({ line: at, ch: bench.editor.getLine(at).length });
  bench.editor.focus();
  toast('コードを直しました。もう一度「実行」を押してください', 3600);
}

/* ============================================================
 * 2. ステップ実行（Python Tutor 風）
 * ========================================================== */

/** 実行のときに打った値。次のステップ実行に引きつぐ */
const typedInputs = [];
// 手で用意した値は残し、欄を空にすると通常実行からの転記に戻す。
let manualStepInputs = false;
// 書き換え前に用意した値は、そのまま次の記録に使わず、必要なときだけ戻す。
let previousManualInputs = '';

/**
 * input() を使うコードのときだけ、ステップ実行用の欄を出す。
 * 実行中に値を聞いている間は、入力欄が 2 つ並んで
 * 「どちらに書くのか」が分からなくなるので引っこめる。
 */
function updateStepInputs() {
  const asking = $('runtime-input-container').style.display === 'flex';
  const needed = needsInput(pyodide, bench.getCode()) && !asking;
  $('step-inputs').classList.toggle('is-visible', needed);
  $('reuse-inputs').style.display = previousManualInputs ? '' : 'none';
  $('input-source').textContent = manualStepInputs ? '手入力'
    : typedInputs.length ? `直前の実行から（${typedInputs.length} 件）` : '';
}

/** ステップ実行を始める */
async function startStepMode() {
  dismissHint();
  if (cancelInputWait()) await currentRun;
  if (document.body.classList.contains('has-max')) maximize.reset();
  setFault(null);
  markStepLines(bench.editor, {}, { scroll: false });
  const code = bench.getCode();
  const output = $('output');
  const button = $('step-btn');

  if (!code.trim()) {
    output.textContent = '実行するコードがありません。';
    return;
  }

  // 実行で送った空文字も 1 回の入力。欄の文字列からは復元できない。
  const inputs = manualStepInputs ? inputLines($('step-input-values').value) : typedInputs;

  // 分岐や 0 回の繰り返しでは input() に届かない。入力不足は記録した行で判定する。
  button.disabled = true;
  showFix(null);
  showCommonNotes([]);
  output.textContent = '実行のようすを記録しています…';
  // ブロックの行番号タグを今のコードに合わせ直す（3つを同時に光らせるため）
  bench.retagBlocks();

  try {
    const trace = await recordTrace(pyodide, code, inputs);
    if (!trace.steps.length) {
      output.textContent = '';
      if (trace.syntax) {
        setFault(trace.syntax.line);
        showRunError(bench.editor, output, trace.syntax, code);
      }
      else output.textContent = trace.error || '記録できる処理がありませんでした。';
      return;
    }

    step.list = trace.steps;
    step.index = 0;
    step.active = true;
    // ステップ実行の間は、まとまりの罫をカーソルではなく「次に動く行」に合わせる
    bench.blockScope.pause(true);
    step.error = trace.error;
    step.inputSpans = trace.input_spans || [];
    step.truncated = trace.truncated;

    // 広い画面ではコードを残して隣の図を切り替える。狭幅はコードから始める。
    maximize.reset();
    layoutBeforeStep = layout;
    document.body.classList.add('step-mode');
    setIconLabel($('run-btn'), 'run', '通常実行');
    setLayout('2', false);
    stageTabs.select(compact.matches ? 'panel-code' : 'panel-flow');
    bench.renderFlowchart();

    $('step-panel').hidden = false;
    const slider = $('step-slider');
    slider.max = String(trace.steps.length - 1);
    slider.value = '0';

    showStep(0);
    // ← → で進めるように、キーを受け取れるボタンへフォーカスを移す。
    // （エディタにフォーカスが残っていると、矢印キーはカーソル移動になってしまう）
    $('step-next').focus({ preventScroll: true });
    $('trace-source').textContent = step.inputSpans.length
      ? (manualStepInputs ? '手入力した値で実行' : '直前の入力で実行') : 'ステップ実行';
    if (matchMedia('(max-width: 1000px)').matches) $('panel-output').scrollIntoView({ block: 'end' });
  } catch (error) {
    console.error('ステップ実行に失敗:', error);
    output.textContent = 'ステップ実行に失敗しました: ' + error.message;
  } finally {
    button.disabled = false;
  }
}

/** ステップ実行を終える */
function exitStepMode() {
  if (!step.active) return;
  finishStepOutput($('output'), step);
  step.active = false;
  step.list = [];
  document.body.classList.remove('step-mode');
  setIconLabel($('run-btn'), 'run', '実行');
  $('flow-position').textContent = '';
  $('block-position').textContent = '';
  stageTabs.select('panel-code');
  if (layoutBeforeStep) {
    setLayout(layoutBeforeStep, false);
    layoutBeforeStep = null;
  }

  $('step-panel').hidden = true;
  $('step-slider').value = '0';
  $('step-label').textContent = '';
  $('step-vars').replaceChildren();
  $('step-caption').replaceChildren();
  markStepLines(bench.editor, { fault: Number($('locate-error').dataset.line) }, { scroll: false });
  annotateStep(bench.editor, null);
  bench.blockScope.pause(false);
  bench.highlightFlowLine(null);
  bench.highlightBlockLine(null);
  bench.renderFlowchart();
  bench.refreshLayout();
}

/** 指定のステップを表示する */
function showStep(index) {
  if (!step.active) return;
  step.index = Math.max(0, Math.min(index, step.list.length - 1));
  const current = step.list[step.index];
  const isLast = step.index === step.list.length - 1;

  $('step-label').textContent = `${step.index + 1} / ${step.list.length}`;
  $('step-slider').value = String(step.index);
  $('step-first').disabled = step.index === 0;
  $('step-prev').disabled = step.index === 0;
  $('step-next').disabled = isLast;

  const info = describeStep(step.list, step.index, { error: step.error, truncated: step.truncated });
  let after = '';
  if (isLast) {
    if (step.error) after += `\n${traceErrorText(step.error)}`;
    if (step.truncated) after += '\n（記録できる回数の上限に達したため、記録を途中で止めました）';
  }
  renderStepOutput($('output'), current.output || '', info.newOutput, { after, inputSpans: step.inputSpans });
  const getLine = n => bench.editor.getLine(n - 1);
  const note = explainLine(step.list, step.index, info, getLine);
  renderStepCaption($('step-caption'), info, n => getLine(n) || '', note);

  const line = info.next;
  const lineText = info.focusLine ? getLine(info.focusLine) : '';
  const trail = variableHistory(step.list, step.index);
  if (info.nextKind === 'end') trail.onJump = showStep;
  renderVariables($('step-vars'), current.vars, info.baseVars, namesInLine(lineText), trail);
  // 今実行した行の後ろに、その行がしたことを書く。次に動く行のまとまりには罫を引く
  annotateStep(bench.editor, info.done, note);
  showBlockAt(bench.editor, line || info.done, { busyLine: info.done });

  // コードには「今実行した行」と「次に実行する行」を、フローチャートとブロックには次の行を光らせる。
  // 関数を呼び出したところでは、呼び出した行はまだ終わっていないので「実行した行」の印はつけない
  markStepLines(bench.editor, { done: info.doneKind === 'call' ? null : info.done, next: line, fault: info.faultVars && info.done });
  const position = info.focusLine ? `${info.next ? '次' : '止'} ${info.focusLine} 行目` : '';
  $('flow-position').textContent = position;
  $('block-position').textContent = position;
  setFault(info.faultVars && info.done);
  bench.highlightFlowLine(info.focusLine);
  bench.highlightBlockLine(info.focusLine);
  $('output').scrollTop = $('output').scrollHeight;
}

/* ============================================================
 * 3. 画面の切り替え
 * ========================================================== */

/**
 * 画面の分け方を切り替える
 *   4 … コード / フローチャート / ブロック / 実行結果
 *   3 … コード / フローチャート（縦長） / 実行結果
 *   2 … 左はタブで切り替え / 右は実行結果
 * @param {'2'|'3'|'4'} next
 * @param {boolean} [remember] 選んだ状態を覚えるか
 */
function setLayout(next, remember = true) {
  if (remember) safeStorage.set(LAYOUT_KEY, next);
  layout = compact.matches ? '2' : next;
  document.body.classList.remove('layout-2', 'layout-3', 'layout-4');
  document.body.classList.add(`layout-${layout}`);

  for (const button of document.querySelectorAll('#layout-switch button')) {
    button.setAttribute('aria-selected', String(button.dataset.layout === layout));
    button.tabIndex = button.dataset.layout === layout ? 0 : -1;
  }

  // 2画面のときは、左に出すものをタブで選ぶ
  if (layout === '2' && stageTabs) stageTabs.select(stageTabs.current() || 'panel-code');
  bench.refreshLayout();
}

/* ============================================================
 * 4. ボタンの配線
 * ========================================================== */

function setupControls() {
  $('edit-code').addEventListener('click', () => returnToCode());
  $('locate-error').addEventListener('click', e => returnToCode(Number(e.currentTarget.dataset.line)));
  // メニューを閉じる Escape をステップ終了としても処理しない。
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const menu = document.querySelector('.tool-menu[open]');
    if (!menu) return;
    menu.open = false;
    menu.querySelector('summary').focus();
    e.stopImmediatePropagation();
  }, true);
  document.addEventListener('click', e => {
    for (const menu of document.querySelectorAll('.tool-menu[open]')) {
      if (!menu.contains(e.target) || e.target.closest('button:not(.code-zoom button)')) menu.open = false;
    }
  });
  compact.addEventListener('change', () => {
    const preferred = safeStorage.get(LAYOUT_KEY) || '3';
    if (step.active) {
      layoutBeforeStep = preferred;
      stageTabs.select(compact.matches ? 'panel-code' : 'panel-flow');
    } else setLayout(preferred, false);
  });
  // タブにフォーカスがあるときだけ方向キーを表示の切り替えに使う。
  for (const list of document.querySelectorAll('.topbar-tools [role=tablist]')) {
    list.addEventListener('keydown', event => {
      const tabs = [...list.querySelectorAll('[role=tab]')];
      const index = tabs.indexOf(event.target);
      if (index < 0 || event.ctrlKey || event.metaKey || event.altKey) return;
      const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      const tab = tabs[(next + tabs.length) % tabs.length];
      tab.focus();
      tab.click();
    });
  }
  $('reuse-inputs').addEventListener('click', () => {
    const box = $('step-input-values');
    box.value = previousManualInputs;
    box.dispatchEvent(new Event('input'));
    box.focus();
  });
  $('step-input-values').addEventListener('input', event => {
    previousManualInputs = '';
    manualStepInputs = event.target.value !== '';
    typedInputs.length = 0;
    updateStepInputs();
  });
  $('run-btn').addEventListener('click', runCode);
  $('step-btn').addEventListener('click', () => {
    if (step.active) exitStepMode();
    else startStepMode();
  });
  for (const button of document.querySelectorAll('#layout-switch button')) {
    button.addEventListener('click', () => setLayout(button.dataset.layout));
  }

  $('clear-btn').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '全消去しますか？',
      message: 'ブロックとコードの両方が消えます。消したあと、出てくる「元に戻す」を押せば戻せます。',
      okLabel: '全消去する',
    });
    if (!ok) return;
    if (cancelInputWait()) await currentRun;
    exitStepMode();
    $('step-input-values').value = '';
    manualStepInputs = false;
    previousManualInputs = '';
    typedInputs.length = 0;
    $('runtime-input').value = '';
    showFix(null);
    // 消す前のコードを控えておき、通知の「元に戻す」で戻せるようにする
    const before = bench.getCode();
    bench.clearAll();
    $('output').textContent = '';
    showCommonNotes([]);
    toast('全消去しました', 10000, {
      label: '元に戻す',
      onClick: () => {
        bench.setCode(before);
        toast('消す前に戻しました');
      },
    });
  });

  $('share-btn').addEventListener('click', async () => {
    const code = bench.getCode();
    if (!code.trim()) { toast('リンクにするコードがありません'); return; }
    showShareDialog(await makeShareUrl('index.html', code));
  });

  $('blocks-undo').addEventListener('click', () => bench.workspace.undo(false));
  $('blocks-redo').addEventListener('click', () => bench.workspace.undo(true));
  $('blocks-tidy').addEventListener('click', () => {
    bench.fitBlocks();
    toast('ブロックを整列しました');
  });

  $('flow-refresh').addEventListener('click', () => bench.renderFlowchart(true));

  $('flow-zoom-in').addEventListener('click', () => bench.zoomFlowchart(1.25));
  $('flow-zoom-out').addEventListener('click', () => bench.zoomFlowchart(0.8));
  $('flow-save-png').addEventListener('click', async () => {
    try {
      await bench.savePng('flowchart.png');
      toast('図を画像（flowchart.png）で保存しました');
    } catch (e) {
      console.error(e);
      toast(e.noDiagram ? '保存できる図がありません。コードを書いて図を出してから押してください' : '画像を保存できませんでした。もう一度ためしてください');
    }
  });

  $('flow-fit').addEventListener('click', (e) => {
    const fit = !bench.isFlowFit();
    bench.setFlowFit(fit);
    setIconLabel(e.currentTarget, 'maximize', fit ? '全体を表示' : '実物大');
    e.currentTarget.classList.toggle('is-on', fit);
    toast(fit ? 'パネルに合わせた大きさにしました' : '実物大にしました（スクロールで見られます）');
  });

  $('flow-language').addEventListener('click', (e) => {
    const japanese = !bench.isFlowJapanese();
    bench.setFlowJapanese(japanese);
    setIconLabel(e.currentTarget, 'notation', japanese ? '日本語表記' : 'コード表記');
    e.currentTarget.classList.toggle('is-on', japanese);
    toast(japanese ? '日本語で表記します' : 'コードのまま表記します');
  });
  $('output-clear').addEventListener('click', () => {
    $('output').textContent = '';
    if (!isWaitingForInput) setFault(null);
    markStepLines(bench.editor, {}, { scroll: false });
    showFix(null);
    showCommonNotes([]);
  });

  // コードの「元に戻す」「やり直す」。ブロックの側には、もとからボタンがある
  const historyButton = (id, redo) => $(id).addEventListener('click', () => {
    const editor = bench.editor;
    const left = editor.historySize()[redo ? 'redo' : 'undo'];
    if (!left) { toast(redo ? 'やり直せる変更はありません' : '戻せる変更はありません'); return; }
    if (redo) editor.redo(); else editor.undo();
    editor.focus();
  });
  historyButton('code-undo', false);
  historyButton('code-redo', true);
  // 「整形」1 つで、字下げも空白も整える（ボタンが多いと迷うので分けない）
  $('code-format').addEventListener('click', () => {
    toast(bench.formatCode() ? 'インデントと空白を整えました' : 'すでに整っています');
  });
  $('code-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(bench.getCode());
      toast('コードをコピーしました');
    } catch {
      toast('コピーできませんでした');
    }
  });

  // ステップ実行の操作
  $('step-first').addEventListener('click', () => showStep(0));
  $('step-prev').addEventListener('click', () => showStep(step.index - 1));
  $('step-next').addEventListener('click', () => showStep(step.index + 1));
  $('step-exit').addEventListener('click', exitStepMode);
  $('step-slider').addEventListener('input', (e) => showStep(Number(e.target.value)));

  document.addEventListener('keydown', (e) => {
    if (!step.active || e.defaultPrevented) return;
    // ダイアログを開いているときは、ダイアログに任せる
    if (document.querySelector('dialog[open]')) return;
    // 拡大表示を戻す Esc とぶつからないように、拡大していないときだけ終了する
    // エディタの中の Esc は「Tab で外へ出る」準備に使うので、ステップ実行は終えない
    if (e.key === 'Escape' && !document.body.classList.contains('has-max') && !e.target.closest?.('.CodeMirror')) {
      exitStepMode();
      return;
    }
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.closest?.('.CodeMirror')) return;
    if (e.key === 'ArrowRight') { showStep(step.index + 1); e.preventDefault(); }
    if (e.key === 'ArrowLeft') { showStep(step.index - 1); e.preventDefault(); }
    if (e.key === 'Home') { showStep(0); e.preventDefault(); }
    if (e.key === 'End') { showStep(step.list.length - 1); e.preventDefault(); }
  });

  window.addEventListener('resize', () => bench.refreshLayout());
}

/* ============================================================
 * 5. 初期化
 * ========================================================== */

/** 同期の状態をコードパネルのラベルに出す */
function showSyncState({ rawCount }) {
  const chip = $('sync-chip');
  if (!chip) return;
  if (rawCount < 0) {
    chip.textContent = 'ブロックにできませんでした';
    chip.className = 'chip is-warn';
  } else if (rawCount > 0) {
    chip.textContent = `${rawCount} か所はブロックにできず、そのまま入っています`;
    chip.className = 'chip is-warn';
  } else {
    chip.textContent = 'ブロックと連動中';
    chip.className = 'chip is-live';
  }
}

async function init() {
  const loader = $('loader');

  try {
    bench = createWorkbench({
      codeId: 'code',
      blocklyId: 'blockly-area',
      flowchartId: 'flowchart',
      storageKey: STORAGE_KEY,
      starterCode: STARTER_CODE,
      onStatus: showSyncState,
    });
    makeEditorFriendly(bench.editor, 'Python のコード');
    // コードの下に記号ボタンを並べる（キーの場所が分からなくても打てるように）
    attachSymbolBar(bench.editor, $('code-symbols'));
    addCodeZoom([bench.editor], $('code-options'));
    addBlocksZoom(bench.workspace, $('blocks-options'), 0.8);
    addOutputZoom($('output-body'), $('output-options'));
    bindRunShortcut($('run-btn'));

    // 初めて開いた人には、何から始めればよいかを出力欄で一言だけ伝える。
    // 同じ説明はヒントの「初めての人へ」にもあり、あとから読み返せる
    if (!safeStorage.get(FIRST_VISIT_KEY)) {
      $('output').textContent = '「実行」でコードを動かします。1 行ずつ確かめるには「ステップ実行」を選んでください。';
      $('welcome-box').open = true;
      safeStorage.set(FIRST_VISIT_KEY, '1');
    }

    // ガイドの「試す」や共有リンクから渡ってきたコードがあれば、それを開く
    const shared = await takeCodeFromUrl();
    // 共有リンクで開いたときは、前のプログラムを控えてから上書きする（知らせも restore が出す）
    bench.restore(shared);

    // すでにこのページを開いたまま共有リンクを開くと、
    // ブラウザはページを読み直さない（# から後ろが変わるだけ）。
    // その場合もコードを受け取れるように、変化を見張っておく。
    window.addEventListener('hashchange', async () => {
      const late = await takeCodeFromUrl();
      if (!late) return;
      bench.loadShared(late);
    });
    bench.editor.on('change', () => {
      editRevision++;
      setFault(null);
      markStepLines(bench.editor, {}, { scroll: false });
      $('output').replaceChildren();
      typedInputs.length = 0;
      const box = $('step-input-values');
      if (manualStepInputs) previousManualInputs = box.value;
      manualStepInputs = false;
      box.value = '';
      updateStepInputs();
    });
    // 入力待ちのままコードを書き換えたら、古いコードの実行は止める（入力欄が出たまま残らないように）
    bench.editor.on('change', () => {
      if (step.active) exitStepMode();
      showCommonNotes([]);
      if (cancelInputWait()) toast('コードが変わったので、実行を止めました', 3000);
    });

    addTextSizeControl($('display-settings'));
    addHalfWidthControl($('display-settings'));
    // つまずき解説へのリンク（「表示」の前に入れる）
    addTipsLinks($('sidebar'), $('display-settings').closest('details'));
    initSidebar({
      sidebarId: 'sidebar',
      toggleId: 'toggle-sidebar',
      storageKey: 'easycode_blocks_sidebar',
      onToggle: () => bench.refreshLayout(),
    });
    maximize = initMaximize(() => bench.refreshLayout());
    stageTabs = initTabs({
      tabsId: 'stage-tabs',
      initial: 'panel-code',
      onChange: (stage) => {
        for (const tab of document.querySelectorAll('#stage-tabs [role=tab]')) {
          tab.tabIndex = tab.dataset.stage === stage ? 0 : -1;
        }
        document.querySelectorAll('.panel[data-stage]').forEach(panel => {
          panel.classList.toggle('is-stage', panel.id === stage);
        });
        bench.refreshLayout();
        if (step.active && !$('step-panel').hidden) {
          if (stage === 'panel-flow') bench.renderFlowchart();
          if (stage === 'panel-code') {
            // 非表示中に進めた分の行番号も、タブを開いた時点で更新する。
            bench.editor.refresh();
            showStep(step.index);
          } else {
            requestAnimationFrame(() => showStep(step.index));
          }
        }
      },
    });

    setupControls();
    // フローチャートのラベル表示を、覚えている設定に合わせる
    const fitButton = $('flow-fit');
    if (!bench.isFlowFit()) {
      setIconLabel(fitButton, 'maximize', '実物大');
      fitButton.classList.remove('is-on');
    }
    const flowButton = $('flow-language');
    setIconLabel(flowButton, 'notation', bench.isFlowJapanese() ? '日本語表記' : 'コード表記');
    flowButton.classList.toggle('is-on', bench.isFlowJapanese());
    setupRuntimeInput();

    setLayout(safeStorage.get(LAYOUT_KEY) || '3', false);

    updateStepInputs();
    bench.fitBlocks();
    bench.refreshLayout();
    await bench.renderFlowchart(true);
  } catch (error) {
    console.error('01 コーディングの初期化に失敗:', error);
    loader.innerHTML =
      `<p style="color:var(--c-bad);">読み込みに失敗しました: ${error.message}<br>ページを再読み込みしてください。</p>`;
    return;
  }

  // 画面は先に使えるようにして、Python は後ろで読み込む（その間もブロックやコードは書ける）
  loader.style.display = 'none';
  try {
    pyodide = await bootPython({ statusEl: $('output') });
    updateStepInputs();
    $('run-btn').disabled = false;
    $('step-btn').disabled = false;
  } catch (error) {
    console.error('Python を読み込めませんでした:', error);
  }
}

window.addEventListener('DOMContentLoaded', init);
