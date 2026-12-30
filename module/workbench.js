// module/workbench.js
// 「Python コード ⇄ ブロック ⇄ フローチャート」をつなぐ共通エンジン。
// ブロックモードと描画モードの両方がこれを使う。
//
// 速さのための工夫:
//   ・ブロックをドラッグしている間は同期しない（つかんでいる間は何もしない）
//   ・コード→ブロックの組み直しは、入力が止まってからまとめて1回
//   ・フローチャートは図の内容が変わったときだけ描き直す
//   ・保存はまとめ書き（連続で呼ばれても一定間隔に1回）

import { toKtph } from './ktph.js';
import { SKETCH_NAMES } from './humanize.js';
import { pythonToMermaid } from './flowchart.js';
import { renderFlowchart as drawFlowchart, fitFlowchart as fitFlowSvg, highlightFlowLine as markFlow, saveFlowchartPng } from './flowview.js';
import { pythonToBlocks } from './py2blocks.js';
import { defineBlocks, buildToolbox } from './blockdefs.js';
import { autoIndent, formatCode } from './pyformat.js';
import { CodeCompletionEngine } from './completion.js';
import { debounce, throttle, toast, safeStorage, showFix } from './ui.js';
import { attachHalfWidth } from './halfwidth.js';
import { attachBlockScope } from './blockscope.js';
import { attachNameFix, registerNames } from './namefix.js';
import { attachLineDrag } from './linedrag.js';
import { attachIndentCheck } from './indentcheck.js';

function renderExamNotation(container, code, sketch) {
  const { text, warnings } = toKtph(code, { sketch });
  container.innerHTML = '';
  const box = document.createElement('pre');
  box.className = 'console';
  box.style.margin = '0';
  box.style.width = '100%';
  if (!text) box.textContent = 'コードを書くと、ここに共通テストの表記で出ます';
  else text.split('\n').forEach((line, index) => {
    const span = document.createElement('span');
    span.dataset.line = String(index + 1);
    span.textContent = line;
    if (index) box.append('\n');
    box.append(span);
  });
  container.appendChild(box);

  // 絵を描く命令は共通テストの表記に無い。この画面で決めた書き方だと、はっきり伝える。
  if (sketch && text) {
    const legend = document.createElement('div');
    legend.className = 'note';
    // 表記の中でも、変数の名前は試験と同じく英字のまま残す。使っているものだけ意味を添える
    const used = [...new Set(text.match(/(?<![\w.])[A-Za-z_]\w*(?![\w(])/g) || [])]
      .filter(name => Object.hasOwn(SKETCH_NAMES, name) && !/^(PI|TWO_PI|HALF_PI|QUARTER_PI)$/.test(name));
    const names = used.length ? `${used.map(name => `${name} は${SKETCH_NAMES[name]}`).join('、')}です。` : '';
    legend.textContent = '「円を描く」「背景色を決める」など絵を描く命令と、「関数」「外の変数」は、'
      + '共通テストの表記にはないので、この画面で決めた書き方です。'
      + '乱数(a, b) は a 以上 b 未満の数です。' + names;
    container.appendChild(legend);
  }

  if (warnings.length) {
    const note = document.createElement('div');
    note.className = 'note is-warn';
    const lines = [...new Set(warnings.map(w => w.line))].join(', ');
    note.textContent = `${lines} 行目は、共通テスト用の表記には無い書き方です。`;
    container.appendChild(note);
  }
}

const BLOCKS_TO_CODE_MS = 80;
const CODE_TO_BLOCKS_MS = 1200;
// 図を描くのは重い（0.2〜0.3 秒）。キーボードに慣れない人は打つ途中で手が止まるので、少し長めに待ってから描く
const FLOWCHART_MS = 1200;
const SAVE_MS = 1500;

/**
 * ワークベンチを作る
 * @param {object} options
 * @param {string} options.codeId        コード用 textarea の id
 * @param {string} options.blocklyId     ブロックを置く div の id
 * @param {string} options.flowchartId   フローチャートを描く div の id
 * @param {string} options.storageKey    ブロックの保存先キー
 * @param {string} [options.starterCode] 最初に置いておくコード
 * @param {boolean} [options.drawing]    描画モードのブロックを使うか
 * @param {object[]} [options.extraApi]  補完に足す候補
 * @param {(state: object) => void} [options.onStatus] 状態が変わったときの通知
 * @returns {object} ワークベンチ
 */
export function createWorkbench(options) {
  const {
    codeId, blocklyId, flowchartId, storageKey,
    starterCode = '', drawing = false, extraApi = [], onStatus,
  } = options;

  /* ---------- 状態 ---------- */
  let syncing = false;      // 変換が往復しないようにする鍵
  let syncedCode = '';      // コードとブロックが一致していると確認済みの内容
  let lastDefinition = '';  // 直近に描いたフローチャートの定義
  let lineByNode = {};
  let activeFlowLine = null;
  let activeBlockLine = null;
  let scaleBeforeStep = null;
  let renderCount = 0;
  let stepLineHandle = null;
  // フローチャートの書き方（やさしい日本語 / コードのまま）
  let flowJapanese = safeStorage.get('easycode_flow_japanese') !== '0';
  // フローチャートを「全体が入る大きさ」にするか、「実物大」にするか
  let flowFit = safeStorage.get('easycode_flow_fit') !== '0';
  // ＋ − で決めた倍率。0 は「おまかせ（パネルに合わせる）」
  let flowZoom = 0;
  // 直近に使われた倍率。＋ を押したとき、ここから増やす
  let flowScale = 1;

  /* ---------- コードエディタ ---------- */
  const editor = CodeMirror.fromTextArea(document.getElementById(codeId), {
    mode: 'python',
    lineNumbers: true,
    indentUnit: 4,
    tabSize: 4,
    indentWithTabs: false,
    smartIndent: true,
    electricChars: true,
    lineWrapping: false,
    // 選んだ字そのものに色をつける（字下げの塗りやまとまりの罫の上でも、選んだ範囲が見える）
    styleSelectedText: true,
    rulers: [4, 8, 12, 16, 20, 24, 28, 32].map(column => ({
      column, className: 'cm-indent-guide', lineStyle: 'solid',
    })),
    extraKeys: {
      Tab: indentOrSpaces,
      'Shift-Tab': 'indentLess',
      'Ctrl-/': 'toggleComment',
      'Cmd-/': 'toggleComment',
      // CodeMirror はキー名を Shift-Ctrl-… の順に正規化するので、その順で書く。
      // Alt の組み合わせも用意しておく（Ctrl+Shift+I はブラウザに横取りされることがある）
      'Shift-Ctrl-F': () => applyTransform(formatCode),
      'Shift-Cmd-F': () => applyTransform(formatCode),
      'Shift-Alt-F': () => applyTransform(formatCode),
      'Shift-Ctrl-I': () => applyTransform(autoIndent),
      'Shift-Cmd-I': () => applyTransform(autoIndent),
      'Shift-Alt-I': () => applyTransform(autoIndent),
    },
  });

  // 日本語入力のまま打った全角を、打ったそばから半角に直す
  attachHalfWidth(editor);
  // 字下げの段を塗り、カーソルのいるまとまりの範囲に罫を引く
  const blockScope = attachBlockScope(editor);
  // createcanvas → createCanvas のように、大文字・小文字だけ違う名前に、押せば直る候補を出す
  registerNames(extraApi);
  attachNameFix(editor);
  // 行番号の左のつまみで、行（見出しなら中身ごと）をドラッグして動かす
  attachLineDrag(editor);
  // その行だけ字下げが前後と違う行に、朱の帯と「そろえる」ボタンを出す
  attachIndentCheck(editor);

  /* ---------- ブロックエディタ ---------- */
  defineBlocks({ drawing });
  // ブロックの色は、道具箱の分類と同じ色にそろえる（どの仲間か色で分かる）。
  // ただし Blockly のままの原色にはせず、彩度を落として紙になじませる。
  const inkTheme = Blockly.Theme.defineTheme('easycode-ink', {
    base: Blockly.Themes.Classic,
    fontStyle: { family: "'BIZ UDPGothic', 'Hiragino Sans', sans-serif", weight: '700', size: 12 },
    componentStyles: {
      workspaceBackgroundColour: '#FFFFFF',
      toolboxBackgroundColour: '#F6F9FD',
      toolboxForegroundColour: '#17202C',
      flyoutBackgroundColour: '#F6F9FD',
      flyoutForegroundColour: '#384B61',
      flyoutOpacity: 1,
      scrollbarColour: '#6E7378',
      insertionMarkerColour: '#106CC6',
      insertionMarkerOpacity: 0.5,
      markerColour: '#106CC6',
      cursorColour: '#106CC6',
      selectedGlowColour: '#106CC6',
      selectedGlowOpacity: 0.6,
    },
    blockStyles: {
      // 種類ごとに 1 色。原色のプラスチックにはせず、彩度を落として紙になじませる
      logic_blocks:      { colourPrimary: '#5B7C8D', colourTertiary: '#415B68' },
      loop_blocks:       { colourPrimary: '#6B8E6B', colourTertiary: '#4E6B4E' },
      math_blocks:       { colourPrimary: '#7A7A96', colourTertiary: '#5A5A72' },
      text_blocks:       { colourPrimary: '#9A7B5A', colourTertiary: '#775E44' },
      list_blocks:       { colourPrimary: '#8A7391', colourTertiary: '#68566E' },
      variable_blocks:   { colourPrimary: '#B07A4E', colourTertiary: '#8A5D3B' },
      procedure_blocks:  { colourPrimary: '#4E7A8A', colourTertiary: '#3B5D68' },
      hat_blocks:        { colourPrimary: '#106CC6', colourTertiary: '#0F5FA8' },
    },
  });

  const workspace = Blockly.inject(blocklyId, {
    media: 'https://cdn.jsdelivr.net/npm/blockly@11.2.1/media/',
    toolbox: buildToolbox({ drawing }),
    renderer: 'geras',
    theme: inkTheme,
    grid: { spacing: 8, length: 1, colour: '#E9EAE5', snap: true },
    // 大きさは区画の見出しの「− 100% ＋」で変える（作業場の中の小さな丸いボタンは出さない）
    zoom: { controls: false, wheel: true, startScale: 0.8, minScale: 0.3, maxScale: 3.2 },
    trashcan: true,
    // 教室で一斉に鳴らないように、音は出さない
    sounds: false,
    move: { scrollbars: true, drag: true, wheel: true },
    // リストや文字の番号は、Python と同じく 0 から数える（1 から数えると、作るコードに + 1 や - 1 がまざる）
    oneBasedIndex: false,
  });

  /* ---------- 補完 ---------- */
  const completion = new CodeCompletionEngine(editor, { mode: 'both', extraApi });

  /* ---------- 保存 ---------- */
  // 保存できないことを黙って見すごすと、
  // 学習者は「保存されている」と思ったまま書いたものを失ってしまう。
  // だから一度だけ、はっきり知らせる。
  let warnedAboutSaving = false;
  // ブロックの形に加えて、コードの字そのものも残す。
  // ブロックが読めなくなっても（版が変わったなど）、字から作り直せるように。
  const codeKey = `${storageKey}_code`;
  const backupKey = `${storageKey}_backup`;
  // 共有リンクで開いて、まだ手を入れていないコード。これは控えに回さない
  const sharedKey = `${storageKey}_shared`;
  // 保存したものを戻し終えるまでは、空の画面で上書きしない
  let restored = false;
  // The current editor is authoritative, even when it cannot sync to blocks.
  document.getElementById('code-download')?.addEventListener('click', () => {
    const file = document.createElement('a');
    const source = editor.getValue();
    if (!source.trim()) {
      editor.focus();
      return;
    }
    file.href = URL.createObjectURL(new Blob([source], { type: 'text/plain;charset=utf-8' }));
    file.download = drawing ? 'sketch.py' : 'easyCode.py';
    file.click();
    setTimeout(() => URL.revokeObjectURL(file.href), 3000);
  });

  function saveNow() {
    if (!restored) return;
    // 小さくて大事なコードの字を先に、ブロックの形とは別々に保存する
    let ok = safeStorage.set(codeKey, editor.getValue());
    try {
      ok = safeStorage.set(storageKey, JSON.stringify(Blockly.serialization.workspaces.save(workspace))) && ok;
    } catch (e) {
      ok = false;
      console.warn('ブロックの保存に失敗:', e);
    }
    if (!ok && !warnedAboutSaving) {
      warnedAboutSaving = true;
      toast('このブラウザに保存できません。書いたものは、閉じると消えてしまいます。「共有」でリンクにして控えておいてください。', 6000);
    }
  }
  const save = throttle(saveNow, SAVE_MS);
  // 閉じる・別のタブへ移る直前に、待っている保存を済ませる
  window.addEventListener('pagehide', saveNow);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });

  /** 今保存されているコード（無ければ空） */
  function savedCode() {
    const text = safeStorage.get(codeKey);
    if (text !== null) return text;
    // 字を残すようになる前の保存は、ブロックの形からコードを作る
    const saved = safeStorage.get(storageKey);
    if (!saved) return '';
    let scratch = null;
    Blockly.Events.disable();
    try {
      scratch = new Blockly.Workspace();
      Blockly.serialization.workspaces.load(JSON.parse(saved), scratch);
      return Blockly.Python.workspaceToCode(scratch);
    } catch (e) {
      console.warn('前の保存からコードを作れませんでした:', e);
      return '';
    } finally {
      Blockly.Events.enable();
      if (scratch) scratch.dispose();
    }
  }

  /**
   * 共有リンクなどで上書きする前に、いまのプログラムを控える
   * @param {string} incoming これから開くコード
   * @returns {boolean} 控えたか
   */
  function backupBefore(incoming) {
    const before = editor.getValue().trim() ? editor.getValue() : savedCode();
    const lastShared = safeStorage.get(sharedKey);
    safeStorage.set(sharedKey, incoming);
    if (!before.trim() || before === incoming || before === starterCode) return false;
    // 前の共有コードに手を入れずに次のリンクを開いたときは、控え（自分のプログラム）を残す
    if (before === lastShared) return Boolean(safeStorage.get(backupKey));
    safeStorage.set(backupKey, before);
    return true;
  }

  /** 控えたプログラムに戻す */
  function restoreBackup() {
    const code = safeStorage.get(backupKey);
    if (!code) { toast('戻せるプログラムがありません'); return; }
    const current = editor.getValue();
    setCode(code);
    // もう一度押せば、共有されたコードとも行き来できる
    if (current.trim()) safeStorage.set(backupKey, current);
    safeStorage.remove(sharedKey);
    toast('前のプログラムに戻しました');
  }

  /** 共有されたコードを開いたと知らせる（控えがあれば戻すボタンも出す） */
  function announceShared(backedUp) {
    if (backedUp) {
      toast('共有されたコードを開きました。前のプログラムは控えてあります。', 9000,
        { label: '前のプログラムに戻す', onClick: restoreBackup });
    } else {
      toast('共有されたコードを読み込みました');
    }
  }

  /** 開いたまま受け取った共有リンクのコードを開く */
  function loadShared(code) {
    const backedUp = backupBefore(code);
    setCode(code);
    announceShared(backedUp);
  }

  /* ---------- 同期 ---------- */

  /** ブロックから Python を作る */
  function generateCode() {
    try {
      return Blockly.Python.workspaceToCode(workspace);
    } catch (e) {
      console.error('コード生成に失敗:', e);
      return null;
    }
  }

  /** ブロック → コード */
  const blocksToCode = debounce(() => {
    if (syncing) return;
    // 変換を待つ間に古いブロックを動かしても、書き足した Python を上書きしない。
    if (editor.getValue() !== syncedCode) {
      codeToBlocks.flush();
      toast('書き換えた Python に合わせてブロックを更新しました。ブロックの変更をもう一度試してください。');
      return;
    }
    const code = generateCode();
    if (code === null) {
      report({ rawCount: -1 });
      toast('ブロックを読み取れなかったので、Python は変更していません。');
      return;
    }
    if (editor.getValue() !== code) {
      syncing = true;
      const cursor = editor.getCursor();
      editor.setValue(code);
      editor.setCursor(cursor);
      syncing = false;
    }
    syncedCode = code;
    reportBlocks();
    scheduleFlowchart();
    save();
  }, BLOCKS_TO_CODE_MS);

  /** コード → ブロック */
  const codeToBlocks = debounce(() => {
    const code = editor.getValue();
    if (syncing || code === syncedCode) return;

    syncing = true;
    try {
      loadBlocks(code);
      fitBlocks();
    } finally {
      syncing = false;
    }
    save();
  }, CODE_TO_BLOCKS_MS);

  workspace.addChangeListener((event) => {
    if (syncing) return;
    if (event && event.isUiEvent) return;
    // つかんでいる間は動かさない（重くなるのを防ぐ）
    if (workspace.isDragging()) return;
    blocksToCode();
  });

  editor.on('change', () => {
    // 修正案は実行時の全文を差し替えるので、追記したら取り下げる。
    showFix(null);
    scheduleFlowchart();
    if (syncing) return;
    codeToBlocks();
  });

  /** 状態を外に伝える */
  function report(state) {
    if (onStatus) onStatus(state);
  }

  function reportBlocks() {
    if (!onStatus) return;
    const raw = workspace.getAllBlocks(false).filter(b => b.type === 'py_raw' || b.type === 'py_raw_value');
    report({ rawCount: raw.length });
  }

  function loadBlocks(code) {
    const result = pythonToBlocks(code, workspace);
    syncedCode = result.ok ? code : null;
    report({ rawCount: result.ok ? result.rawCount : -1 });
  }

  /** 編集中はまとめて更新し、実行するときだけ待ち時間を省く。 */
  function syncForRun() {
    codeToBlocks.flush();
    scheduleFlowchart.flush();
  }

  /* ---------- フローチャート ---------- */

  const scheduleFlowchart = debounce(() => { renderFlowchart(); }, FLOWCHART_MS);
  /** 図が見えていないあいだに、コードが変わったか（見えたときに描く） */
  let flowDirty = false;

  // 編集・更新・タブの切替でも、選択中の表記を保つ。
  const notation = document.getElementById('flow-ktph');
  let showingExam = false;
  notation?.setAttribute('aria-pressed', 'false');
  notation?.addEventListener('click', () => {
    showingExam = !showingExam;
    notation.classList.toggle('is-on', showingExam);
    notation.setAttribute('aria-pressed', String(showingExam));
    const heading = document.getElementById('flow-title');
    if (heading) {
      heading.textContent = showingExam ? '共通テスト表記' : 'フローチャート';
      notation.querySelector('span').textContent = showingExam ? '図に戻す' : '共通テスト表記';
      notation.title = showingExam ? 'フローチャートに戻します' : '今書いているコードを、共通テストの表記で見ます';
    }
    for (const id of ['flow-language', 'flow-fit', 'flow-zoom-in', 'flow-zoom-out', 'flow-save-png']) {
      const button = document.getElementById(id);
      if (button) button.disabled = showingExam;
    }
    scheduleFlowchart.cancel();
    renderFlowchart(true);
  });

  /** 今のコードからフローチャートまたは共通テスト表記を描く */
  async function renderFlowchart(force = false) {
    const container = document.getElementById(flowchartId);
    if (!container) return;
    // 図の区画が画面に出ていないときは描かない（描くのに 0.2〜0.3 秒かかり、打っている途中に固まる）。
    // 区画が見えたときに、下の ResizeObserver から描き直す
    if (!force && !container.getClientRects().length) { flowDirty = true; return; }
    flowDirty = false;

    if (showingExam) {
      lastDefinition = '';
      lineByNode = {};
      renderExamNotation(container, editor.getValue(), drawing);
      highlightFlowLine(activeFlowLine);
      return;
    }

    // 図が同じなら描き直さない（ここが一番重い処理）。
    // 中身の判定だけ先にして、描くのは flowview.js にまかせる。
    const options = { japanese: flowJapanese, sketch: drawing, tracing: document.body.classList.contains('step-mode') };
    const preview = pythonToMermaid(editor.getValue(), options);
    if (!force && preview.definition && preview.definition === lastDefinition) {
      // 空行を足しただけでも、図とコードの行番号の対応は変わる。
      lineByNode = preview.lineByNode;
      fitFlowchart();
      highlightFlowLine(activeFlowLine);
      return;
    }
    // 描画が終わるまで、前のプログラムの図を新しい結果と並べない。
    if (lastDefinition !== preview.definition) container.replaceChildren();
    lastDefinition = preview.definition || '';

    const result = await drawFlowchart(container, editor.getValue(), {
      ...options,
      fit: flowFit,
      isCurrent: () => !showingExam && lastDefinition === preview.definition,
    });
    if (showingExam || (preview.definition || '') !== lastDefinition) return;
    lineByNode = result.lineByNode || {};
    highlightFlowLine(activeFlowLine);
    if (!preview.definition) lastDefinition = '';
  }

  /* ---------- 表示の調整 ---------- */

  /** フローチャートをパネルの大きさに合わせる（中身は flowview.js） */
  function fitFlowchart() {
    const used = fitFlowSvg(document.getElementById(flowchartId), {
      fit: flowFit,
      scale: flowZoom,
    });
    if (used) flowScale = used;
    if (activeFlowLine) highlightFlowLine(activeFlowLine);
  }

  /**
   * フローチャートを大きく／小さくする
   * @param {number} step 1 段ぶんの倍率（1.25 で大きく、0.8 で小さく）。0 でおまかせに戻す
   */
  function zoomFlowchart(step) {
    if (!step) {
      flowZoom = 0;
    } else {
      const next = (flowZoom || flowScale) * step;
      flowZoom = Math.min(3, Math.max(0.25, Math.round(next * 100) / 100));
    }
    fitFlowchart();
  }

  // 隠れている間に整えようとしても、Blockly は大きさを測れず
  // でたらめな位置になる。見えるようになったときにやり直す。
  let blocksFitPending = false;

  /** ブロックを整列させ、画面に収める */
  function fitBlocks() {
    if (!workspace.getTopBlocks(false).length) return;

    const host = document.getElementById(blocklyId);
    if (!host || !host.offsetWidth || !host.offsetHeight) {
      blocksFitPending = true;
      return;
    }
    blocksFitPending = false;
    try {
      Blockly.Events.disable();
      workspace.cleanUp();
    } catch (e) {
      console.warn('ブロックの整列に失敗:', e);
    } finally {
      Blockly.Events.enable();
    }
    try {
      workspace.zoomToFit();
      // 小さくなりすぎても大きくなりすぎても読みにくいので、ほどよい範囲に収める
      const scale = workspace.scale;
      if (scale > 1) workspace.setScale(1);
      else if (scale < 0.5) workspace.setScale(0.5);

      const metrics = workspace.getMetricsManager();
      const content = metrics.getContentMetrics(true);
      const view = metrics.getViewMetrics(true);
      const margin = 16;

      if (content.width <= view.width && content.height <= view.height) {
        workspace.scrollCenter();
      } else {
        // 入りきらないときに真ん中へ寄せると、左端（ブロックの始まり）が
        // 画面の外に出て切れてしまう。読む順に合わせて左上をそろえる。
        workspace.scroll(margin - content.left, margin - content.top);
      }
      if (activeBlockLine) highlightBlockLine(activeBlockLine);
    } catch (e) {
      console.warn('ブロックの表示調整に失敗:', e);
    }
  }

  /** レイアウトが変わったときに呼ぶ */
  function refreshLayout() {
    // 見えていないタブでは requestAnimationFrame が動かないので、短い時間待ちにする
    setTimeout(() => {
      editor.refresh();
      Blockly.svgResize(workspace);
      fitFlowchart();
      // 隠れていて整えられなかったブロックを、見えた今のタイミングで整える
      if (blocksFitPending) fitBlocks();
    }, 0);
  }

  // パネルの大きさが変わったら（拡大・画面の分けかた・サイドバー・窓の大きさ）合わせ直す。
  // Blockly とエディタは、知らせないと大きさを変えない。ボタンごとに知らせると取りこぼすので、
  // 入れ物そのものの大きさを見張る。
  const flowHost = document.getElementById(flowchartId)?.parentElement;
  if (typeof ResizeObserver !== 'undefined') {
    if (flowHost) {
      new ResizeObserver(debounce(() => {
        // 隠れていたあいだにコードが変わっていたら、見えたこのときに描く
        if (flowDirty && flowHost.getClientRects().length) renderFlowchart();
        else fitFlowchart();
      }, 120)).observe(flowHost);
    }
    const blocklyHost = document.getElementById(blocklyId);
    // タブと画面幅を一緒に切り替えるとエディタとブロックの寸法が同時に変わる。
    // 通知中の描画で別の欄の再計測を発生させないよう、更新は次フレームにまとめる。
    const resizeBlocks = () => {
      if (!blocklyHost || !blocklyHost.offsetWidth || !blocklyHost.offsetHeight) return;
      Blockly.svgResize(workspace);
      if (blocksFitPending) fitBlocks();
      else if (activeBlockLine) highlightBlockLine(activeBlockLine);
    };
    const editorHost = editor.getWrapperElement().parentElement;
    const panels = new ResizeObserver(entries => {
      requestAnimationFrame(() => {
        for (const entry of entries) {
          if (entry.target === blocklyHost) resizeBlocks();
          if (entry.target === editorHost && editorHost.offsetHeight) editor.refresh();
        }
      });
    });
    if (blocklyHost) panels.observe(blocklyHost);
    if (editorHost) panels.observe(editorHost);
  }

  /* ---------- 整形 ---------- */

  function indentOrSpaces(cm) {
    if (cm.somethingSelected()) { cm.indentSelection('add'); return; }
    cm.replaceSelection(' '.repeat(cm.getOption('indentUnit') || 4), 'end');
  }

  /**
   * コードを整形して書き戻す
   * @param {(code: string) => string} transform
   * @returns {boolean} 変わったか
   */
  function applyTransform(transform) {
    const before = editor.getValue();
    const after = transform(before);
    if (before === after) return false;

    const cursor = editor.getCursor();
    const scroll = editor.getScrollInfo();
    editor.setValue(after);
    editor.setCursor({ line: Math.min(cursor.line, editor.lineCount() - 1), ch: cursor.ch });
    editor.scrollTo(scroll.left, scroll.top);
    editor.focus();
    return true;
  }

  /* ---------- ステップ実行のハイライト ---------- */

  /** コードの現在行を光らせる */
  function highlightLine(line) {
    if (stepLineHandle) {
      editor.removeLineClass(stepLineHandle, 'background', 'step-line');
      stepLineHandle = null;
    }
    if (!line || line > editor.lineCount()) return;
    stepLineHandle = editor.addLineClass(line - 1, 'background', 'step-line');
    editor.scrollIntoView({ line: line - 1, ch: 0 }, 80);
  }

  /**
   * ブロックエディタの現在位置を光らせる。
   * ブロックには「元のコードの何行目から作ったか」を持たせてあるので、それで探す。
   * @param {number|null} line
   */
  function highlightBlockLine(line) {
    activeBlockLine = line;
    if (!document.body.classList.contains('step-mode') && scaleBeforeStep !== null) {
      workspace.setScale(scaleBeforeStep);
      scaleBeforeStep = null;
    }
    for (const block of workspace.getAllBlocks(false)) {
      block.getSvgRoot()?.classList.remove('step-block');
    }
    if (!line) return;

    let first = null;
    for (const block of workspace.getAllBlocks(false)) {
      if (block.data === String(line)) {
        block.getSvgRoot()?.classList.add('step-block');
        first = first || block;
      }
    }
    // 隠れていた欄を開いた直後は、まだ全体の自動整列が残っている。
    // このとき倍率を確定すると、後続の zoomToFit で注目行まで縮小される。
    // 整列が済んだら fitBlocks から同じ行で呼び直す。
    if (first && !blocksFitPending && document.getElementById(blocklyId).offsetWidth) {
      try {
        // 子や後続を含むブロック全体の中央では、入れ子の条件が枠外になる。
        // ヘッダーの左端と上端を守り、値を読むための余白を残す。
        // 自動縮小した文字を最初の表示で読みやすくする。その後の手動ズームは保つ。
        if (scaleBeforeStep === null) {
          scaleBeforeStep = workspace.scale;
          if (workspace.scale < 0.95) workspace.setScale(0.95);
        }
        const { x, y } = first.getRelativeToSurfaceXY();
        const { viewWidth, viewHeight } = workspace.getMetrics();
        const scale = workspace.scale;
        const left = Math.max(10, (viewWidth - first.width * scale) / 2);
        const top = Math.max(8, (viewHeight - first.height * scale) / 2);
        workspace.scroll(left - x * scale, top - y * scale);
      } catch {
        // 画面に無いときは何もしない
      }
    }
  }

  /**
   * 今のコードからブロックを作り直して、行番号のタグを最新にする。
   * ステップ実行を始める前に呼ぶ。
   */
  function retagBlocks() {
    const code = editor.getValue();
    syncing = true;
    try {
      loadBlocks(code);
      fitBlocks();
    } finally {
      syncing = false;
    }
  }

  /** フローチャートの現在位置を光らせる */
  function highlightFlowLine(line) {
    activeFlowLine = line;
    markFlow(document.getElementById(flowchartId), lineByNode, line);
  }

  /* ---------- 読み込み ---------- */

  /** 保存済みのブロックを戻す。無ければ最初のコードを置く */
  function restore(initialCode) {
    syncing = true;
    try {
      if (initialCode) {
        const backedUp = backupBefore(initialCode);
        loadBlocks(initialCode);
        editor.setValue(initialCode);
        // 上書きしたことを、控えのありなしと合わせて知らせる
        announceShared(backedUp);
        return;
      }
      const saved = safeStorage.get(storageKey);
      const text = safeStorage.get(codeKey);
      if (saved) {
        // 読み込みの出来事が後から届くと、コードがブロックから作り直されてしまう。止めておく
        Blockly.Events.disable();
        try {
          Blockly.serialization.workspaces.load(JSON.parse(saved), workspace);
        } finally {
          Blockly.Events.enable();
        }
      } else {
        const source = text ?? starterCode ?? '';
        loadBlocks(source);
        editor.setValue(source);
        return;
      }
      const code = generateCode();
      // 書いた字（打ちかけ・ブロックにならない行も含む）を優先して見せる
      if (text !== null && text !== code) {
        loadBlocks(text);
        editor.setValue(text);
      } else {
        editor.setValue(code ?? '');
        syncedCode = editor.getValue();
        reportBlocks();
      }
    } catch (e) {
      console.warn('ブロックを戻せなかったので、保存したコードの字から作り直します:', e);
      Blockly.Events.disable();
      try { workspace.clear(); } finally { Blockly.Events.enable(); }
      const text = safeStorage.get(codeKey) ?? (savedCode() || starterCode);
      loadBlocks(text);
      editor.setValue(text);
    } finally {
      syncing = false;
      restored = true;
      // 開いた直後に「元に戻す」を押すと、コードが空になってしまう。読み込みは履歴に残さない
      editor.clearHistory();
      workspace.clearUndo();
    }
  }

  /** コードを差し替える（ブロックも作り直す） */
  function setCode(code) {
    blocksToCode.cancel();
    syncing = true;
    try {
      editor.setValue(code);
      loadBlocks(code);
      fitBlocks();
    } finally {
      syncing = false;
    }
    renderFlowchart(true);
    save();
  }

  /** すべて消す */
  function clearAll() {
    blocksToCode.cancel();
    syncing = true;
    try {
      // 消去のイベントが遅れて届くと、直後に戻した元の字が再生成されてしまう。
      Blockly.Events.disable();
      try { workspace.clear(); } finally { Blockly.Events.enable(); }
      editor.setValue('');
      syncedCode = '';
      report({ rawCount: 0 });
    } finally {
      syncing = false;
    }
    renderFlowchart(true);
    save();
  }

  return {
    editor,
    workspace,
    completion,
    blockScope,
    getCode: () => editor.getValue(),
    setCode,
    loadShared,
    restoreBackup,
    clearAll,
    restore,
    generateCode,
    syncForRun,
    applyTransform,
    autoIndent: () => applyTransform(autoIndent),
    formatCode: () => applyTransform(formatCode),
    renderFlowchart,
    scheduleFlowchart,
    fitFlowchart,
    zoomFlowchart,
    savePng: (filename) => saveFlowchartPng(document.getElementById(flowchartId), filename),
    isFlowFit: () => flowFit,
    /** 「全体が入る大きさ」と「実物大」を切り替える */
    setFlowFit(on) {
      flowFit = on;
      flowZoom = 0;
      safeStorage.set('easycode_flow_fit', on ? '1' : '0');
      fitFlowchart();
    },
    fitBlocks,
    refreshLayout,
    highlightLine,
    highlightFlowLine,
    highlightBlockLine,
    retagBlocks,
    isFlowJapanese: () => flowJapanese,
    /** フローチャートの書き方を切り替える */
    setFlowJapanese(on) {
      flowJapanese = on;
      safeStorage.set('easycode_flow_japanese', on ? '1' : '0');
      renderFlowchart(true);
    },
  };
}
