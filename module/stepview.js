// module/stepview.js
// ステップ実行の見せ方（01 コーディングと 02 レッスンで同じものを使う）。
//
// 記録（stepper.js）は「これから実行する行」ごとに、その時点の変数と出力を持っている。
// 変数の変化は 1 つ前の行がしたことなので、画面では 2 つの行を分けて見せる。
//   ・いま実行した行 … 墨の罫（変数の「変わった」印は、この行のしわざ）
//   ・次に実行する行 … 朱の罫と薄い面
// さらに「3 行目を実行しました。s が 80 → 92」と、何が起きたかを 1 行の文で添える。

import { changedVariables, changedItems, namesInLine } from './stepper.js';
import { explainError } from './pyrun.js';

/**
 * 1 つのステップで起きたことをまとめる
 *
 * 記録は「これから実行する行」ごとなので、ふつうは 1 つ前の行がしたことを見せればよい。
 * ただし関数の出入りでは、行と変数の持ち主（どの関数の中か）が入れかわるので分けて考える。
 *   ・関数に入った … 1 つ前の行（呼び出した行）はまだ終わっていない。「呼び出しました」と見せる
 *   ・関数から戻った … 呼び出した行がここで終わった。変数は、呼び出した行のときと比べる
 *   ・return の記録 … その関数の最後。次に実行する行は無く、呼び出し元にもどる
 *   ・エラーで止まった … 最後に実行しかけた行で止まった
 * @param {object[]} steps 記録
 * @param {number} index 今のステップ
 * @param {object} [status] { error, truncated } 記録全体の終わりかた
 */
export function describeStep(steps, index, { error = null, truncated = false } = {}) {
  const current = steps[index] || {};
  const previous = index > 0 ? steps[index - 1] : null;
  const isEnd = current.event === 'end';
  // 例外の伝播で return が end の直前に記録された場合も、正常終了とは区別する。
  const atFault = error && (isEnd || (current.event === 'return' && steps[index + 1]?.event === 'end'));

  let doneKind = previous ? 'done' : null;
  let done = previous ? previous.line : null;
  let base = previous;      // 変数を比べる相手
  let callee = null;

  if (current.needsInput) {
    doneKind = 'input';
  } else if (atFault) {
    doneKind = 'error';
    done = steps.at(-1).line;
    base = current;
  } else if (previous && previous.event === 'return' && previous.func !== '<module>' && current.event === 'line') {
    // 関数から戻った。呼び出した行（同じ関数の中で、いちばん新しい行）がここで終わった
    doneKind = 'back';
    callee = previous.func;
    for (let i = index - 1; i >= 0; i--) {
      if (steps[i].func === current.func && steps[i].event === 'line') { done = steps[i].line; base = steps[i]; break; }
    }
  } else if (previous && previous.event === 'line' && current.event === 'line' && current.func !== previous.func) {
    // 関数に入った。呼び出した行はまだ終わっていない
    doneKind = 'call';
    callee = current.func;
  } else if (previous && previous.event === 'return' && previous.func === '<module>') {
    // プログラムの最後の行は、1 つ前のステップで見せ終わっている
    doneKind = null;
    done = null;
  }

  const changes = [];
  if (base && doneKind) {
    const before = base.vars || {};
    const after = current.vars || {};
    for (const name of Object.keys(after).sort()) {
      if (!Object.hasOwn(before, name)) changes.push({ name, kind: 'new', after: after[name].repr });
      else if (before[name].repr !== after[name].repr) {
        changes.push({ name, kind: 'changed', before: before[name].repr, after: after[name].repr });
      }
    }
  }

  const output = current.output || '';
  const previousOutput = previous ? previous.output || '' : '';
  const newOutput = previous && output.startsWith(previousOutput) ? output.slice(previousOutput.length) : '';

  let nextKind = 'line';
  if (current.needsInput) nextKind = 'input';
  else if (atFault) nextKind = 'error';
  else if (isEnd) nextKind = truncated ? 'truncated' : 'end';
  else if (current.event === 'return') nextKind = current.func === '<module>' ? 'module-end' : 'return';

  return {
    done,
    doneKind,
    focusLine: nextKind === 'line' ? current.line : ['error', 'input'].includes(nextKind) ? done : null,
    faultVars: doneKind === 'error' ? current.vars : null,
    callee,
    next: nextKind === 'line' ? current.line : null,
    nextKind,
    func: current.func,
    changes,
    newOutput,
    isEnd,
    needsInput: current.needsInput,
    error,
    baseVars: base ? base.vars : null,
  };
}

/** 長い値は途中で切って見せる（1 行の文が読めなくなるので） */
function short(text, limit = 24) {
  const value = String(text ?? '');
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

/**
 * 「何が起きたか」の 1 行を作る
 * @param {HTMLElement} container
 * @param {ReturnType<typeof describeStep>} info
 * @param {(line: number) => string} lineText その行のコード
 * @param {string} note 図やブロックを見ているときも、コードと同じ説明を出す
 */
export function renderStepCaption(container, info, lineText, note = '') {
  if (!container) return;
  container.replaceChildren();

  const row = (kind, mark, parts) => {
    const line = document.createElement('div');
    line.className = `step-caption-row is-${kind}`;
    const badge = document.createElement('span');
    badge.className = 'step-caption-mark';
    badge.textContent = mark;
    line.appendChild(badge);
    const text = document.createElement('span');
    text.className = 'step-caption-text';
    for (const part of parts) {
      if (typeof part === 'string') text.append(part);
      else text.appendChild(part);
    }
    line.appendChild(text);
    container.appendChild(line);
  };
  const code = (value) => {
    const el = document.createElement('code');
    el.textContent = value;
    return el;
  };

  const effectsOf = () => {
    const effects = [];
    for (const change of info.changes.slice(0, 3)) {
      effects.push(change.kind === 'new'
        ? `${change.name} ができました（${short(change.after)}）`
        : `${change.name} が ${short(change.before, 12)} → ${short(change.after, 12)}`);
    }
    if (info.changes.length > 3) effects.push(`ほか ${info.changes.length - 3} 個`);
    if (info.newOutput.trim()) effects.push(`「${short(info.newOutput.replace(/\n+$/, '').replace(/\n/g, ' / '), 30)}」を表示`);
    return effects.length ? [' ', effects.join('、')] : [];
  };

  // いま実行した行と、それで起きたこと
  if (info.doneKind === 'done' && info.done) {
    row('done', '済', [`${info.done} 行目 `, code(short(lineText(info.done).trim(), 40)), note ? '　' + note : ' を実行しました。']);
  } else if (info.doneKind === 'back' && info.done) {
    row('done', '済', [`${info.done} 行目 `, code(short(lineText(info.done).trim(), 40)),
      ` を実行しました（関数 ${info.callee} の結果を使いました）。`, ...effectsOf()]);
  } else if (info.doneKind === 'call' && info.done) {
    const params = info.changes.slice(0, 3).map(c => `${c.name} = ${short(c.after, 12)}`).join('、');
    row('done', '呼', [`${info.done} 行目で、関数 ${info.callee} を呼び出しました。`, params ? `（${params}）` : '']);
  } else if (info.doneKind === 'error' && info.done) {
    const source = lineText(info.done).trim();
    const scope = info.func && info.func !== '<module>' ? `（${info.func}）` : '';
    row('error', '止', [`${info.done} 行目${scope} `, code(short(source, 40))]);
    const values = [...namesInLine(info.pythonLine || source)]
      .filter(name => Object.hasOwn(info.faultVars || {}, name))
      .slice(0, 3).map(name => `${name} = ${short(info.faultVars[name].repr, 18)}`);
    if (values.length) row('done', '値', [code(values.join('　'))]);
  }

  // 次に実行する行
  if (info.nextKind === 'line' && info.next) {
    row('next', '次', [`${info.next} 行目 `, code(short(lineText(info.next).trim(), 40)),
      info.doneKind ? '' : ' から実行を始めます。']);
  } else if (info.nextKind === 'return') {
    row('end', '戻', [`関数 ${info.func} の最後です。呼び出した行にもどります。`]);
  } else if (info.nextKind === 'module-end') {
    row('end', '終', ['最後の行まで実行しました。']);
  } else if (info.nextKind === 'input') {
    row('error', '止', [`${info.done} 行目で ${info.needsInput} つ目の入力が足りません。「実行」で入力し直してから、もう一度「ステップ実行」を押してください。`]);
  } else if (info.nextKind === 'truncated') {
    row('end', '止', ['記録できる数の上限に達したので、ここで止めました。']);
  } else if (info.nextKind === 'end') {
    row('end', '終', ['プログラムが終わりました。']);
  }
}

/**
 * 出力を見せる。このステップで新しく出た部分には印をつける
 * @param {HTMLElement} element 出力の <pre>
 * @param {string} output そこまでの出力
 * @param {string} newOutput このステップで増えた部分
 * @param {object} [extra] 前と後ろに添える文（入力が足りない、エラー など）
 */
export function renderStepOutput(element, output, newOutput, { before = '', after = '', inputSpans = [] } = {}) {
  if (!element) return;
  element.replaceChildren();
  if (before) element.append(before);
  if (!output && !after) {
    const empty = document.createElement('span');
    empty.className = 'step-output-empty';
    empty.textContent = '（まだ出力はありません）';
    element.appendChild(empty);
  } else if (newOutput && output.endsWith(newOutput)) {
    const cut = output.length - newOutput.length;
    appendWithInputs(element, output, 0, cut, inputSpans);
    const mark = document.createElement('mark');
    mark.className = 'step-output-new';
    appendWithInputs(mark, output, cut, output.length, inputSpans);
    element.appendChild(mark);
  } else {
    appendWithInputs(element, output, 0, output.length, inputSpans);
  }
  if (after) element.append(output && !output.endsWith('\n') ? after : after.trimStart());
}

// 終了した位置までの出力を残す。印を出力そのものに結び付ければ、
// 編集・消去・問題移動などで出力を置き換えたときに「途中」も一緒に消える。
export function finishStepOutput(element, step) {
  const current = step.list[step.index];
  if (!current || !element.hasChildNodes()) return;
  const mark = element.querySelector('.step-output-new');
  if (mark) mark.replaceWith(...mark.childNodes);
  const finished = current.event === 'end' ||
    (current.event === 'return' && current.func === '<module>');
  if (finished && !step.truncated && !step.list.at(-1).needsInput) return;
  const partial = document.createElement('span');
  partial.className = 'step-partial';
  partial.append(...element.childNodes);
  element.append(partial);
}

/** 原因を探す視点だけを添える。直す式や入力値は提示しない。 */
export function traceErrorText(error) {
  if (/^IndexError: (list|string|tuple) index out of range/.test(error)) {
    return 'IndexError　番号と要素数を比べよう。';
  }
  if (error.startsWith('ZeroDivisionError:')) return 'ZeroDivisionError　割る数は？';
  return error;
}

/**
 * output の from〜to を書き足す。input() に打った値の部分は、ふつうの実行と同じ印（.console-input）で包む
 * @param {HTMLElement} element
 * @param {string} output
 * @param {number} from
 * @param {number} to
 * @param {number[][]} inputSpans [始め, 終わり] の並び（出力の中の位置）
 */
function appendWithInputs(element, output, from, to, inputSpans) {
  let at = from;
  for (const [start, end] of inputSpans || []) {
    if (end < at || (end === at && start !== end) || start >= to) continue;
    const s = Math.max(start, at);
    const e = Math.min(end, to);
    if (s > at) element.append(output.slice(at, s));
    const mark = document.createElement('span');
    mark.className = 'console-input';
    mark.textContent = output.slice(s, e);
    element.appendChild(mark);
    at = e;
  }
  if (at < to) element.append(output.slice(at, to));
}

/** エディタごとの、いま付けている行の印 */
const lineMarks = new WeakMap();

/**
 * エディタに「いま実行した行」と「次に実行する行」の印をつける
 * @param {object} editor CodeMirror
 * @param {{done: number|null, next: number|null}} lines 1 から数えた行。null なら付けない
 * @param {object} [options]
 * @param {boolean} [options.scroll] 次の行が見えるところまでスクロールするか
 */
export function markStepLines(editor, { done = null, next = null, fault = null } = {}, { scroll = true } = {}) {
  if (!editor) return;
  const old = lineMarks.get(editor) || [];
  for (const [handle, where, cls] of old) editor.removeLineClass(handle, where, cls);
  const marks = [];
  const inRange = (line) => line && line >= 1 && line <= editor.lineCount();
  // 行の帯と、行番号の印の両方をつける（帯だけだと、いま実行した行が見分けにくい）
  const add = (line, cls) => {
    const handle = editor.addLineClass(line - 1, 'background', cls);
    editor.addLineClass(handle, 'gutter', `${cls}-gutter`);
    marks.push([handle, 'background', cls], [handle, 'gutter', `${cls}-gutter`]);
  };
  if (inRange(fault)) add(fault, 'step-fault');
  else if (inRange(done) && done !== next) add(done, 'step-done');
  if (inRange(next)) add(next, 'step-line');
  lineMarks.set(editor, marks);
  const target = inRange(fault) ? fault : inRange(next) ? next : inRange(done) ? done : null;
  if (scroll && target) editor.scrollIntoView({ line: target - 1, ch: 0 }, 80);
}

/** 通常実行と記録前の文法エラーを同じ行・説明で示す。直前の出力も消さない。 */
export function showRunError(editor, output, error, source) {
  markStepLines(editor, { fault: error.line });
  const message = document.createElement('span');
  message.className = 'run-error';
  message.textContent = explainError(error, source);
  if (output.textContent && !output.textContent.endsWith('\n')) output.append('\n');
  output.append(message);
  output.scrollTop += message.getBoundingClientRect().top - output.getBoundingClientRect().top - 10;
  if (matchMedia('(max-width: 1000px)').matches) output.scrollIntoView({ block: 'nearest' });
}

/* ------------------------------------------------------------
 * コードの中の注釈（いま実行した行の後ろに「x が 3 になった」と書く）
 * ---------------------------------------------------------- */

const indentOf = (text) => (String(text || '').match(/^[ \t]*/)[0].replace(/\t/g, '    ').length);
const stripComment = (text) => String(text || '').replace(/\s+#.*$/, '').trim();

/**
 * いま実行した行が何をしたかを、短い日本語にする（コードの行末に書く注釈）
 * @param {object[]} steps 記録
 * @param {number} index 今のステップ
 * @param {ReturnType<typeof describeStep>} info
 * @param {(line: number) => string} getLine その行のコード
 * @returns {string} 注釈（書くことが無ければ空）
 */
export function explainLine(steps, index, info, getLine) {
  if (!info || !info.done || !['done', 'back', 'error'].includes(info.doneKind)) return '';
  if (info.doneKind === 'error') {
    // エラーのあとには、関数の終わり（return）と記録の終わり（end）が続くことがある。
    // どれも同じ行を指すので、注釈はエラーになった最初のステップにだけ書く
    const previous = steps[index - 1];
    return previous && previous.event === 'line' ? 'ここでエラーになった' : '';
  }
  const doneText = getLine(info.done);
  const text = stripComment(doneText);
  const changes = info.changes || [];
  const current = steps[index] || {};
  const nextText = info.next ? getLine(info.next) : '';
  const base = indentOf(doneText);
  // 関数から戻ったとき（条件の中で自分の関数を呼んだときなど）は、1 つ前の記録は呼んだ関数の中
  const sameFunc = info.doneKind === 'back' || current.func === (steps[index - 1] || {}).func;
  // 次の行が、いま実行した行の「中」（字下げが深い、下の行）か
  const deeper = Boolean(info.next) && sameFunc && info.next > info.done && indentOf(nextText) > base;
  // あいだに同じ深さの else / elif があれば、中ではなく else 側へ進んだ（else の行は記録に出てこない）
  let branch = '';
  if (deeper) {
    for (let n = info.done + 1; n < info.next; n++) {
      const t = getLine(n);
      if (indentOf(t) === base && /^\s*(else|elif)\b/.test(t)) { branch = t.trim().startsWith('else') ? 'else' : 'elif'; break; }
      if (t.trim() && indentOf(t) < base) break;
    }
  }
  const goesInside = deeper && !branch;

  const forMatch = text.match(/^(?:async\s+)?for\s+(.+?)\s+in\s+(.+):$/);
  if (forMatch) {
    if (!goesInside) return '繰り返しを終えた → for の外へ';
    const names = forMatch[1].split(',').map(n => n.trim().replace(/[()]/g, '')).filter(Boolean);
    // 何回目のくり返しか。外のくり返しの中にあるときは、この for に入りなおしたところから数える
    let end = info.done;
    for (let n = info.done + 1; ; n++) {
      const t = getLine(n);
      if (t === undefined || (n > info.done + 200)) break;
      if (!t.trim()) continue;
      if (indentOf(t) <= base) break;
      end = n;
    }
    let count = 0;
    for (let j = index - 1; j >= 0; j--) {
      if (steps[j].func !== current.func) continue;
      const at = steps[j].line;
      if (at === info.done) { count++; continue; }
      if (at < info.done || at > end) break;
    }
    const vars = current.vars || {};
    const what = names.filter(n => vars[n]).map(n => `${n} に ${short(vars[n].repr, 16)}`).join('、');
    return what ? `${what} が入った（${count} 回目）` : `${count} 回目の繰り返し`;
  }

  const condMatch = text.match(/^(if|elif|while)\s+(.+):$/);
  if (condMatch) {
    const [, word, cond] = condMatch;
    const shown = short(cond, 20);
    if (goesInside) return `${shown} は 成り立つ → 中を実行`;
    if (branch === 'else') return `${shown} は 成り立たない → else の中へ`;
    if (branch === 'elif' || /^\s*elif\b/.test(nextText)) return `${shown} は 成り立たない → 次の elif へ`;
    return word === 'while' ? `${shown} は 成り立たない → 繰り返しを終える` : `${shown} は 成り立たない → 飛ばす`;
  }
  const defMatch = text.match(/^(?:async\s+)?def\s+([\p{L}_][\p{L}\p{N}_]*)/u);
  if (defMatch) return `関数 ${defMatch[1]} を作った（中はまだ動かない）`;

  // break / continue は、次にどこへ進んだかを言う
  if (text === 'break') return info.next ? `繰り返しを抜けた → ${info.next} 行目へ` : '繰り返しを抜けた';
  if (text === 'continue') {
    const head = String(nextText).trim().match(/^(for|while)\b/);
    return `次の繰り返しへ（${head ? head[1] : 'for/while'} の行に戻る）`;
  }

  const parts = [];
  // input( の行は、出力に出た「聞いた文字と打った文字」を、表示ではなく「受け取った」と言う
  const asked = /\binput\s*\(/.test(text) ? describeInput(text, info.newOutput) : '';
  if (asked) parts.push(asked);
  for (const c of changes.slice(0, 2)) {
    parts.push(c.kind === 'new'
      ? `${c.name} に ${short(c.after, 16)} が入った`
      : `${c.name} が ${short(c.before, 10)} → ${short(c.after, 12)} になった`);
  }
  if (changes.length > 2) parts.push(`ほか ${changes.length - 2} 個`);
  if (asked) {
    // 出力は、聞いた文字と打った文字なので、もう書かない
  } else if (info.newOutput && /^\n+$/.test(info.newOutput)) {
    parts.push('改行した');
  } else if (info.newOutput) {
    parts.push(`「${short(info.newOutput.replace(/\n$/, '').replace(/\n/g, '⏎'), 16)}」を表示した`);
  }
  if (/^return\b/.test(text) && info.doneKind !== 'back') parts.push('値を返して、呼び出したところへ戻る');
  if (info.doneKind === 'back' && info.callee) parts.unshift(`${info.callee}() から戻った`);
  return parts.join('、');
}

/**
 * input( の行で、何を聞いて何を受け取ったか
 * 記録の出力には、聞いた文字のうしろに、打った文字と改行が続いて出ている（点数: 50⏎）。
 * @param {string} text その行のコード（コメントは取りのぞいたもの）
 * @param {string} newOutput その行で増えた出力
 * @returns {string} 例「「点数: 」と聞いて 50 を受け取った」。分からなければ空
 */
function describeInput(text, newOutput) {
  const call = text.match(/\binput\s*\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')?\s*\)/);
  if (!call) return '';
  const prompt = call[1] ?? call[2] ?? '';
  const echo = String(newOutput || '');
  const typed = (echo.startsWith(prompt) ? echo.slice(prompt.length) : echo).replace(/\n$/, '');
  if (typed.includes('\n')) return '';
  const value = typed === '' ? '空文字' : short(typed, 16);
  return prompt ? `「${short(prompt, 16)}」と聞いて ${value} を受け取った` : `キーボードから ${value} を受け取った`;
}

const noteMarks = new WeakMap();

/**
 * 行の後ろに注釈を書く（前の注釈は消す）
 * @param {object} editor CodeMirror
 * @param {number|null} line 1 から数えた行。null なら消すだけ
 * @param {string} [text]
 */
export function annotateStep(editor, line, text = '') {
  if (!editor) return;
  const old = noteMarks.get(editor);
  if (old) old.clear();
  noteMarks.delete(editor);
  if (!line || !text || line < 1 || line > editor.lineCount()) return;
  const widget = document.createElement('span');
  widget.className = 'step-note';
  widget.textContent = `← ${text}`;
  const mark = editor.setBookmark({ line: line - 1, ch: editor.getLine(line - 1).length }, { widget, insertLeft: true });
  noteMarks.set(editor, mark);
}

/**
 * 変数ごとの、これまでの値の移りかわり（同じ値が続くところは 1 つにまとめる）
 * @param {object[]} steps
 * @param {number} index
 * @returns {{order: string[], history: Object<string, string[]>, lastChange: object}} 出てきた順と値の移りかわり、最後に値が変わった位置
 */
export function variableHistory(steps, index) {
  const order = [];
  const history = Object.create(null);
  const lastChange = Object.create(null);
  const func = (steps[index] || {}).func;
  for (let i = 0; i <= index && i < steps.length; i++) {
    // 関数の中と外で同じ名前があっても混ぜない（今いる関数の分だけ数える）
    if (steps[i].func !== func) continue;
    for (const [name, info] of Object.entries(steps[i].vars || {})) {
      if (!history[name]) { history[name] = []; order.push(name); }
      const list = history[name];
      if (list.at(-1) === info.repr) continue;
      // 値は次の行に着いた時点で変わる。関数をまたぐときは行を推測しない。
      const previous = steps[i - 1];
      if (list.length && previous?.event === 'line' && previous.func === func) {
        lastChange[name] = { line: previous.line, index: i };
      } else {
        delete lastChange[name];
      }
      list.push(info.repr);
    }
  }
  return { order, history, lastChange };
}

/**
 * 変数の一覧を見せる。変わった値は「前 → 後」も書く
 * @param {HTMLElement} container
 * @param {object} variables 今の変数
 * @param {object|null} previousVariables 1 つ前の変数
 * @param {Set<string>} focusNames 次の行で使う名前
 */
export function renderVariables(container, variables, previousVariables, focusNames = new Set(), options = {}) {
  if (!container) return;
  const { order = null, history = {} } = options;
  // 出てきた順に並べる（名前順だと、さっき作った変数が上下に飛んで追いにくい）
  const present = Object.keys(variables || {});
  const names = order
    ? [...order.filter(n => present.includes(n)), ...present.filter(n => !order.includes(n)).sort()]
    : present.sort();
  if (!names.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'まだ変数はありません';
    container.replaceChildren(empty);
    return;
  }

  const changed = previousVariables ? changedVariables(previousVariables, variables) : new Set();
  const list = document.createElement('div');
  list.className = 'var-list';
  for (const name of names) {
    const before = previousVariables && previousVariables[name];
    const card = renderVariable(name, variables[name], before, {
      changed: changed.has(name),
      focused: focusNames.has(name),
      history: history[name] || [],
    });
    const change = options.lastChange?.[name];
    if (change && options.onJump) {
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'btn btn-sm';
      jump.textContent = `${change.line} 行目へ`;
      jump.title = `${name} が最後に変わった行に戻る`;
      jump.setAttribute('aria-label', `${name} が最後に変わった ${change.line} 行目へ`);
      jump.addEventListener('click', () => {
        options.onJump(change.index);
        document.getElementById('step-next')?.focus({ preventScroll: true });
      });
      card.querySelector('.var-value')?.after(jump);
    }
    list.appendChild(card);
  }
  container.replaceChildren(list);
  // 並びは変えず、値が変わった行（なければ次に使う変数）まで欄の中だけを動かす。
  // ページ全体をスクロールすると、狭い画面でコードが隠れてしまう。
  const target = list.querySelector('.var-card.is-changed') || list.querySelector('.var-card.is-focus');
  if (!target || !container.clientHeight) return;
  const item = target.offsetHeight > container.clientHeight
    ? target.querySelector('.var-item.is-changed, .var-now') || target : target;
  const top = item.offsetTop;
  const bottom = top + Math.min(item.offsetHeight, container.clientHeight);
  if (top < container.scrollTop || bottom > container.scrollTop + container.clientHeight) {
    container.scrollTop = (top + bottom - container.clientHeight) / 2;
  }
}

/** 変数 1 つ分 */
function renderVariable(name, info, before, { changed, focused, history = [] }) {
  const card = document.createElement('div');
  card.className = 'var-card';
  if (changed) card.classList.add('is-changed');
  if (focused) card.classList.add('is-focus');

  const head = document.createElement('div');
  head.className = 'var-head';
  const label = document.createElement('span');
  label.className = 'var-name';
  label.textContent = name;
  const type = document.createElement('span');
  type.className = `var-type is-${info.type}`;
  type.textContent = info.size === undefined ? info.label : `${info.label}（${info.size}）`;
  head.append(label, type);
  if (changed) {
    const tag = document.createElement('span');
    tag.className = 'var-tag';
    tag.textContent = before ? '変わった' : 'できた';
    head.appendChild(tag);
  }
  card.appendChild(head);

  if (info.items && info.items.length) {
    card.appendChild(renderItems(info, before));
  } else {
    const value = document.createElement('div');
    value.className = 'var-value';
    // 変わった値は、前の値も消し線で残す（何がどう変わったかを目で追える）
    if (changed && before && !before.items && before.repr !== info.repr) {
      const old = document.createElement('s');
      old.className = 'var-old';
      old.textContent = before.repr;
      value.append(old, ' → ');
    }
    const now = document.createElement('span');
    now.className = 'var-now';
    now.textContent = info.repr;
    value.append(now);
    card.appendChild(value);
  }
  // これまでの値の移りかわり（くり返しで、どう増えていったかが見える）
  if (history.length > 1 && !(info.items && info.items.length)) {
    const trail = document.createElement('div');
    trail.className = 'var-trail';
    const shown = history.length > 6 ? ['…', ...history.slice(-5)] : history;
    shown.forEach((repr, i) => {
      if (i) trail.append(document.createTextNode(' → '));
      const chip = document.createElement('span');
      chip.className = i === shown.length - 1 ? 'var-trail-now' : 'var-trail-old';
      chip.textContent = short(repr, 12);
      trail.appendChild(chip);
    });
    const label = document.createElement('span');
    label.className = 'var-trail-label';
    label.textContent = 'これまで';
    trail.prepend(label);
    card.appendChild(trail);
  }
  return card;
}

/** リスト・辞書・集合の中身 */
function renderItems(info, before) {
  const changed = changedItems(before, info);
  const table = document.createElement('div');
  table.className = 'var-items';
  for (const [key, value] of info.items) {
    const cell = document.createElement('div');
    cell.className = 'var-item';
    if (changed.has(key)) cell.classList.add('is-changed');
    // 値を上に大きく、番号（辞書ならキー）を下に小さく。教科書の配列の図と同じ並び
    const valueEl = document.createElement('span');
    valueEl.className = 'var-item-value';
    valueEl.textContent = value;
    cell.appendChild(valueEl);
    if (key !== '') {
      const keyEl = document.createElement('span');
      keyEl.className = 'var-key';
      keyEl.textContent = key;
      cell.appendChild(keyEl);
    }
    table.appendChild(cell);
  }
  if (info.size !== undefined && info.items.length < info.size) {
    const more = document.createElement('div');
    more.className = 'var-item is-more';
    more.textContent = `… 残り ${info.size - info.items.length} 個`;
    table.appendChild(more);
  }
  return table;
}
