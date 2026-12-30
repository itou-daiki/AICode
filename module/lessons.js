// module/lessons.js - レッスンモードの画面
//
// 4 つのコース（入門・基礎練習・共通テスト対策・二次試験対策）と模試を出す。
// 学習者は Python で書き、共通テスト用の表記は自動で作って横に見せる。
//
// 問題の型ごとに、答え方と答え合わせが変わる。
//   read  … 説明を読んで見本を動かす（答え合わせなし）
//   trace … 表示される値を答える（答えてから実行できる＝先に予想する）
//   blank … 【ア】に入るものを選ぶ
//   code  … 自分で書いて、いくつかのテストで確かめる

import { CodeCompletionEngine } from './completion.js';
import { autoIndent, formatCode } from './pyformat.js';
import {
  initSidebar, initTabs, initMaximize, toast, confirmDialog, confirmCodeReplacement, debounce, showFix, bootPython,
  makeEditorFriendly, bindRunShortcut, addTextSizeControl, safeStorage, addCodeZoom, addOutputZoom,
} from './ui.js';
import { EDITOR_CONFIG } from './config.js';
import { attachHalfWidth, addHalfWidthControl } from './halfwidth.js';
import { addTipsLinks } from './tipslinks.js';
import { toKtph, toKtphFragment } from './ktph.js';
import { defineKtphMode } from './ktph-mode.js';
import { renderFlowchart, fitFlowchart, highlightFlowLine } from './flowview.js';
import { suggestFix } from './pyrun.js';
import {
  runProgram, runTests, recordLessonTrace, createInteractiveInput, createScriptedInput, inputLines,
  appendTypedInput, traceValue,
} from './lessons-run.js';
import { gradeTrace, gradeBlanks, gradeTests, scoreMock, sameOutput, sameAnswer, normalizeAnswer } from './grade.js';
import {
  loadIndex, loadCourse, loadMockSet, findByRef, findBlankKeys, fillBlanks, correctPicks, problemRef, choiceOrder,
} from './lessons-data.js';
import {
  markSolved, markTried, isSolved, saveDraft, getDraft, isDraftStale, clearDraft, rememberLast, lastOpened,
  recordMock, bestMock, clearProgress, exportProgress, importProgress, needsReview,
} from './lessons-progress.js';
import { namesInLine } from './stepper.js';
import {
  describeStep, renderStepCaption, renderStepOutput, finishStepOutput, markStepLines, renderVariables,
  explainLine, annotateStep, variableHistory, showRunError, traceErrorText,
} from './stepview.js';
import { attachBlockScope, showBlockAt } from './blockscope.js';
import { attachNameFix } from './namefix.js';
import { attachLineDrag } from './linedrag.js';
import { attachIndentCheck } from './indentcheck.js';
import { attachSymbolBar } from './symbolbar.js';
import * as ai from './ai.js';
import { icon, iconHtml, setIconLabel } from './icons.js';

const $ = (id) => document.getElementById(id);

/* ============================================================
 * 状態
 * ========================================================== */

let pyodide = null;
let editorPy = null;
let editorKtph = null;
let completion = null;
let tabs = null;
/** 左の一覧の開け閉め。狭い画面で問題を開くときに閉じる */
let nav = null;

/** コース一覧とその中身 */
const courses = {};
let courseOrder = [];
let mockSets = [];

/** 今開いている問題 */
let current = null;
let editRevision = 0;
/** trace 問題で「答え合わせ」を一度でも押したか（押すまで実行できない） */
let answered = false;
// 書き換えた「追う」の予想は、元の問題の正誤や成績と分ける。
let tracePractice = null;
/** 今の選択・記入 */
let picks = {};
/** フローチャートの行 → 図形の対応 */
let flowLines = {};

/** 模試の進行 */
let mock = null;

/** 入力欄の受けわたし */
const inputState = { waiting: false, resolve: null, reject: null };
const lessonInputs = [];
/** 入力待ちのまま止めたか（止めたときは、エラーの説明を出さない） */
let runCancelled = false;
/** 今動いている実行（止めたあと、終わるのを待ってから次のことをする） */
let currentRun = null;
/** 実行中か（入力待ちの間も true） */
let running = false;
/** 問題を開くときの書き換え中か（この間は書きかけを保存しない） */
let loadingProblem = false;
/** コードの字下げとまとまりの見せ方（blockscope.js） */
let pyScope = null;
/** いまの問題で、続けて間違えた回数（2 回でヒントを開く） */
let wrongInRow = 0;
/** 一覧で、まだ解けていない問題だけを見せるか */
const UNSOLVED_KEY = 'easycode_lessons_unsolved_only';
let unsolvedOnly = safeStorage.get(UNSOLVED_KEY) === '1';
/** 一覧で、1 回目に間違えた問題（要復習）だけを見せるか */
const REVIEW_KEY = 'easycode_lessons_review_only';
let reviewOnly = safeStorage.get(REVIEW_KEY) === '1';

/** ステップ実行 */
const step = { list: [], index: 0, active: false, error: null };

/* ============================================================
 * 1. 簡単な文章の組み立て
 * ========================================================== */

/**
 * 軽いマークダウン（`コード` と **太字** と改行）を HTML にする
 *
 * 問題文は自分たちで書くものだが、HTML をそのまま入れると
 * 事故のもとになるので、文字は必ず逃がしてから組み立てる。
 * @param {string} text
 * @returns {string}
 */
function toSafeHtml(text) {
  const escape = (s) => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const blocks = String(text ?? '').split('\n\n');

  return blocks.map((block) => {
    // ```〜``` はコードのかたまり
    const fenced = /^```[a-z]*\n([\s\S]*?)```$/.exec(block.trim());
    if (fenced) return `<pre><code>${escape(fenced[1].replace(/\n$/, ''))}</code></pre>`;

    const lines = block.split('\n');
    const isList = lines.every(line => /^\s*[-・]\s+/.test(line));
    const inline = (s) => escape(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    if (isList) return `<ul>${lines.map(l => `<li>${inline(l.replace(/^\s*[-・]\s+/, ''))}</li>`).join('')}</ul>`;
    return `<p>${lines.map(inline).join('<br>')}</p>`;
  }).join('');
}

/** 結果の知らせを出す */
function showNote(target, tone, html) {
  const box = typeof target === 'string' ? $(target) : target;
  if (!box) return;
  box.innerHTML = '';
  if (!html) return;
  const note = document.createElement('div');
  note.className = `note is-${tone}`;
  note.innerHTML = html;
  box.appendChild(note);
}

/* ============================================================
 * 2. エディタと表示の切り替え
 * ========================================================== */

/** CodeMirror の共通の設定 */
function editorOptions(mode, readOnly) {
  return {
    mode,
    lineNumbers: true,
    indentUnit: EDITOR_CONFIG.INDENT_UNIT,
    tabSize: EDITOR_CONFIG.TAB_SIZE,
    lineWrapping: EDITOR_CONFIG.LINE_WRAPPING,
    smartIndent: true,
    electricChars: true,
    indentWithTabs: false,
    readOnly: readOnly ? 'nocursor' : false,
    // 選んだ字そのものに色をつける（字下げの塗りやまとまりの罫の上でも、選んだ範囲が見える）
    styleSelectedText: true,
    rulers: [4, 8, 12, 16, 20, 24, 28, 32].map(column => ({
      column, className: 'cm-indent-guide', lineStyle: 'solid',
    })),
    extraKeys: readOnly ? {} : {
      Tab: (cm) => {
        if (cm.somethingSelected()) { cm.indentSelection('add'); return; }
        cm.replaceSelection(' '.repeat(cm.getOption('indentUnit') || 4), 'end');
      },
      'Shift-Tab': 'indentLess',
      'Ctrl-/': 'toggleComment',
      'Cmd-/': 'toggleComment',
      // CodeMirror はキー名を Shift-Ctrl-… の順に正規化するので、その順で書く
      'Shift-Ctrl-F': () => applyTransform(formatCode),
      'Shift-Cmd-F': () => applyTransform(formatCode),
      'Shift-Alt-F': () => applyTransform(formatCode),
      'Shift-Ctrl-I': () => applyTransform(autoIndent),
      'Shift-Cmd-I': () => applyTransform(autoIndent),
      'Shift-Alt-I': () => applyTransform(autoIndent),
    },
  };
}

/** 整形して書き戻す（カーソルとスクロールは保つ） */
function applyTransform(transform) {
  const before = editorPy.getValue();
  const after = transform(before);
  if (before === after) return;
  const cursor = editorPy.getCursor();
  const scroll = editorPy.getScrollInfo();
  editorPy.setValue(after);
  editorPy.setCursor({ line: Math.min(cursor.line, editorPy.lineCount() - 1), ch: cursor.ch });
  editorPy.scrollTo(scroll.left, scroll.top);
}

/** 今のコード（Python） */
function currentCode() {
  return editorPy ? editorPy.getValue() : '';
}

function editedTrace() {
  return !mock && current?.type === 'trace' && currentCode() !== originalCode(current);
}

const PRACTICE_GUIDE = '「予想を決める」のあと、書き換えたコードを実行できます。';

/** 実行した結果だけを比較する。予想を決めた時点ではコードを動かさない。 */
function comparePrediction(output, variable) {
  if (!tracePractice?.prediction) return;
  const actual = traceValue(current.check, output, variable);
  if (actual === null) {
    showNote('check-result', 'warn', '予想した変数が見つかりません。変数名を確かめましょう。');
    return;
  }
  const match = sameAnswer(tracePractice.prediction, actual);
  showNote('check-result', match ? 'ok' : 'warn', match
    ? '予想どおりです。'
    : '予想と違いました。どの行で値が変わったか、ステップ実行で確かめましょう。');
}

// 隠れたタブにも通常の図とステップ用の図を取り違えて残さない。
function resetTraceFlow() {
  $('flowchart').replaceChildren();
  flowLines = {};
  if (tabs.current() === 'flow') syncViews.flush();
}

/** 表記のビューとフローチャートを、今のコードに合わせる */
const syncViews = debounce(() => {
  const code = currentCode();

  const { text, warnings } = toKtph(code);
  if (editorKtph && editorKtph.getValue() !== text) editorKtph.setValue(text);

  const warnBox = $('ktph-warning');
  if (warnings.length) {
    const lines = [...new Set(warnings.map(w => w.line))].join(', ');
    warnBox.textContent = `${lines} 行目は、共通テスト用の表記には無い書き方です（試験では問題文の中で説明されます）。`;
    const showing = tabs && (tabs.current() === 'ktph' || tabs.current() === 'pair');
    warnBox.style.display = showing ? '' : 'none';
  } else {
    warnBox.style.display = 'none';
  }

  if (tabs && tabs.current() === 'flow') {
    const tracing = step.active;
    const isCurrent = () => tabs.current() === 'flow' && currentCode() === code && step.active === tracing;
    renderFlowchart($('flowchart'), code, { isCurrent, tracing }).then((result) => {
      if (!isCurrent()) return;
      flowLines = result.lineByNode;
      if (step.active && tabs.current() === 'flow') highlightFlowLine($('flowchart'), flowLines, step.next);
    });
  }
}, 250);

/* ============================================================
 * 3. 一覧を描く
 * ========================================================== */

function renderNav() {
  const body = $('nav-body');
  body.innerHTML = '';

  // 試験前に「まだのところ」「1 回目で間違えたところ」だけ回せるように
  const addFilter = (label, checked, onChange) => {
    const filter = document.createElement('label');
    filter.className = 'nav-filter';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = checked;
    box.addEventListener('change', () => { onChange(box.checked); renderNav(); });
    filter.append(box, document.createTextNode(label));
    body.appendChild(filter);
  };
  addFilter('まだ解けていない問題だけ', unsolvedOnly, (on) => {
    unsolvedOnly = on;
    safeStorage.set(UNSOLVED_KEY, on ? '1' : '0');
  });
  addFilter('要復習（1 回目で間違えた問題）', reviewOnly, (on) => {
    reviewOnly = on;
    safeStorage.set(REVIEW_KEY, on ? '1' : '0');
  });

  for (const entry of courseOrder) {
    const course = courses[entry.id];
    const block = document.createElement('div');
    block.className = 'course-block';

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'course-head';
    // STORY:「左の凡例で今どこにいるかを知り」。開いている問題のコースを示す
    if (current && current.courseId === entry.id) head.setAttribute('aria-current', 'true');
    head.innerHTML = `<span class="lane">${entry.lane || ''}</span><span>${entry.title}</span>`;

    if (entry.kind === 'mock') {
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = `${mockSets.length} 回`;
      head.appendChild(count);
      block.appendChild(head);

      const summary = document.createElement('p');
      summary.className = 'course-summary';
      summary.textContent = entry.summary;
      block.appendChild(summary);

      const list = document.createElement('div');
      list.className = 'lesson-list';
      for (const set of mockSets) {
        const best = bestMock(set.id);
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'lesson-item';
        item.innerHTML =
          `<span class="mark" data-state="mock"></span><span class="name">${set.title}</span>` +
          `<span class="kind">${best ? `最高 ${best.score}点` : '未受験'}</span>`;
        item.addEventListener('click', () => startMock(set.id));
        list.appendChild(item);
      }
      block.appendChild(list);
      body.appendChild(block);
      continue;
    }

    const solvedCount = (course.lessons || [])
      .flatMap(l => l.problems).filter(p => isSolved(problemRef(p))).length;
    const total = (course.lessons || []).flatMap(l => l.problems).length;

    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = `${solvedCount}/${total}`;
    head.appendChild(count);
    block.appendChild(head);

    const summary = document.createElement('p');
    summary.className = 'course-summary';
    summary.textContent = entry.summary;
    block.appendChild(summary);

    for (const lesson of course.lessons || []) {
      const lessonSolved = lesson.problems.filter(p => isSolved(problemRef(p))).length;
      const shown = lesson.problems.filter(p => (current && problemRef(current) === problemRef(p))
        || ((!unsolvedOnly || !isSolved(problemRef(p))) && (!reviewOnly || needsReview(problemRef(p)))));
      // しぼりこみで、この課に見せる問題が無ければ、課ごと畳む
      if (!shown.length) continue;
      const title = document.createElement('p');
      title.className = 'lesson-title';
      title.textContent = lesson.title;
      const lessonCount = document.createElement('span');
      lessonCount.className = 'lesson-count';
      lessonCount.textContent = ` ${lessonSolved}/${lesson.problems.length}`;
      title.appendChild(lessonCount);
      block.appendChild(title);

      const list = document.createElement('div');
      list.className = 'lesson-list';
      for (const problem of shown) {
        const ref = problemRef(problem);
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'lesson-item';
        item.dataset.ref = ref;
        if (current && problemRef(current) === ref) {
          item.setAttribute('aria-current', 'true');
          // 凡例は長い。今いる場所が畳まれた外にあると「どこにいるか」が分からない
          requestAnimationFrame(() => item.scrollIntoView({ block: 'nearest' }));
        }
        item.innerHTML =
          `<span class="mark" data-state="${isSolved(ref) ? 'done' : 'todo'}"></span>` +
          `<span class="name"></span>` +
          `<span class="kind">${kindLabel(problem.type)}</span>`;
        item.querySelector('.name').textContent = problem.title || problem.id;
        item.addEventListener('click', () => openProblem(ref));
        list.appendChild(item);
      }
      block.appendChild(list);
    }

    body.appendChild(block);
  }
}

function kindLabel(type) {
  return { read: '読む', trace: '追う', blank: '埋める', code: '書く' }[type] || '';
}

/* ============================================================
 * 4. 問題を開く
 * ========================================================== */

/** 「自由に書く」のはじめのコード */
const FREE_START = '# 好きなように書いてみてください\nprint("こんにちは")\n';

/** その問題の最初のコード（書きかけが無いときに開くもの） */
function originalCode(problem) {
  if (!problem) return '';
  if (problem.id === 'free') return FREE_START;
  return problem.type === 'code' ? (problem.template || '') : (problem.program || '');
}

/** ref から問題を探す */
function problemByRef(ref) {
  return findByRef(courses, ref);
}

/**
 * 模試の途中なら、やめてよいか確かめる
 * @returns {Promise<boolean>} やめた（または模試の途中ではない）なら true
 */
async function quitMock() {
  if (!mock) return true;
  const ok = await confirmDialog({
    title: '模試をやめますか？',
    message: 'ここまでの答えは残りません。',
    okLabel: '中止',
  });
  if (!ok) return false;
  mock = null;
  $('mock-chip').style.display = 'none';
  renderNav();
  return true;
}

/**
 * 問題を開く
 * @param {string} ref 'kyotsu#bin-search'
 * @param {{explain?: boolean}} [options] explain: 解説を開いた状態で見せる（模試の結果から開くとき）
 */
async function openProblem(ref, options = {}) {
  const problem = problemByRef(ref);
  // 入力待ちのまま別の問題を開くときは、その実行を止めてから開く
  await stopWaitingRun();
  if (!problem || busyNotice()) return;
  // 模試の途中で一覧の問題を押したら、黙って模試に混ぜずに、やめるか確かめる
  if (mock && !(await quitMock())) return;

  current = problem;
  answered = false;
  picks = {};
  wrongInRow = 0;
  exitStepMode();

  // 書きかけがあれば、それを開く
  const original = originalCode(problem);
  const draft = getDraft(ref);
  const stale = draft !== null && draft !== original && isDraftStale(ref, original);
  // 開くための書き換えでは保存しない。古い書きかけは、手を入れるまで消さずに残す
  loadingProblem = true;
  try {
    editorPy.setValue(draft !== null ? draft : original);
    // 別の問題を開いたら、前の問題のコードには「元に戻す」で戻らないようにする
    editorPy.clearHistory();
    if (stale) {
      // 問題が作り直されていたら、新しい最初のコードを開く。
      // 前の書きかけは「元に戻す」で取り出せる（ここで書きはじめるまでは、記録にも残っている）
      editorPy.setValue(original);
      toast('この問題は新しくなりました。前の書きかけは「元に戻す」で戻せます。', 5200);
    }
  } finally {
    loadingProblem = false;
  }

  // 共通テスト対策は、試験と同じ見た目（表記）から見せる
  tabs.select(problem.view === 'ktph' ? 'ktph' : 'python');

  // 狭い画面では一覧が第一画面を占めてしまうので、開いたら閉じる
  if (window.matchMedia('(max-width: 1000px)').matches && nav) nav.toggle(false);

  renderProblem(problem);
  if (options.explain) revealExplanation();
  renderNav();
  rememberLast(ref);
  if (!mock) history.replaceState(null, '', `#${ref}`);
  syncViews.flush ? syncViews.flush() : syncViews();
  syncViews();
}

/** 問題の中身を画面に出す */
function renderProblem(problem) {
  $('problem-title').textContent = problem.title || '';

  const kind = $('problem-kind');
  kind.textContent = kindLabel(problem.type);
  kind.style.display = problem.type ? '' : 'none';

  const level = $('problem-level');
  const difficulty = Math.max(1, Math.min(5, problem.difficulty || 1));
  level.innerHTML = `難しさ ${difficulty}<span class="of"> / 5</span>`;
  level.style.display = problem.difficulty ? '' : 'none';

  $('current-label').textContent = mock
    ? `模試 ${mock.index + 1} / ${mock.entries.length}`
    : (problem.title || 'レッスン');

  // 共通テスト表記のきまりを、その課だけ出す
  const note = $('ktph-note');
  const courseNote = courses[problem.courseId] && courses[problem.courseId].note;
  if (problem.view === 'ktph' && courseNote) {
    note.textContent = courseNote;
    note.style.display = '';
  } else {
    note.style.display = 'none';
  }

  $('problem-text').innerHTML = toSafeHtml(problem.description || '');
  renderAnswerControls(problem);
}

function renderAnswerControls(problem) {
  tracePractice = editedTrace() ? { prediction: '' } : null;
  showNote('check-result', 'ok', '');

  renderAnswerArea(problem);

  // ヒントと解説（模試の間は出さない）
  renderHints(tracePractice ? {} : problem);

  // 解説は答えを言ってしまうので、読む課のほかは、正解したか 2 回間違えたあとに出す
  const explainBox = $('explain-box');
  explainBox.style.display = !mock && problem.explanation && problem.type === 'read' ? '' : 'none';
  explainBox.open = false;
  $('explain-text').innerHTML = tracePractice ? '' : toSafeHtml(problem.explanation || '');

  showAiControls();
  $('explanation').textContent = '';
  $('review').textContent = '';

  // ボタンの見せ方
  $('check-btn').style.display = problem.type === 'read' || problem.courseId === 'free' ? 'none' : '';
  if (mock) { setIconLabel($('check-btn'), 'next', '記録して次へ'); }
  else if (tracePractice) { setIconLabel($('check-btn'), 'check', '予想を決める'); }
  else { setIconLabel($('check-btn'), 'check', '答え合わせ'); }
  // 模試では、分からない問題を飛ばせる（間違いとして数える）
  $('skip-btn').style.display = mock && problem.type !== 'read' ? '' : 'none';
  updateRunAvailability();

  let guide = '「実行」で動かせます';
  if (problem.type === 'trace') {
    guide = 'まず予想を答えて「答え合わせ」。そのあと「ステップ実行」で確かめられます。';
    if (mock) guide = '予想を入力して「記録して次へ」を押してください。';
    if (tracePractice) guide = PRACTICE_GUIDE;
  }
  $('output').textContent = guide;
  $('runtime-input-container').style.display = 'none';
}

/**
 * ヒントを出す
 *
 * ヒントは 1 つずつ出す。はじめから全部見せると、
 * 「少しだけ助けがほしい人」にも答えに近いところまで見せてしまう。
 * 1 つ目は着眼点、2 つ目でやり方まで踏みこむ、という順に書いてある。
 */
function renderHints(problem) {
  const box = $('hint-box');
  const body = $('hint-text');
  const steps = Array.isArray(problem.hint) ? problem.hint
    : (problem.hint ? [problem.hint] : []);

  box.style.display = !mock && steps.length ? '' : 'none';
  box.open = false;
  body.innerHTML = '';
  if (!steps.length) return;

  let shown = 0;

  const more = document.createElement('button');
  more.className = 'btn btn-sm';
  more.type = 'button';

  const reveal = () => {
    const step = document.createElement('div');
    step.className = 'hint-step';
    if (steps.length > 1) {
      const mark = document.createElement('span');
      mark.className = 'lane';
      mark.textContent = String(shown + 1);
      step.appendChild(mark);
    }
    const text = document.createElement('div');
    text.innerHTML = toSafeHtml(steps[shown]);
    step.appendChild(text);
    body.insertBefore(step, more);
    shown += 1;

    if (shown >= steps.length) {
      more.remove();
    } else {
      more.textContent = `もう少し詳しく（あと ${steps.length - shown}）`;
    }
  };

  body.appendChild(more);
  more.addEventListener('click', reveal);
  reveal();
}

/** 型ごとの答え方を出す */
function renderAnswerArea(problem) {
  const area = $('answer-area');
  area.innerHTML = '';

  if (problem.type === 'read') {
    if (Array.isArray(problem.tasks) && problem.tasks.length) {
      const title = document.createElement('p');
      title.className = 'answer-question';
      title.textContent = 'やってみよう';
      const list = document.createElement('ul');
      list.className = 'task-list';
      for (const task of problem.tasks) {
        const li = document.createElement('li');
        li.textContent = task;
        list.appendChild(li);
      }
      area.append(title, list);
    }
    return;
  }

  if (problem.type === 'trace') {
    const question = document.createElement('p');
    question.className = 'answer-question';
    question.textContent = problem.question || '答えを書きなさい。';
    if (tracePractice) {
      const check = problem.check;
      const target = check?.kind === 'variable' ? `${check.name} の最後の値`
        : check?.kind === 'lastLine' ? '最後の出力' : '出力';
      question.textContent = `書き換えたコードの${target}を予想しよう（採点なし）`;
    }
    area.appendChild(question);

    if (!tracePractice && Array.isArray(problem.choices)) {
      const list = document.createElement('div');
      list.className = 'choice-list';
      // 見せる順は混ぜるが、選んだ値はもとの番号のまま（答え合わせは answerIndex と見比べる）
      choiceOrder(problem.choices.length, problemRef(problem)).forEach((index) => {
        const choice = problem.choices[index];
        const label = document.createElement('label');
        label.className = 'choice-item';
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'trace-choice';
        radio.value = String(index);
        radio.addEventListener('change', () => { picks.choice = index; });
        const code = document.createElement('code');
        code.textContent = choice;
        label.append(radio, code);
        list.appendChild(label);
      });
      area.appendChild(list);
    } else {
      const row = document.createElement('div');
      row.className = 'answer-row';
      const input = document.createElement('input');
      input.type = 'text';
      input.id = 'trace-answer';
      input.placeholder = tracePractice ? '予想を書く' : '答えを書く';
      if (tracePractice) input.addEventListener('input', () => {
        tracePractice.prediction = '';
        answered = false;
        showNote('check-result', 'ok', '');
        showAiControls();
        updateRunAvailability();
      });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) checkCurrent(); });
      row.appendChild(input);
      area.appendChild(row);
    }
    return;
  }

  if (problem.type === 'blank') {
    const question = document.createElement('p');
    question.className = 'answer-question';
    question.textContent = '空欄に入るものを選びなさい。';
    area.appendChild(question);

    for (const blank of problem.blanks || []) {
      const row = document.createElement('div');
      row.className = 'blank-row';

      const key = document.createElement('span');
      key.className = 'blank-key';
      key.textContent = `【${blank.key}】`;

      const select = document.createElement('select');
      select.dataset.key = blank.key;
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = '選んでください';
      select.appendChild(empty);
      // 見せる順は混ぜるが、option の値はもとの番号のまま（gradeBlanks は answer と見比べる）
      choiceOrder(blank.choices.length, `${problemRef(problem)}#${blank.key}`).forEach((index) => {
        const choice = blank.choices[index];
        const option = document.createElement('option');
        option.value = String(index);
        // 共通テスト対策では、プログラムと同じ表記で選択肢を見せる（// ではなく ÷ など）
        option.textContent = problem.courseId === 'kyotsu' ? toKtphFragment(choice) : choice;
        select.appendChild(option);
      });
      select.addEventListener('change', () => {
        picks[blank.key] = select.value === '' ? undefined : Number(select.value);
      });

      const judge = document.createElement('span');
      judge.className = 'judge';
      judge.dataset.key = blank.key;

      row.append(key, select, judge);
      area.appendChild(row);
    }

    const apply = document.createElement('button');
    apply.className = 'btn btn-sm';
    apply.textContent = '空欄をエディタへ';
    apply.addEventListener('click', () => {
      editorPy.setValue(fillBlanks(problem.program, problem.blanks, picks));
      syncViews();
      toast('選んだもので埋めました');
    });
    area.appendChild(apply);
    return;
  }

  if (problem.type === 'code' && Array.isArray(problem.tests) && problem.tests.length) {
    const question = document.createElement('p');
    question.className = 'answer-question';
    question.textContent = `${problem.tests.length} つの入力で確かめます。`;
    area.appendChild(question);
  }
}

/**
 * trace は答えるまで実行できない（先に予想してもらう）。
 * 模試では trace と blank は実行できない（実行すれば答えが見えてしまう）
 */
function updateRunAvailability() {
  const guarded = current && (current.type === 'trace' || (mock && current.type === 'blank'));
  const locked = Boolean(guarded) && (mock || !answered);
  const title = running ? '実行が終わるまでお待ちください'
    : (locked ? (mock ? '模試の間、この問題は実行できません' : 'まず答えを書いてから実行できます') : '');
  for (const id of ['run-btn', 'step-btn']) {
    const button = $(id);
    button.disabled = (running && !inputState.waiting) || locked || !pyodide;
    button.title = title || button.dataset.hint || '';
  }
  $('check-btn').disabled = running;
  if ($('trace-answer')) $('trace-answer').readOnly = running;
}

/**
 * 入力待ちの実行を止め、終わるのを待つ（入力欄が出たまま残り、ほかの操作ができなくなるのを防ぐ）
 * 入力待ちでなければ何もしない
 */
async function stopWaitingRun() {
  if (!inputState.waiting) return;
  runCancelled = true;
  const reject = inputState.reject;
  inputState.waiting = false;
  inputState.resolve = null;
  inputState.reject = null;
  $('runtime-input-container').style.display = 'none';
  $('runtime-input').value = '';
  if (reject) reject(new Error('入力を待たずに止めました'));
  if (currentRun) await currentRun.catch(() => {});
}

/** 実行中（入力待ちを含む）なら知らせて true を返す。途中で問題を替えると、入力が迷子になる */
function busyNotice() {
  if (!running) return false;
  if (inputState.waiting) {
    toast('プログラムが入力を待っています。下の入力欄に打ちこんで Enter を押すと続きます。', 4200);
    $('runtime-input').focus();
  } else {
    toast('今実行中です。終わるまでお待ちください。');
  }
  return true;
}

/* ============================================================
 * 5. 実行
 * ========================================================== */

/** 実行に使うコード（穴埋めは選んだもので埋める） */
function codeToRun() {
  if (current && current.type === 'blank') {
    const filled = fillBlanks(current.program, current.blanks, picks);
    // 埋めていない空欄が残っていたら、エディタの中身をそのまま使う
    return filled.includes('【') ? currentCode() : filled;
  }
  return currentCode();
}

async function runCurrent() {
  // 入力待ちのときに押されたら、前の実行を止めてから始め直す
  await stopWaitingRun();
  if (!pyodide || !current || busyNotice()) return;
  currentRun = runCurrentOnce();
  await currentRun;
}

async function runCurrentOnce() {
  exitStepMode();
  markStepLines(editorPy, {}, { scroll: false });
  lessonInputs.length = 0;
  const revision = editRevision;
  if (tracePractice) showNote('check-result', 'ok', '');

  if (current.type === 'blank') {
    const missing = (current.blanks || []).filter(b => picks[b.key] === undefined).map(b => b.key);
    if (missing.length) {
      showNote('check-result', 'warn', `【${missing.join('】【')}】を選んでから実行してください。`);
      return;
    }
  }

  const code = codeToRun();
  if (!code.trim()) {
    $('output').textContent = '実行するコードがありません。';
    return;
  }

  // 実行の間に問題が替わっても、動かした問題で判定する
  const problem = current;
  running = true;
  runCancelled = false;
  updateRunAvailability();
  $('output').textContent = '';
  if (matchMedia('(max-width: 1000px)').matches) $('panel-output').scrollIntoView({ block: 'nearest' });
  showFix(null);

  try {
    const ask = createInteractiveInput({
      outputEl: $('output'),
      containerEl: $('runtime-input-container'),
      inputEl: $('runtime-input'),
      labelEl: $('runtime-input-label'),
    }, inputState);
    // 入力を待つあいだは「実行」「ステップ実行」を押せるようにする（答えずにやり直したいこともある）
    const handler = current.input
      ? createScriptedInput(inputLines(current.input))
      : (prompt) => { const answer = ask(prompt); updateRunAvailability(); return answer; };

    const capture = current.check && current.check.kind === 'variable' && current.check.name
      ? [current.check.name] : null;

    const result = await runProgram(pyodide, {
      code,
      prelude: current.prelude || null,
      inputHandler: handler,
      element: $('output'),
      capture,
    });

    if (revision !== editRevision) return;
    if (runCancelled) {
      $('output').append('\n（入力を待たずに、実行を止めました）');
      return;
    }
    if (result.error) {
      showRunError(editorPy, $('output'), result.error, code);
      if (problem === current && currentCode() === code) showFix(suggestFix(code, result.error), applyFix, result.error);
    } else if (!$('output').textContent) {
      $('output').textContent = '(出力なし)';
    }

    if (capture && result.variables[capture[0]] !== undefined) {
      $('output').append(`\n\n実行のあと ${capture[0]} = ${result.variables[capture[0]]}`);
    }
    if (!result.error) comparePrediction(result.output, capture ? result.variables[capture[0]] : null);

    // 読むだけの課は、動かしたら終わり
    if (problem === current && problem.type === 'read' && !result.error) {
      const ok = !problem.expectedOutput || sameOutput(result.output, problem.expectedOutput);
      if (ok) {
        markSolved(problemRef(problem));
        renderNav();
        showNote('check-result', 'ok', '動かせました。次に進んでください。');
      }
    }
  } catch (e) {
    if (revision !== editRevision) return;
    if (runCancelled) {
      $('output').append('\n（入力を待たずに、実行を止めました）');
    } else {
      console.error('実行エラー:', e);
      $('output').append('\nエラー: ' + e.message);
    }
  } finally {
    // 入力待ちを中止してから、古いコードの finally 節が出力することもある。
    if (revision !== editRevision) $('output').textContent = tracePractice ? PRACTICE_GUIDE : '';
    running = false;
    $('runtime-input-container').style.display = 'none';
    inputState.waiting = false;
    inputState.resolve = null;
    inputState.reject = null;
    updateRunAvailability();
  }
}

/* ============================================================
 * 6. 答え合わせ
 * ========================================================== */

/** 選択肢の中身を、画面に見せている書き方にそろえる（共通テスト対策は ÷ などの表記） */
function choiceText(problem, choice) {
  return problem.courseId === 'kyotsu' ? toKtphFragment(choice) : String(choice ?? '');
}

/** 穴埋めの選び方を「【ア】x　【イ】y」の文にする（正解の表示と、模試の結果に使う） */
function describePicks(problem, chosen) {
  return (problem.blanks || []).map((blank) => {
    const pick = chosen ? chosen[blank.key] : undefined;
    const text = pick === undefined || pick === null || pick === ''
      ? '（選んでいない）' : choiceText(problem, blank.choices[Number(pick)]);
    return `【${blank.key}】${text}`;
  }).join('　');
}

async function checkCurrent() {
  if (!current || current.type === 'read' || busyNotice()) return;
  const ref = problemRef(current);

  if (current.type === 'trace') {
    const choices = !tracePractice && Array.isArray(current.choices);
    const given = choices
      ? picks.choice
      : ($('trace-answer') ? $('trace-answer').value : '');
    if (given === undefined || normalizeAnswer(given) === '') {
      showNote('check-result', 'warn', '答えを書いてから押してください。');
      return;
    }
    answered = true;
    showAiControls();
    updateRunAvailability();
    if (!mock && !step.active) $('output').textContent = '「ステップ実行」で、どの行で値が変わったか確かめましょう。';

    if (tracePractice) {
      tracePractice.prediction = given;
      showNote('check-result', 'ok', '');
      if (step.active) showStep(step.index);
      return;
    }
    const result = gradeTrace(current, given);
    finishAnswer(ref, result.ok,
      result.ok ? '正解です。' :
        'もう一度考えてみましょう。「ステップ実行」で変数と出力を追えます。',
      { given: choices ? String(current.choices[given] ?? '') : String(given), expected: result.expected });
    return;
  }

  if (current.type === 'blank') {
    const result = gradeBlanks(current, picks);
    if (result.unanswered.length) {
      showNote('check-result', 'warn', `【${result.unanswered.join('】【')}】を選んでください。`);
      return;
    }
    for (const [key, ok] of Object.entries(result.perBlank)) {
      const judge = document.querySelector(`.judge[data-key="${key}"]`);
      if (judge) judge.innerHTML = mock ? '' : iconHtml(ok ? 'check' : 'cross');
    }
    finishAnswer(ref, result.ok, result.ok
      ? '正解です。'
      : '✕ のところを選び直してください。「実行」で埋めたプログラムを動かすと、どこが違うか分かります。',
    { given: describePicks(current, picks), expected: describePicks(current, correctPicks(current)) });
    return;
  }

  // code: テストをまとめて走らせる
  const revision = editRevision;
  if (!pyodide) { toast('Python を準備しています。少し待ってから、もう一度押してください。'); return; }
  running = true;
  updateRunAvailability();
  showNote('check-result', 'ok', '確かめています…');

  try {
    const results = await runTests(pyodide, {
      code: currentCode(),
      prelude: current.prelude || null,
      tests: current.tests || [],
    });
    if (revision !== editRevision) return;
    const summary = gradeTests(results);

    if (mock) {
      finishAnswer(ref, summary.ok, '', {
        given: `${summary.total} 個のテストのうち ${summary.passed} 個が通った`,
        expected: 'すべてのテストが通る',
      });
      return;
    }

    const rows = results.map((row, index) => `
      <tr class="${row.ok ? '' : 'is-ng'}">
        <td>${index + 1}</td>
        <td class="mono">${escapeHtml(row.input || '(なし)')}</td>
        <td class="mono">${escapeHtml(row.expected)}</td>
        <td class="mono">${escapeHtml(row.error ? row.error.type + ': ' + row.error.message : row.actual)}</td>
        <td>${iconHtml(row.ok ? 'check' : 'cross')}</td>
      </tr>`).join('');

    showNote('check-result', summary.ok ? 'ok' : 'bad', `
      <p><strong>${summary.ok ? '全部通りました。' : `${summary.passed} / ${summary.total} 通りました`}</strong></p>
      <table class="test-table">
        <tr><th>#</th><th>入力</th><th>期待</th><th>実際</th><th>判定</th></tr>
        ${rows}
      </table>`);

    finishAnswer(ref, summary.ok, null);
  } finally {
    running = false;
    updateRunAvailability();
  }
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

/** 解説を出して開く（正解したとき・2 回間違えたとき・模試の結果から開いたとき） */
function revealExplanation() {
  if (!current || !current.explanation) return;
  const box = $('explain-box');
  box.style.display = '';
  box.open = true;
}

/** 答え合わせの知らせの下に、短い一文を足す */
function addToNote(text, className = 'muted') {
  const box = $('check-result').querySelector('.note');
  if (!box) return;
  const line = document.createElement('p');
  line.className = className;
  line.style.margin = 'var(--sp-1) 0 0';
  line.textContent = text;
  box.appendChild(line);
}

/**
 * 答え合わせのあとの共通の処理
 * @param {string} ref
 * @param {boolean} ok
 * @param {string|null} message
 * @param {{given?: string, expected?: string}} [detail] 何と答えたかと正解（模試の結果と、正解の表示に使う）
 */
function finishAnswer(ref, ok, message, detail = {}) {
  // 1 回目の正誤も残す（「要復習」のしぼりこみに使う）
  markTried(ref, ok);
  if (ok) markSolved(ref);
  renderNav();

  if (mock) {
    mock.outcomes[ref] = { ok, given: detail.given ?? '', expected: detail.expected ?? '' };
    nextMockProblem();
    return;
  }

  if (message !== null) showNote('check-result', ok ? 'ok' : 'bad', message);
  if (ok) revealExplanation();

  // 2 回続けて間違えたら、ヒントを開いてあげる（一人で抱え込まないように）
  wrongInRow = ok ? 0 : wrongInRow + 1;
  const hintBox = $('hint-box');
  if (wrongInRow >= 2 && hintBox.style.display !== 'none' && !hintBox.open) {
    hintBox.open = true;
    addToNote('下の「ヒント」を開きました。1 つずつ読んでください。');
    hintBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  // 先にヒントで考え直せるよう、解答や解説を読むタイミングは本人が選ぶ。
  if (!ok && wrongInRow >= 2) {
    if ((current.type === 'trace' || current.type === 'blank') && detail.expected) {
      const answer = document.createElement('details');
      answer.className = 'answer-reveal';
      const title = document.createElement('summary');
      title.textContent = '解答を見る';
      answer.append(title, detail.expected);
      $('check-result').appendChild(answer);
    }
    if (current.explanation) $('explain-box').style.display = '';
  }

  // 正解したら、その場から次へ進めるようにする（上のボタンを探させない）
  if (ok && !mock) {
    const box = $('check-result').querySelector('.note');
    const next = nextRef();
    if (box && next) {
      const button = document.createElement('button');
      button.className = 'btn btn-sm btn-mark';
      button.style.marginTop = 'var(--sp-2)';
      button.textContent = '次の問題 ›';
      button.addEventListener('click', () => openProblem(next));
      box.appendChild(button);
    }
  }
  // 作り直す前の書きかけが残っていたら、手を入れていないまま確かめても消さない
  const original = originalCode(current);
  if (!(currentCode() === original && isDraftStale(ref, original))) saveDraft(ref, currentCode(), original);
}

/**
 * 「global x を書き入れる」が押されたときの動き
 *
 * 学習者のコードに、その 1 行を実際に足す。
 * @param {string} code 直したコード
 * @param {number} line 足した行
 */
function applyFix(code, line) {
  editorPy.setValue(code);
  editorPy.setCursor({ line: line - 1, ch: editorPy.getLine(line - 1).length });
  editorPy.focus();
  toast('コードを直しました。もう一度「実行」を押してください', 3600);
}

/* ============================================================
 * 7. ステップ実行
 * ========================================================== */

async function startStepMode() {
  await stopWaitingRun();
  if (busyNotice()) return;
  if (!pyodide || !current) return;
  const code = codeToRun();
  if (!code.trim()) return;

  $('output').textContent = '実行のようすを記録しています…';
  if (tracePractice) showNote('check-result', 'ok', '');
  const problem = current;
  running = true;
  updateRunAvailability();
  try {
    const trace = await recordLessonTrace(pyodide, problem, code, lessonInputs);
    // 記録の間に問題が替わったら、古い記録は見せない
    if (problem !== current) return;
    if (!trace.steps.length) {
      $('output').textContent = '';
      if (trace.syntax) showRunError(editorPy, $('output'), trace.syntax, code);
      else $('output').textContent = trace.error || '記録できる処理がありませんでした。';
      return;
    }
    step.list = trace.steps;
    step.index = 0;
    step.active = true;
    showFix(null);
    if (pyScope) pyScope.pause(true);
    step.error = trace.error;
    step.inputSpans = trace.input_spans || [];
    step.truncated = trace.truncated;

    document.body.classList.add('step-mode');
    resetTraceFlow();
    $('step-panel').style.display = '';
    $('output-body').scrollTop = 0;
    $('step-slider').max = String(trace.steps.length - 1);
    showStep(0);
    $('step-next').focus({ preventScroll: true });
    if (matchMedia('(max-width: 1000px)').matches) $('panel-output').scrollIntoView({ block: 'end' });
  } catch (e) {
    $('output').textContent = 'ステップ実行に失敗しました: ' + e.message;
  } finally {
    running = false;
    updateRunAvailability();
  }
}

/* ------------------------------------------------------------
 * 並べて結ぶ（THESIS：同じ 1 本のプログラムを、同じ行番号で結ぶ）
 *
 * エディタは 1 つずつしか無いので、並べるときは stage の箱ごと
 * 左右の枠に移し、離れるときは元の場所へ戻す。
 * ---------------------------------------------------------- */

/** 並べる／戻す */
function layoutPair(on) {
  const body = $('program-body');
  const py = $('stage-python');
  const kt = $('stage-ktph');
  if (!body || !py || !kt) return;

  if (on) {
    $('pair-left').appendChild(py);
    $('pair-right').appendChild(kt);
    py.classList.add('is-shown');
    kt.classList.add('is-shown');
  } else if (py.parentElement !== body) {
    body.insertBefore(kt, body.firstChild);
    body.insertBefore(py, kt.nextSibling);
  }
}

/**
 * 左右の同じ行を朱の 1 本でつなぐ。
 * 2 つのエディタは同じ行の高さなので、上からの距離も必ず一致する。
 * @param {number} [line] 1 から数えた行。省くと線を消す
 */
function drawPairMark(line = step.active ? (step.list[step.index] || {}).line : 0) {
  const rail = $('pair-rail');
  const mark = $('pair-mark');
  if (!rail || !mark || !editorPy) return;

  // 罫の間隔を、実際の行の高さから取る（書体が変わっても崩れない）
  const height = editorPy.defaultTextHeight();
  const top = editorPy.charCoords({ line: 0, ch: 0 }, 'local').top;
  // まだ並べ替えた直後で寸法が出ていないことがある。次の描画で測り直す
  if (height <= 2) {
    requestAnimationFrame(() => drawPairMark(line));
    return;
  }
  rail.style.setProperty('--pair-line', `${height}px`);
  rail.style.setProperty('--pair-top', `${top}px`);

  if (!line || line < 1 || line > editorPy.lineCount()) {
    mark.hidden = true;
    return;
  }
  const y = editorPy.charCoords({ line: line - 1, ch: 0 }, 'local').top
    - editorPy.getScrollInfo().top + height / 2;
  mark.hidden = false;
  mark.style.top = `${Math.round(y)}px`;
}

function showStep(index) {
  if (!step.active) return;
  step.index = Math.max(0, Math.min(index, step.list.length - 1));
  const state = step.list[step.index];

  $('step-slider').value = String(step.index);
  $('step-label').textContent = `${step.index + 1} / ${step.list.length}`;
  $('step-first').disabled = step.index === 0;
  $('step-prev').disabled = step.index === 0;
  $('step-next').disabled = step.index === step.list.length - 1;

  const info = describeStep(step.list, step.index, { error: step.error, truncated: step.truncated });
  if (tracePractice?.prediction) {
    if (info.nextKind === 'end') comparePrediction(state.printed ?? state.output, state.vars[current.check?.name]?.repr);
    else showNote('check-result', 'ok', '');
  }
  step.next = info.focusLine;
  const lineText = info.focusLine ? editorPy.getLine(info.focusLine - 1) || '' : '';
  info.pythonLine = lineText;
  const note = explainLine(step.list, step.index, info, n => editorPy.getLine(n - 1));
  const after = step.index === step.list.length - 1 && step.error ? `\n${traceErrorText(step.error)}` : '';
  renderStepOutput($('output'), state.output || '', info.newOutput, { after, inputSpans: step.inputSpans });
  // 文に引くコードは、今見ている方（共通テスト表記か Python か）にそろえる
  const showingKtph = tabs.current() === 'ktph' && editorKtph;
  renderStepCaption($('step-caption'), info, (n) => (showingKtph
    ? (editorKtph.getLine(n - 1) || '').replace(/^[\s｜⎿]+/, '')
    : editorPy.getLine(n - 1) || ''), note);

  // コードと表記の両方に、同じ 2 つの行の印をつける（表記の行は Python と 1 対 1）
  const doneLine = info.doneKind === 'call' ? null : info.done;
  const marks = { done: doneLine, next: info.next, fault: info.faultVars && info.done };
  markStepLines(editorPy, marks);
  markStepLines(editorKtph, marks);
  if (tabs.current() === 'flow') highlightFlowLine($('flowchart'), flowLines, info.focusLine);
  drawPairMark(info.focusLine);
  const trail = variableHistory(step.list, step.index);
  if (info.nextKind === 'end') trail.onJump = showStep;
  renderVariables($('step-vars'), state.vars, info.baseVars, namesInLine(lineText), trail);
  // 今実行した行の後ろに、その行がしたことを書く（表記の方にも同じ注釈）
  $('output').scrollTop = $('output').scrollHeight;
  annotateStep(editorPy, info.done, note);
  annotateStep(editorKtph, info.done, note);
  showBlockAt(editorPy, info.next || info.done, { busyLine: info.done });
}

function exitStepMode() {
  document.body.classList.remove('step-mode');
  if (step.active) {
    finishStepOutput($('output'), step);
    step.active = false;
    resetTraceFlow();
  }
  step.list = [];
  $('step-panel').style.display = 'none';
  $('step-slider').value = '0';
  $('step-label').textContent = '';
  $('step-vars').replaceChildren();
  markStepLines(editorPy, {}, { scroll: false });
  markStepLines(editorKtph, {}, { scroll: false });
  annotateStep(editorPy, null);
  annotateStep(editorKtph, null);
  if (pyScope) pyScope.pause(false);
  if ($('step-caption')) $('step-caption').replaceChildren();
  drawPairMark(0);
}

/* ============================================================
 * 8. 模試
 * ========================================================== */

function startMock(setId) {
  const set = mockSets.find(s => s.id === setId);
  if (!set || busyNotice()) return;

  const best = bestMock(setId);
  showMockIntro(set, best);
}

function showMockIntro(set, best) {
  mock = null;
  $('mock-chip').style.display = 'none';
  $('problem-title').textContent = set.title;
  $('problem-kind').style.display = 'none';
  $('problem-level').style.display = 'none';
  $('ktph-note').style.display = 'none';
  $('problem-text').innerHTML = toSafeHtml(
    `${set.summary}\n\n問題は ${set.entries.length} 問です。制限時間はありません。\n\n`
    + '途中では正誤を見せません。すべて答えたあとに点数と解説が出ます。'
    + (best ? `\n\n前回までの最高点は ${best.score} / ${best.total} 点です。` : ''));

  const area = $('answer-area');
  area.innerHTML = '';
  const start = document.createElement('button');
  start.className = 'btn btn-primary';
  setIconLabel(start, 'run', '始める');
  start.addEventListener('click', () => beginMock(set));
  area.appendChild(start);

  showNote('check-result', 'ok', '');
  $('check-btn').style.display = 'none';
  $('skip-btn').style.display = 'none';
  for (const id of ['hint-box', 'explain-box', 'ai-box', 'chat-box']) $(id).style.display = 'none';
}

function beginMock(set) {
  if (busyNotice()) return;
  mock = { set, entries: set.entries, index: 0, outcomes: {} };
  $('mock-chip').style.display = '';
  openMockProblem();
}

function openMockProblem() {
  const entry = mock.entries[mock.index];
  current = entry.problem;
  answered = false;
  picks = {};
  exitStepMode();

  editorPy.setValue(current.type === 'code' ? (current.template || '') : (current.program || ''));
  // 別の問題を開いたら、前の問題のコードには「元に戻す」で戻らないようにする
  editorPy.clearHistory();
  tabs.select(current.view === 'ktph' ? 'ktph' : 'python');
  renderProblem(current);
  syncViews();
}

/** 模試で、今の問題を飛ばす（間違いとして数える） */
function skipMockProblem() {
  if (!mock || !current || busyNotice()) return;
  const ref = problemRef(current);
  // 飛ばした問題も「1 回目で間違えた」として要復習に入れる
  markTried(ref, false);
  mock.outcomes[ref] = { ok: false, given: '（飛ばした）', expected: mockExpected(current) };
  nextMockProblem();
}

/** 飛ばした問題の正解の書き方 */
function mockExpected(problem) {
  if (problem.type === 'blank') return describePicks(problem, correctPicks(problem));
  if (problem.type === 'trace') return gradeTrace(problem, '').expected;
  return 'すべてのテストが通る';
}

function nextMockProblem() {
  mock.index += 1;
  if (mock.index >= mock.entries.length) { finishMock(); return; }
  openMockProblem();
}

function finishMock() {
  const set = { problems: mock.entries.map(e => ({ ref: e.ref, points: e.points })) };
  const result = scoreMock(set, mock.outcomes);
  recordMock(mock.set.id, result);

  // 何と答えて、正解は何だったかを並べる（どこで間違えたかを、その場で見直せるように）
  const rows = result.rows.map((row) => {
    const problem = problemByRef(row.ref);
    return `<tr>
      <td>${escapeHtml(problem ? problem.title : row.ref)}</td>
      <td>${row.points} 点</td>
      <td>${iconHtml(row.ok ? 'check' : 'cross')}</td>
      <td class="mono">${escapeHtml(row.given ?? '')}</td>
      <td class="mono">${escapeHtml(row.expected ?? '')}</td>
      <td><button class="btn btn-sm" data-open="${escapeHtml(row.ref)}">解説を見る</button></td>
    </tr>`;
  }).join('');

  const setId = mock.set.id;
  mock = null;
  $('mock-chip').style.display = 'none';

  $('problem-title').textContent = '結果';
  $('problem-kind').style.display = 'none';
  $('problem-level').style.display = 'none';
  $('ktph-note').style.display = 'none';
  $('problem-text').innerHTML =
    `<p class="mock-score">${result.score} / ${result.total} 点</p>` +
    '<table class="mock-table"><tr><th>問題</th><th>配点</th><th>正誤</th><th>あなたの答え</th><th>正解</th><th></th></tr>'
    + `${rows}</table>`;

  $('problem-text').querySelectorAll('[data-open]').forEach((button) => {
    button.addEventListener('click', () => openProblem(button.dataset.open, { explain: true }));
  });

  $('answer-area').innerHTML = '';
  $('check-btn').style.display = 'none';
  $('skip-btn').style.display = 'none';
  showNote('check-result', result.score === result.total ? 'ok' : 'warn',
    result.score === result.total ? '全問正解です。' : '間違えた問題の解説を読んでください。');
  renderNav();
  toast(`${setId} の結果を記録しました`);
}

/* ============================================================
 * 9. 前後の移動
 * ========================================================== */

/** すべての問題を、一覧の順に並べたもの */
function allRefs() {
  const refs = [];
  for (const entry of courseOrder) {
    if (entry.kind === 'mock') continue;
    for (const lesson of courses[entry.id].lessons || []) {
      for (const problem of lesson.problems) refs.push(problemRef(problem));
    }
  }
  return refs;
}

/** 次の問題の ref（無ければ null） */
function nextRef() {
  const refs = allRefs();
  const index = current ? refs.indexOf(problemRef(current)) : -1;
  return index >= 0 && index + 1 < refs.length ? refs[index + 1] : null;
}

function move(step) {
  if (mock) return;
  const refs = allRefs();
  const index = current ? refs.indexOf(problemRef(current)) : -1;
  const next = index + step;
  if (next < 0 || next >= refs.length) {
    toast(step > 0 ? 'ここが最後の問題です' : 'ここが最初の問題です');
    return;
  }
  openProblem(refs[next]);
}

/* ============================================================
 * 10. 立ち上げ
 * ========================================================== */

function setupRuntimeInput() {
  const send = () => {
    if (!inputState.waiting || !inputState.resolve) return;
    const input = $('runtime-input');
    const value = input.value;
    lessonInputs.push(value);
    input.value = '';
    $('runtime-input-container').style.display = 'none';
    inputState.waiting = false;
    appendTypedInput($('output'), value);
    const resolve = inputState.resolve;
    inputState.resolve = null;
    inputState.reject = null;
    resolve(value);
    updateRunAvailability();
  };
  $('runtime-input-submit').addEventListener('click', send);
  $('runtime-stop').addEventListener('click', stopWaitingRun);
  $('runtime-input').addEventListener('keypress', (e) => { if (e.key === 'Enter' && !e.isComposing) send(); });
}

function setupChat() {
  const send = async () => {
    const input = $('chat-input');
    const message = input.value.trim();
    if (!message) return;
    input.value = '';

    const box = $('chat-messages');
    const mine = document.createElement('p');
    mine.textContent = 'あなた: ' + message;
    box.appendChild(mine);

    const reply = document.createElement('p');
    reply.textContent = 'AI: …';
    box.appendChild(reply);

    try {
      reply.textContent = 'AI: ' + await ai.chatWithAI(message, {
        code: currentCode(), problem: current, free: false,
      });
    } catch (e) {
      reply.textContent = 'AI: ' + e.message;
    }
  };
  $('chat-send').addEventListener('click', send);
  $('chat-input').addEventListener('keypress', (e) => { if (e.key === 'Enter') send(); });
}

/** AI の欄は、キーが入っているときだけ出す（キーの無い生徒には、使えないボタンを見せない） */
function canUseAi() {
  return current && ai.hasApiKey() && !mock && (current.type !== 'trace' || answered);
}

function showAiControls() {
  const on = canUseAi();
  $('ai-box').style.display = on ? '' : 'none';
  $('chat-box').style.display = on ? '' : 'none';
  $('ai-fix-code').style.display = on ? '' : 'none';
}

function setupAiButtons() {
  // キーを保存・消去したら、AI の欄を出し入れしなおす
  $('save-api-key').addEventListener('click', () => setTimeout(showAiControls, 0));
  $('btn-explain').addEventListener('click', async () => {
    $('explanation').textContent = '聞いています…';
    $('explanation').textContent = await ai.explainProblem(current);
  });
  $('btn-review').addEventListener('click', async () => {
    $('review').textContent = '見てもらっています…';
    $('review').textContent = await ai.reviewCode(currentCode(), { problem: current, free: false });
  });
  $('ai-fix-code').addEventListener('click', async () => {
    const button = $('ai-fix-code');
    const problem = current;
    const revision = editRevision;
    const valid = () => current === problem && editRevision === revision && canUseAi();
    if (!valid()) return;
    button.disabled = true;
    try {
      const fixed = await ai.fixCode(currentCode(), { problem, free: problem.courseId === 'free' });
      if (!valid() || document.querySelector('dialog[open]')) {
        if (current === problem && !mock) toast('前のコードへの提案は取り消しました。今のコードはそのままです。');
        return;
      }
      if (!fixed) {
        showNote('check-result', 'warn', escapeHtml(ai.getLastAiError() || 'AI に直してもらえませんでした。'));
        return;
      }
      const ok = await confirmCodeReplacement(fixed);
      if (!ok || !valid()) return;
      editorPy.setValue(fixed);
      tabs.select('python');
      toast('修正案に置き換えました。「元に戻す」で戻せます。');
    } finally {
      button.disabled = false;
    }
  });
}

/**
 * 記録をファイルにして保存させる
 * @param {string} prefix ファイル名の頭
 */
function downloadProgress(prefix) {
  const blob = new Blob([exportProgress()], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `${prefix}-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function enterFreeCoding() {
  if (busyNotice()) return;
  // 模試の途中なら、黙って抜けない
  if (!(await quitMock())) return;
  exitStepMode();
  current = {
    id: 'free', courseId: 'free', type: 'code', title: '自由に書く',
    description: '好きなプログラムを書いて動かせます。答え合わせはありません。',
    view: 'python', tests: [],
  };
  answered = true;
  // 前に書いていたものがあれば、そこから続ける
  const draft = getDraft(problemRef(current));
  editorPy.setValue(draft !== null ? draft : FREE_START);
  // 別の問題を開いたら、前の問題のコードには「元に戻す」で戻らないようにする
  editorPy.clearHistory();
  tabs.select('python');
  renderProblem(current);
  renderNav();
  history.replaceState(null, '', '#free');
  syncViews();
}

async function init() {
  try {
    defineKtphMode(window.CodeMirror);
    editorPy = CodeMirror.fromTextArea($('code'), editorOptions('python', false));
    editorKtph = CodeMirror.fromTextArea($('code-ktph'), editorOptions('ktph', true));
    completion = new CodeCompletionEngine(editorPy, { useAI: false });
    makeEditorFriendly(editorPy, 'Python のコード');
    attachHalfWidth(editorPy);
    pyScope = attachBlockScope(editorPy);
    attachNameFix(editorPy);
    attachLineDrag(editorPy);
    attachIndentCheck(editorPy);
    attachSymbolBar(editorPy, $('code-symbols'));
    makeEditorFriendly(editorKtph, '共通テスト用プログラム表記（読むだけ）');
    addCodeZoom([editorPy, editorKtph], $('code-undo').parentElement);
    addOutputZoom($('output-body'), $('output-clear').parentElement);

    editorPy.on('change', () => {
      editRevision++;
      markStepLines(editorPy, {}, { scroll: false });
      lessonInputs.length = 0;
      showFix(null);
      // コードを書き換えたら、記録と合わなくなるのでステップ実行を終える
      if (step.active) exitStepMode();
      if (current && !loadingProblem) {
        if (current.type === 'trace' && !mock && $('answer-area').querySelector('input')) {
          answered = false;
          picks = {};
          wrongInRow = 0;
          // 提出用と練習用の切り替えだけ欄を作り直す。
          if (!tracePractice || !editedTrace()) renderAnswerControls(current);
          else {
            tracePractice.prediction = '';
            $('trace-answer').value = '';
            $('output').textContent = PRACTICE_GUIDE;
            showNote('check-result', 'ok', '');
            showAiControls();
            updateRunAvailability();
          }
        } else {
          $('output').replaceChildren();
          if (current.type === 'code' || current.type === 'read') showNote('check-result', 'ok', '');
        }
      }
      // 入力待ちのままコードを書き換えたら、古いコードの実行は止める（入力欄が出たまま残らないように）
      if (inputState.waiting) stopWaitingRun().then(() => toast('コードが変わったので、実行を止めました', 3000));
      syncViews();
      if (current && !mock && !loadingProblem) saveDraft(problemRef(current), editorPy.getValue(), originalCode(current));
    });

    tabs = initTabs({
      tabsId: 'program-tabs',
      initial: 'python',
      onChange: (stage) => {
        layoutPair(stage === 'pair');
        for (const name of ['ktph', 'python', 'flow', 'pair']) {
          $(`stage-${name}`).classList.toggle('is-shown', name === stage);
        }
        $('ktph-warning').style.display =
          (stage === 'ktph' || stage === 'pair') && $('ktph-warning').textContent ? '' : 'none';
        // 記号ボタンは Python のエディタに入れるので、Python が見えているときだけ出す
        $('code-symbols').style.display = stage === 'python' || stage === 'pair' ? '' : 'none';
        requestAnimationFrame(() => {
          if (stage === 'python' || stage === 'pair') editorPy.refresh();
          if (stage === 'ktph' || stage === 'pair') editorKtph.refresh();
          if (stage === 'pair') drawPairMark();
          if (stage === 'flow') syncViews();
          // ステップ実行中なら、文に引くコードと行の印を、今見ている方に合わせ直す
          if (step.active) {
            showStep(step.index);
            if (matchMedia('(max-width: 1000px)').matches) $('panel-output').scrollIntoView({ block: 'nearest' });
          }
        });
      },
    });

    nav = initSidebar({
      sidebarId: 'course-nav',
      toggleId: 'toggle-nav',
      storageKey: 'easycode_lessons_sidebar',
      // 広い画面では、どんな問題があるか見えた方がよいので開いておく。
      // 狭い画面では一覧だけで第一画面が埋まるので、閉じた状態から始める。
      defaultOpen: !window.matchMedia('(max-width: 1000px)').matches,
      onToggle: () => requestAnimationFrame(() => {
        editorPy.refresh();
        fitFlowchart($('flowchart'));
        drawPairMark();
      }),
    });

    initMaximize(() => requestAnimationFrame(() => {
      editorPy.refresh();
      editorKtph.refresh();
      fitFlowchart($('flowchart'));
    }));

    // レッスンを読む
    const index = await loadIndex();
    courseOrder = index.courses;
    for (const entry of index.courses) {
      if (entry.kind === 'mock') continue;
      courses[entry.id] = await loadCourse(entry, 'lessons/');
    }
    const mockEntry = index.courses.find(c => c.kind === 'mock');
    if (mockEntry) {
      const file = await fetch(`lessons/${mockEntry.file}`).then(r => r.json());
      mockSets = (file.sets || []).map(set => loadMockSet(set, courses));
    }

    renderNav();

    // ボタン
    $('run-btn').addEventListener('click', runCurrent);
    bindRunShortcut($('run-btn'));
    $('step-btn').addEventListener('click', startStepMode);
    $('check-btn').addEventListener('click', checkCurrent);
    $('skip-btn').addEventListener('click', skipMockProblem);
    $('prev-problem').addEventListener('click', () => move(-1));
    $('next-problem').addEventListener('click', () => move(1));
    $('free-coding').addEventListener('click', enterFreeCoding);
    $('output-clear').addEventListener('click', () => { $('output').textContent = ''; });
    // コードの「元に戻す」「やり直す」。ブロックの側には、もとからボタンがある
    const historyButton = (id, redo) => $(id).addEventListener('click', () => {
      const editor = editorPy;
      const left = editor.historySize()[redo ? 'redo' : 'undo'];
      if (!left) { toast(redo ? 'やり直せる変更はありません' : '戻せる変更はありません'); return; }
      if (redo) editor.redo(); else editor.undo();
      editor.focus();
    });
    historyButton('code-undo', false);
    historyButton('code-redo', true);
    $('code-restore').addEventListener('click', async () => {
      if (!current) return;
      const original = originalCode(current);
      if (currentCode() === original) { toast('いまは最初のコードのままです'); return; }
      const ok = await confirmDialog({
        title: '最初のコードに戻しますか？',
        message: '書きかけは消えますが、すぐなら「元に戻す」で取り出せます。',
        okLabel: '戻す',
      });
      if (!ok) return;
      editorPy.setValue(original);
      if (!mock) clearDraft(problemRef(current));
      editorPy.focus();
      toast('最初のコードに戻しました');
    });
    $('code-format').addEventListener('click', () => { applyTransform(formatCode); toast('インデントと空白を整えました'); });

    $('step-first').addEventListener('click', () => showStep(0));
    $('step-prev').addEventListener('click', () => showStep(step.index - 1));
    $('step-next').addEventListener('click', () => showStep(step.index + 1));
    $('step-slider').addEventListener('input', (e) => showStep(Number(e.target.value)));
    $('step-exit').addEventListener('click', exitStepMode);
    document.addEventListener('keydown', (e) => {
      if (!step.active) return;
      // ダイアログを開いているときは、ダイアログに任せる
      if (document.querySelector('dialog[open]')) return;
      // エディタの中の Esc は「Tab で外へ出る」準備に使うので、ステップ実行は終えない
      if (e.key === 'Escape') {
        if (!(e.target.closest && e.target.closest('.CodeMirror'))) exitStepMode();
        return;
      }
      // 字を打つ欄・スライダーにいるときは、矢印をその部品に任せる（二重に進まないように）
      if (e.target.closest && e.target.closest('input, textarea, select, .CodeMirror')) return;
      if (e.key === 'ArrowRight') { showStep(step.index + 1); e.preventDefault(); }
      if (e.key === 'ArrowLeft') { showStep(step.index - 1); e.preventDefault(); }
      if (e.key === 'Home') { showStep(0); e.preventDefault(); }
      if (e.key === 'End') { showStep(step.list.length - 1); e.preventDefault(); }
    });

    $('reset-progress').addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: '記録を消しますか？',
        message: '解けた印・模試の成績・書きかけのコードが、すべて消えます。'
          + '念のため、消す前に今の記録をファイルに書き出します（「ファイルから読み込む」で戻せます）。',
        okLabel: '記録をすべて消す',
      });
      if (!ok) return;
      // 押し間違えても取りもどせるように、消す前に控えを保存する
      downloadProgress('easycode-lessons-backup');
      clearProgress();
      // 開いている問題も、最初のコードに戻す（書きかけが消えたのと見た目をそろえる）
      if (current) { editorPy.setValue(originalCode(current)); editorPy.clearHistory(); }
      renderNav();
      toast('記録を消しました。消す前の記録は、ファイルに保存してあります', 4200);
    });

    addTextSizeControl($('display-settings'));
    addHalfWidthControl($('display-settings'));
    // つまずき解説へのリンク（「設定」の前に入れる）
    addTipsLinks($('course-nav'), $('display-settings').closest('details'));
    $('export-progress').addEventListener('click', () => {
      downloadProgress('easycode-lessons');
      toast('記録をファイルに書き出しました。別の端末の「ファイルから読み込む」で続けられます', 4200);
    });
    $('import-progress').addEventListener('click', () => $('import-progress-file').click());
    $('import-progress-file').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const { solved, drafts } = importProgress(await file.text());
        renderNav();
        toast(`記録を読み込みました（解けた印 ${solved} 個・書きかけ ${drafts} 個が増えました）`, 4200);
      } catch (error) {
        toast(error.message, 4200);
      }
    });

    setupRuntimeInput();
    setupChat();
    setupAiButtons();

    // 最初に開く問題を決める
    const fromHash = location.hash.slice(1);
    const first = allRefs()[0];
    const resume = !problemByRef(fromHash) && problemByRef(lastOpened()) ? lastOpened() : null;
    if (fromHash === 'free') await enterFreeCoding();
    else openProblem(problemByRef(fromHash) ? fromHash : (resume || first));
    // 前の時間のつづきから始めたことを伝える（どこから再開したか迷わないように）
    if (fromHash !== 'free' && resume && resume !== first) {
      toast(`前回のつづき「${problemByRef(resume).title || ''}」から始めます`, 3600);
    }

    // ページを開いたまま共有リンクを受け取ったときと、
    // ブラウザの「戻る」で URL だけ変わったときに、その問題へ移る
    window.addEventListener('hashchange', () => {
      const ref = location.hash.slice(1);
      if (ref === 'free' && !mock) { enterFreeCoding(); return; }
      if (!ref || mock) return;
      if (current && problemRef(current) === ref) return;
      if (!problemByRef(ref)) return;
      // 実行中で開けなかったら、URL を今の問題に戻す（読み直したときに食いちがわないように）
      if (running && current && !inputState.waiting) { busyNotice(); history.replaceState(null, '', `#${problemRef(current)}`); return; }
      openProblem(ref);
    });

    updateRunAvailability();
    $('loader').style.display = 'none';
  } catch (e) {
    console.error('レッスンモードの立ち上げに失敗:', e);
    $('loader').innerHTML =
      `<p>読み込みに失敗しました。<br>${escapeHtml(e.message)}</p>`;
    return;
  }

  // 問題は先に読めるようにして、Python は後ろで読み込む
  try {
    pyodide = await bootPython({ statusEl: $('output') });
    updateRunAvailability();
  } catch (e) {
    console.error('Python を読み込めませんでした:', e);
  }
}

window.addEventListener('DOMContentLoaded', init);
