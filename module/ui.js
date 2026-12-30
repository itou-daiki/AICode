import { iconHtml, setIconLabel } from './icons.js';
import { PYODIDE_CONFIG } from './config.js';
import { scanLine } from './pyfix.js';
// module/ui.js
// 画面周りの共通部品。全モードで同じ操作感になるようにまとめている。
//
//   confirmDialog() … window.confirm の代わりになる自前のダイアログ
//   toast()         … 右下に一言だけ出す通知
//   watchTopbarHeight() … 上の帯が 2 段になったとき、下の区画の高さを合わせる（読み込むと自動で動く）
//   initSidebar()   … 開閉できるサイドバー（既定は閉じた状態）
//   initTabs()      … ステージの切り替えタブ
//   initMaximize()  … パネルの拡大表示
//   bootPython()    … Python（Pyodide）を、時間切れと再挑戦つきで読み込む
//   makeEditorFriendly() … コードエディタを、キーボードと読み上げでも使いやすくする
//   bindRunShortcut() … Ctrl/⌘+Enter で「実行」
//   addCodeZoom()   … コードの区画の字を ＋ − で大きく・小さくする
//   initTextSize()  … 字の大きさ（後ろの席・投影向けに大きくできる）。読み込むと自動で戻す
//   safeStorage     … localStorage の代わり。保存が使えない端末（学校の設定・プライベート閲覧）でも止まらない

/* ============================================================
 * 0. 保存（localStorage が使えなくても止まらない）
 * ========================================================== */

// 使えないときは、ページを開いている間だけメモリに覚えておく。
const memoryStore = new Map();
let storageWarned = false;

function warnStorage() {
  if (storageWarned || typeof document === 'undefined') return;
  storageWarned = true;
  // toast はこのファイルの下で定義している（呼ばれるのは読み込み後なので使える）
  setTimeout(() => toast('この端末では保存ができません。ページを閉じると、作ったものは消えます。', 5000), 0);
}

export const safeStorage = {
  get(key) {
    // 書けなかった新しい値はメモリにある。端末に残った古い値より先に見る
    if (memoryStore.has(key)) return memoryStore.get(key);
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  /** @returns {boolean} 端末に保存できたか */
  set(key, value) {
    memoryStore.set(key, String(value));
    try {
      localStorage.setItem(key, String(value));
      memoryStore.delete(key);
      return true;
    } catch {
      warnStorage();
      return false;
    }
  },
  remove(key) {
    memoryStore.delete(key);
    try { localStorage.removeItem(key); } catch { /* 使えないときは何もしない */ }
  },
};

/* ============================================================
 * 1. ダイアログ
 * ========================================================== */

let dialogElement = null;

/** ダイアログの土台を1つだけ作る */
function ensureDialog() {
  if (dialogElement) return dialogElement;

  dialogElement = document.createElement('dialog');
  dialogElement.className = 'dialog';
  dialogElement.innerHTML = `
    <form method="dialog">
      <div class="dialog-body">
        <h3 data-role="title"></h3>
        <p data-role="message"></p>
      </div>
      <div class="dialog-actions">
        <button class="btn btn-quiet" value="cancel" data-role="cancel">取り消し</button>
        <button class="btn btn-danger" value="ok" data-role="ok">実行する</button>
      </div>
    </form>`;
  document.body.appendChild(dialogElement);
  return dialogElement;
}

/**
 * 確認ダイアログを出す
 * @param {object} options
 * @param {string} options.title 見出し
 * @param {string} [options.message] 説明
 * @param {string} [options.preview] 適用する前に確認するコード
 * @param {string} [options.okLabel] 実行ボタンの文言
 * @param {string} [options.tone] 'danger'（既定）か 'primary'
 * @returns {Promise<boolean>} OK が押されたか
 */
export function confirmDialog({ title, message = '', preview = '', okLabel = '実行', tone = 'danger' }) {
  const dialog = ensureDialog();
  // Esc で閉じると前回の returnValue が残る。
  dialog.returnValue = '';
  dialog.querySelector('[data-role="title"]').textContent = title;
  dialog.querySelector('[data-role="message"]').textContent = message;
  dialog.querySelector('pre')?.remove();
  if (preview) {
    const code = document.createElement('pre');
    code.textContent = preview;
    code.tabIndex = 0;
    dialog.querySelector('.dialog-body').append(code);
  }

  const ok = dialog.querySelector('[data-role="ok"]');
  ok.textContent = okLabel;
  ok.className = `btn ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}`;

  dialog.showModal();
  // 消すなどの取り消せない操作では、うっかり Enter を押しても実行しないよう、「取り消し」を先に選んでおく
  (tone === 'danger' ? dialog.querySelector('[data-role="cancel"]') : ok).focus();

  return new Promise((resolve) => {
    // close イベントは、裏に回ったタブなどで遅れて届くことがある。押したボタンでもすぐ決める
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('click', onClick);
      resolve(value);
    };
    const onClick = (e) => {
      const button = e.target.closest('button[value]');
      if (button) finish(button.value === 'ok');
    };
    dialog.addEventListener('click', onClick);
    dialog.addEventListener('close', () => finish(dialog.returnValue === 'ok'), { once: true });
  });
}

/** AI が返したコードをそのまま表示し、全体を置き換える前に確認する。 */
export function confirmCodeReplacement(preview) {
  return confirmDialog({
    title: 'AI の修正案を使いますか？',
    message: '今のコード全体を次の内容に置き換えます。',
    preview,
    okLabel: '置き換える',
  });
}

/* ============================================================
 * 2. 通知（トースト）
 * ========================================================== */

let toastElement = null;
let toastTimer = null;

/**
 * 右下に短い通知を出す
 * @param {string} message
 * @param {number} [duration] 表示時間（ミリ秒）
 */
let pendingToast = null;

export function toast(message, duration = 2200, action = null) {
  if (typeof document === 'undefined') return;
  // ボタンつきの通知が出ている間は、通常の通知で消さずに後に回す
  if (!action && toastElement && toastElement.classList.contains('has-action')
      && toastElement.classList.contains('is-visible')) {
    pendingToast = [message, duration];
    return;
  }
  if (!toastElement) {
    toastElement = document.createElement('div');
    toastElement.className = 'toast';
    toastElement.setAttribute('role', 'status');
    document.body.appendChild(toastElement);
  }

  toastElement.textContent = message;
  // 押せるボタンを 1 つだけ添えられる（例: 「前のプログラムに戻す」）
  toastElement.classList.toggle('has-action', Boolean(action));
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-sm toast-action';
    button.textContent = action.label;
    button.addEventListener('click', () => {
      hideToast();
      action.onClick();
    });
    toastElement.appendChild(button);
    // ボタンを押すまでの時間をとる
    duration = Math.max(duration, 8000);
  }
  toastElement.classList.add('is-visible');

  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, duration);
}

// 次の操作に移ったら、戻すボタンのない案内だけを閉じる。
export function dismissHint() {
  if (toastElement && !toastElement.classList.contains('has-action')) hideToast();
}

function hideToast() {
  clearTimeout(toastTimer);
  toastElement.classList.remove('is-visible', 'has-action');
  if (pendingToast) {
    const [message, duration] = pendingToast;
    pendingToast = null;
    setTimeout(() => toast(message, duration), 300);
  }
}

/* ============================================================
 * 2.5 上の帯の高さ
 * ========================================================== */

/**
 * 上の帯が 2 段になったら、その高さを --topbar-h に入れる。
 * 下の区画は calc(100dvh - var(--topbar-h) - var(--footer-h)) で高さを決めているので、
 * これをしないと、帯が 2 段のとき画面の下が切れてしまう。
 */
export function watchTopbarHeight() {
  const bar = document.querySelector('.topbar');
  if (!bar || typeof ResizeObserver === 'undefined') return;
  let previous = 0;
  const apply = () => {
    const height = Math.ceil(bar.getBoundingClientRect().height);
    if (height === previous) return;
    previous = height;
    document.documentElement.style.setProperty('--topbar-h', `${height}px`);
  };
  // 幅の切り替えで他の欄も同時にリサイズされる。通知の途中で共通の高さを変えない。
  new ResizeObserver(() => requestAnimationFrame(apply)).observe(bar);
  apply();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchTopbarHeight);
  else watchTopbarHeight();
}

/** 早見表とつまずき解説で、読んでいる章を目次に示す。 */
export function watchToc(links, sections) {
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      for (const link of links.querySelectorAll('a')) {
        link.setAttribute('aria-current', link.hash === '#' + entry.target.id ? 'location' : 'false');
      }
    }
  }, { rootMargin: '-15% 0px -70% 0px' });
  sections.forEach(section => observer.observe(section));
}

/* ============================================================
 * 3. サイドバー
 * ========================================================== */

/**
 * エラーの種類から、くわしい説明（つまずき解説の章）を選ぶ
 * @param {{type: string, message?: string}} error
 * @returns {{id: string, label: string}}
 */
export function tipForError(error) {
  const type = error && error.type;
  const message = (error && error.message) || '';
  if (type === 'IndentationError' || type === 'TabError') return { id: 'indent', label: 'インデント（字下げ）とまとまり' };
  if (type === 'SyntaxError' && /invalid character|non-printable/.test(message)) return { id: 'fullwidth', label: '全角と半角' };
  if (type === 'SyntaxError' && /Maybe you meant '=='/.test(message)) return { id: 'assign', label: '「=」と「==」の違い' };
  if (type === 'SyntaxError' && /expected ':'/.test(message)) return { id: 'indent', label: 'インデント（字下げ）とまとまり' };
  if (type === 'NameError') return { id: 'quote', label: '引用符の有無と、名前の入力ミス' };
  if (type === 'TypeError' && /NoneType/.test(message)) return { id: 'return', label: 'print と return は違う' };
  if ((type === 'TypeError' && /concatenate str|'str' and '(int|float)'|'(int|float)' and 'str'/.test(message))
    || (type === 'ValueError' && /invalid literal for int/.test(message))) {
    return { id: 'input', label: 'input() で受け取った値は文字列' };
  }
  if (type === 'IndexError') return { id: 'range', label: 'range と番号' };
  if (type === 'TimeoutError') return { id: 'loop', label: '止まらない繰り返し' };
  return { id: 'errors', label: 'エラーメッセージの読み方' };
}

/** エラーの下に「詳しく → つまずき解説」の案内を出す（null なら消す） */
function showTip(error, output) {
  const old = document.getElementById('tip-note');
  if (old) old.remove();
  if (!error || !output || !output.parentElement) return;
  const tip = tipForError(error);
  const note = document.createElement('p');
  note.id = 'tip-note';
  note.className = 'tip-note';
  const link = document.createElement('a');
  link.href = `tips.html#${tip.id}`;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = `つまずき解説「${tip.label}」`;
  note.append('詳しく → ', link, '（動く例で説明しています）');
  const after = document.getElementById('fix-note') || output;
  after.parentElement.insertBefore(note, after.nextSibling);
}

/**
 * 「1 行足せば直る」ときに押せば直るボタンを、エラーのときはくわしい説明への案内も出す
 *
 * 黙って直さない。押すと、学習者のコードにその 1 行が本当に入る。
 * @param {{label: string, code: string, line: number}|null} fix pyrun.js の suggestFix の返り値
 * @param {(code: string, line: number) => void} apply
 * @param {object|null} [error] エラー（あれば、つまずき解説への案内も出す）
 */
export function showFix(fix, apply, error = null) {
  const old = document.getElementById('fix-note');
  if (old) old.remove();
  const output = document.getElementById('output');
  if (!fix) { showTip(error, output); return; }

  if (!output || !output.parentElement) return;

  const note = document.createElement('div');
  note.id = 'fix-note';
  note.className = 'note is-warn';
  note.style.margin = 'var(--sp-2)';

  const button = document.createElement('button');
  button.className = 'btn btn-sm btn-mark';
  button.textContent = fix.label;
  button.addEventListener('click', () => {
    apply(fix.code, fix.line);
    note.remove();
    const tip = document.getElementById('tip-note');
    if (tip) tip.remove();
  });

  const text = document.createElement('p');
  text.textContent = fix.why || 'この 1 行を入れると直ります。';
  note.append(text, button);
  output.parentElement.insertBefore(note, output.nextSibling);
  showTip(error, output);
}

/**
 * サイドバーの開閉を用意する（既定は閉じた状態）
 * @param {object} options
 * @param {string} options.sidebarId
 * @param {string} options.toggleId
 * @param {string} [options.storageKey] 開閉状態を覚えるキー
 * @param {() => void} [options.onToggle] 開閉のたびに呼ばれる
 * @returns {{ toggle: (open?: boolean) => void, isOpen: () => boolean }}
 */
export function initSidebar({ sidebarId, toggleId, storageKey, onToggle, defaultOpen = false }) {
  const sidebar = document.getElementById(sidebarId);
  const button = document.getElementById(toggleId);
  if (!sidebar || !button) return { toggle() {}, isOpen: () => false };
  const label = button.dataset.label || 'パネル';
  const labelEl = button.querySelector('.sidebar-toggle-label');
  button.setAttribute('aria-controls', sidebarId);

  // 前に開いていたかを覚えておく。初めて開いたときは defaultOpen にしたがう。
  const saved = storageKey ? safeStorage.get(storageKey) : null;
  const remembered = saved === null ? defaultOpen : saved === '1';

  const apply = (open) => {
    if (!open && sidebar.contains(document.activeElement)) button.focus();
    sidebar.classList.toggle('is-open', open);
    button.classList.toggle('is-on', open);
    button.setAttribute('aria-expanded', String(open));
    // ボタンの字は短く保ち、開閉状態は aria-expanded と左の線で示す。
    if (labelEl) labelEl.textContent = label;
    button.title = `${label}を${open ? '閉じる' : '開く'}`;
    if (storageKey) safeStorage.set(storageKey, open ? '1' : '0');
    if (onToggle) onToggle(open);
  };

  apply(remembered);
  button.addEventListener('click', () => apply(!sidebar.classList.contains('is-open')));
  sidebar.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.target.closest('dialog, .CodeMirror')) return;
    e.preventDefault();
    e.stopPropagation();
    apply(false);
  });

  return {
    toggle: (open) => apply(open ?? !sidebar.classList.contains('is-open')),
    isOpen: () => sidebar.classList.contains('is-open'),
  };
}

/* ============================================================
 * 4. タブ（ステージの切り替え）
 * ========================================================== */

/**
 * タブの切り替えを用意する
 * @param {object} options
 * @param {string} options.tabsId タブの入れ物（button[data-stage] を並べておく）
 * @param {(stage: string) => void} [options.onChange]
 * @param {string} [options.initial]
 * @returns {{ select: (stage: string) => void, current: () => string }}
 */
export function initTabs({ tabsId, onChange, initial }) {
  const container = document.getElementById(tabsId);
  if (!container) return { select() {}, current: () => '' };

  const buttons = [...container.querySelectorAll('button[data-stage]')];
  let current = initial || buttons[0]?.dataset.stage || '';

  const select = (stage) => {
    current = stage;
    for (const button of buttons) {
      button.setAttribute('aria-selected', String(button.dataset.stage === stage));
    }
    if (onChange) onChange(stage);
  };

  for (const button of buttons) {
    button.addEventListener('click', () => select(button.dataset.stage));
  }

  select(current);
  return { select, current: () => current };
}

/* ============================================================
 * 5. パネルの拡大
 * ========================================================== */

/**
 * パネルの拡大表示を用意する（button.panel-max[data-panel] を押すと拡大）
 * @param {() => void} [onChange] レイアウトが変わったときに呼ばれる
 * @returns {{ toggle: (panelId: string) => void, reset: () => void }}
 */
export function initMaximize(onChange) {
  const apply = (panelId, maximize) => {
    document.querySelectorAll('.panel.is-max').forEach(p => p.classList.remove('is-max'));
    document.querySelectorAll('.holds-max').forEach(p => p.classList.remove('holds-max'));

    const panel = maximize && panelId ? document.getElementById(panelId) : null;
    if (panel) {
      panel.classList.add('is-max');
      // 拡大したパネルが入っている列にも印を付ける（:has() を使わずに済ませるため）
      panel.closest('.stage-column, .side-column')?.classList.add('holds-max');
    }
    document.body.classList.toggle('has-max', Boolean(panel));

    document.querySelectorAll('.panel-max').forEach(button => {
      const on = maximize && button.dataset.panel === panelId;
      button.innerHTML = iconHtml(on ? 'cross' : 'maximize');
      button.title = on ? '元の大きさに戻す' : 'このパネルを大きく表示';
      button.classList.toggle('is-on', Boolean(on));
    });

    if (onChange) onChange();
  };

  const toggle = (panelId) => {
    const panel = document.getElementById(panelId);
    apply(panelId, panel && !panel.classList.contains('is-max'));
  };

  document.querySelectorAll('.panel-max').forEach(button => {
    button.addEventListener('click', () => toggle(button.dataset.panel));
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('has-max')) {
      e.preventDefault();
      apply(null, false);
    }
  });

  return { toggle, reset: () => apply(null, false) };
}

/* ============================================================
 * 6. こまごました道具
 * ========================================================== */

/**
 * 続けて呼ばれても、最後の1回だけ実行する
 * @param {Function} fn
 * @param {number} wait ミリ秒
 */
export function debounce(fn, wait) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(timer);
  wrapped.flush = (...args) => { clearTimeout(timer); fn(...args); };
  return wrapped;
}

/**
 * 一定時間に1回までしか実行しない
 * @param {Function} fn
 * @param {number} wait ミリ秒
 */
export function throttle(fn, wait) {
  let last = 0;
  let timer = null;
  return (...args) => {
    const now = performance.now();
    const remaining = wait - (now - last);
    if (remaining <= 0) {
      last = now;
      fn(...args);
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        last = performance.now();
        fn(...args);
      }, remaining);
    }
  };
}

/* ============================================================
 * 7. 共有リンク
 * ========================================================== */

/** バイト列を URL に入れられる文字列にする */
function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 上の逆 */
function fromBase64Url(text) {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, ch => ch.charCodeAt(0));
}

/**
 * コードを URL に載せられる形にする。
 * 圧縮できるブラウザでは縮めてから載せる（長いコードでもリンクが短くなる）。
 * @param {string} code
 * @returns {Promise<string>}
 */
async function packCode(code) {
  const bytes = new TextEncoder().encode(code);
  if (typeof CompressionStream === 'undefined') return 'p' + toBase64Url(bytes);

  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const buffer = await new Response(stream).arrayBuffer();
  return 'z' + toBase64Url(new Uint8Array(buffer));
}

/**
 * packCode で作った文字列をコードに戻す
 * @param {string} packed
 * @returns {Promise<string|null>}
 */
async function unpackCode(packed) {
  try {
    const bytes = fromBase64Url(packed.slice(1));
    if (packed[0] === 'p') return new TextDecoder().decode(bytes);
    if (packed[0] !== 'z' || typeof DecompressionStream === 'undefined') return null;

    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return await new Response(stream).text();
  } catch {
    return null;
  }
}

/**
 * 共有用の URL を作る
 * @param {string} page 開きたいページ（例 'index.html'）
 * @param {string} code
 * @returns {Promise<string>}
 */
export async function makeShareUrl(page, code) {
  const base = location.href.replace(/[^/]*(\?.*)?(#.*)?$/, '');
  return `${base}${page}#s=${await packCode(code)}`;
}

/**
 * URL に載っているコードを取り出す（取り出したら URL からは消す）
 * `#code=...`（そのまま）と `#s=...`（圧縮）の両方に対応する。
 * @returns {Promise<string|null>}
 */
export async function takeCodeFromUrl() {
  const packed = location.hash.match(/[#&]s=([^&]+)/);
  const plain = location.hash.match(/[#&]code=([^&]+)/);
  if (!packed && !plain) return null;

  history.replaceState(null, '', location.pathname + location.search);
  try {
    if (packed) return await unpackCode(decodeURIComponent(packed[1]));
    return decodeURIComponent(plain[1]);
  } catch {
    // 黙って無視すると「リンクを開いたのに何も起きない」になる
    toast('リンクが途中で切れているため、コードを開けませんでした。リンクをもう一度コピーしてもらってください。', 5200);
    return null;
  }
}

/**
 * コードを渡してページを開くための URL を作る（短いコード向け）
 * @param {string} page
 * @param {string} code
 * @returns {string}
 */
export function urlWithCode(page, code) {
  return `${page}#code=${encodeURIComponent(code)}`;
}

/* ============================================================
 * 8. 共有リンクのダイアログ
 * ========================================================== */

let shareElement = null;

/**
 * 共有リンクを見せて、コピーできるようにする
 * @param {string} url
 */
export function showShareDialog(url) {
  if (!shareElement) {
    shareElement = document.createElement('dialog');
    shareElement.className = 'dialog';
    shareElement.innerHTML = `
      <div class="dialog-body">
        <h3>このコードのリンク</h3>
        <p>このリンクを開くと、今のコードがそのまま入った状態で始められます。</p>
        <input type="text" data-role="url" readonly style="margin-top:0.75rem;font-family:var(--font-mono);font-size:var(--text-xs);">
      </div>
      <div class="dialog-actions">
        <button class="btn btn-quiet" data-role="close">閉じる</button>
        <button class="btn btn-mark" data-role="copy">${iconHtml('copy')}コピー</button>
      </div>`;
    document.body.appendChild(shareElement);

    shareElement.querySelector('[data-role="close"]').addEventListener('click', () => shareElement.close());
    shareElement.querySelector('[data-role="copy"]').addEventListener('click', async () => {
      const field = shareElement.querySelector('[data-role="url"]');
      try {
        await navigator.clipboard.writeText(field.value);
        toast('リンクをコピーしました。送った相手が開くと、このコードが入ります');
      } catch {
        field.select();
        toast('リンクを選択しました。Ctrl+C でコピーしてください');
      }
    });
  }

  const field = shareElement.querySelector('[data-role="url"]');
  field.value = url;
  shareElement.showModal();
  field.select();
}

/* ============================================================
 * 9. Python の読み込み
 * ========================================================== */

/** 学校の回線では、はじめの読み込みに時間がかかることがある */
const PYTHON_TIMEOUT_MS = 120000;

export const PYTHON_LOAD_FAILED =
  'Python の実行環境を読み込めませんでした。インターネットにつながっているか、'
  + '学校のネットワークで cdn.jsdelivr.net への接続が止められていないかを確かめてください。';

/**
 * Pyodide を読み込む。画面はこれを待たずに使えるようにしておき、終わったら実行ボタンを開ける。
 * @param {object} [options]
 * @param {(pyodide: object) => Promise<void>} [options.prepare] 読み込んだあとの下ごしらえ
 * @param {HTMLElement} [options.statusEl] 準備中・失敗を書く場所（ふつうは出力欄）
 * @returns {Promise<object>} pyodide
 */
export async function bootPython({ prepare, statusEl } = {}) {
  const waiting = 'Python を準備しています…（はじめは 10〜30 秒ほどかかります。その間もコードは書けます）';
  // 出力欄にもとの案内があれば、読み込めたあとに戻す
  const before = statusEl ? statusEl.textContent : '';
  if (statusEl) statusEl.textContent = waiting;

  const wait = (promise, ms) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('時間切れ'), { timeout: true })), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };
  const start = () => {
    if (typeof loadPyodide !== 'function') return Promise.reject(new Error('pyodide.js を読み込めていません'));
    return loadPyodide({ indexURL: PYODIDE_CONFIG.INDEX_URL });
  };

  let lastError = null;
  let pyodide = null;
  let loading = start();
  for (let attempt = 0; attempt < 2 && !pyodide; attempt++) {
    try {
      pyodide = await wait(loading, PYTHON_TIMEOUT_MS);
    } catch (e) {
      lastError = e;
      console.warn(`Python の読み込みに失敗（${attempt + 1} 回目）:`, e);
      if (typeof loadPyodide !== 'function') break;
      if (e.timeout) {
        // 遅いだけなら、同じ読み込みをもう少し待つ（二重に読み込むと、回線がもっと詰まる）
        if (statusEl && statusEl.textContent === waiting) {
          statusEl.textContent = 'Python の読み込みに時間がかかっています。もう少し待ちます…';
        }
      } else {
        // 途中で切れたときだけ、読み込みをやり直す
        loading = start();
      }
    }
  }

  if (pyodide) {
    try {
      pyodide.globals.set('js', window);
      if (prepare) await prepare(pyodide);
      if (statusEl && statusEl.textContent !== before
          && /^Python (を準備|の読み込みに時間)/.test(statusEl.textContent)) statusEl.textContent = before;
      return pyodide;
    } catch (e) {
      lastError = e;
      console.warn('Python の下ごしらえに失敗:', e);
    }
  }

  if (statusEl) {
    statusEl.textContent = `${PYTHON_LOAD_FAILED}\n（${lastError ? lastError.message : '原因不明'}）\n`;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-sm';
    button.textContent = 'ページを読み直す';
    button.addEventListener('click', () => location.reload());
    statusEl.appendChild(button);
  }
  throw new Error(PYTHON_LOAD_FAILED);
}

/* ============================================================
 * 10. キーボードで使いやすく
 * ========================================================== */

/**
 * 「:」が要る行（if・for・def など）で「:」を忘れていたら、行の終わりに足す
 * 例：「for i in range(3)」→「for i in range(3):」、「else」→「else:」
 * 括弧が閉じていない行（次の行に続く式）や、文字列・コメントの中は触らない
 * @param {string} line
 * @returns {string|null} 足したあとの行。足さなくてよければ null
 */
export function withMissingColon(line) {
  const kinds = scanLine(line);
  let end = line.length;
  const comment = kinds.indexOf('comment');
  if (comment >= 0) end = comment;
  const code = line.slice(0, end).replace(/\s+$/, '');
  if (!code.trim() || code.endsWith(':')) return null;
  // 括弧が閉じていなければ、式の途中（次の行に続く）
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    if (kinds[i] !== 'code') continue;
    if ('([{'.includes(code[i])) depth++;
    if (')]}'.includes(code[i])) depth--;
  }
  if (depth !== 0 || kinds[code.length - 1] !== 'code' || code.endsWith('\\') || code.endsWith(',')) return null;
  const head = code.trim();
  const ok = /^(else|try|finally)$/.test(head)
    || /^except(\s+\S.*)?$/.test(head)
    || /^(if|elif|while|for|def|class|with)\s+\S/.test(head);
  // else if（ほかの言語の書き方）は、「:」を足しても動かないので触らない
  if (!ok || /^else\s+if\b/.test(head)) return null;
  return code + ':' + line.slice(code.length);
}

/**
 * Enter（改行）の前に、忘れた「:」を足す。足したら true
 * @param {object} editor CodeMirror
 */
export function addMissingColon(editor) {
  if (editor.getOption('readOnly') || editor.somethingSelected() || editor.listSelections().length > 1) return false;
  const cursor = editor.getCursor();
  const line = editor.getLine(cursor.line);
  // 行の終わり（後ろが空白かコメントだけ）で Enter を押したときだけ
  const rest = line.slice(cursor.ch);
  if (rest.trim() && !rest.trim().startsWith('#')) return false;
  const fixed = withMissingColon(line);
  if (!fixed) return false;
  // 足した「:」の位置（元の行と食いちがう最初の字）
  let at = 0;
  while (at < line.length && fixed[at] === line[at]) at++;
  editor.replaceRange(':', { line: cursor.line, ch: at }, { line: cursor.line, ch: at }, '+input');
  // カーソルは「:」の後ろへ。後ろにコメントがあるときは、コメントを切らないよう行の終わりへ
  editor.setCursor({ line: cursor.line, ch: rest.trim() ? fixed.length : at + 1 });
  return true;
}

/**
 * コードエディタを、キーボードと読み上げでも使いやすくする
 *
 * Tab は字下げに使うので、そのままではエディタから出られない。
 * Esc を押してから Tab を押すと、次の部品へ移れるようにする。
 * @param {object} cm CodeMirror
 * @param {string} label 読み上げで伝える名前
 */
export function makeEditorFriendly(cm, label) {
  if (label) cm.setOption('screenReaderLabel', label);
  // 行のはじめの空白の中で Backspace を押したら、1 字ではなく 1 段（4 文字）戻す。
  // 1 字ずつだと、中身から出るつもりで 1 回押したとき空白が 3 つ残り、エラーになる
  cm.addKeyMap({
    // if・for・def などの行で「:」を忘れて Enter を押したら、「:」を足してから改行する（次の行は自動で 1 段下がる）
    Enter: (editor) => {
      addMissingColon(editor);
      return CodeMirror.Pass;
    },
    Backspace: (editor) => {
      if (editor.getOption('readOnly') || editor.somethingSelected() || editor.listSelections().length > 1) return CodeMirror.Pass;
      const cursor = editor.getCursor();
      const before = editor.getLine(cursor.line).slice(0, cursor.ch);
      if (cursor.ch === 0 || /[^ ]/.test(before)) return CodeMirror.Pass;
      const unit = editor.getOption('indentUnit') || 4;
      const target = Math.ceil(cursor.ch / unit) * unit - unit;
      editor.replaceRange('', { line: cursor.line, ch: target }, cursor, '+delete');
      return undefined;
    },
  });
  // コードを書き換えたら、前のエラーに向けた「押せば直る」案内は合わなくなるので消す
  // （読むだけの表記のように、プログラムが書き換える setValue では消さない）
  cm.on('change', (_, change) => {
    if (change.origin === 'setValue') return;
    for (const id of ['fix-note', 'tip-note']) {
      const note = document.getElementById(id);
      if (note) note.remove();
    }
  });
  let escaped = false;
  cm.on('keydown', (_, e) => {
    if (e.key === 'Escape') { escaped = true; return; }
    if (e.key === 'Tab' && escaped && !e.shiftKey) {
      // CodeMirror に字下げさせず、ブラウザの「次の部品へ」に任せる
      e.codemirrorIgnore = true;
    }
    escaped = false;
  });
}

/**
 * Ctrl+Enter（Mac は ⌘+Enter）で、実行ボタンを押す
 * @param {HTMLButtonElement} button
 */
export function bindRunShortcut(button) {
  if (!button) return;
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const hint = mac ? '⌘+Enter' : 'Ctrl+Enter';
  button.title = button.title ? `${button.title}（${hint}）` : `実行（${hint}）`;
  // 状態に合わせて title を書き換える画面が、もとの説明に戻せるように
  button.dataset.hint = button.title;
  button.setAttribute('aria-keyshortcuts', mac ? 'Meta+Enter' : 'Control+Enter');
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.repeat || e.defaultPrevented) return;
    if (document.querySelector('dialog[open]')) return;
    // 答えやチャットの欄では、その欄の Enter に任せる（コードエディタの中は対象にする）
    const target = e.target;
    if (target && target.closest && target.closest('input, textarea, select')
        && !target.closest('.CodeMirror')) return;
    e.preventDefault();
    if (!button.disabled) button.click();
  });
}

/* ============================================================
 * 11. 字の大きさ
 * ========================================================== */

const TEXT_SIZE_KEY = 'easycode_text_size';
const TEXT_SIZES = [
  ['normal', 'ふつう'],
  ['large', '大きめ'],
  ['xlarge', 'とても大きい（投影向け）'],
];

function applyTextSize(size) {
  const value = TEXT_SIZES.some(([key]) => key === size) ? size : 'normal';
  if (value === 'normal') delete document.documentElement.dataset.textSize;
  else document.documentElement.dataset.textSize = value;
  // エディタやブロックの大きさを測り直してもらう
  window.dispatchEvent(new Event('resize'));
  return value;
}

/**
 * 字の大きさを選ぶ欄を作る（全ページで同じ設定を使う）
 * @param {HTMLElement} container ここに足す
 */
export function addTextSizeControl(container) {
  if (!container) return;
  const field = document.createElement('div');
  field.className = 'field';
  const label = document.createElement('label');
  label.htmlFor = 'text-size-select';
  label.textContent = '字の大きさ';
  const select = document.createElement('select');
  select.id = 'text-size-select';
  for (const [key, name] of TEXT_SIZES) select.add(new Option(name, key));
  select.value = document.documentElement.dataset.textSize || 'normal';
  select.addEventListener('change', () => {
    safeStorage.set(TEXT_SIZE_KEY, applyTextSize(select.value));
  });
  field.append(label, select);
  container.appendChild(field);
}

if (typeof document !== 'undefined') {
  const saved = safeStorage.get(TEXT_SIZE_KEY);
  if (saved && saved !== 'normal') applyTextSize(saved);
}

/* ============================================================
 * 12. コードの字の大きさ（＋ −）
 * ========================================================== */

const CODE_ZOOM_KEY = 'easycode_code_zoom';
const CODE_ZOOMS = [80, 90, 100, 115, 130, 150, 175, 200, 250, 300, 400];

/**
 * 区画の見出しに「− 100% ＋」を置く（コード・ブロック・実行結果で同じ形にする）
 * 真ん中の「100%」を押すと元の大きさに戻る。大きさはページをまたいで覚える
 * @param {HTMLElement} tools ボタンを置く場所（区画の見出しの道具の列）
 * @param {object} options
 * @param {string} options.storageKey 覚えておく名前
 * @param {string} options.what 「コードの字」「ブロック」のような、大きさを変えるものの名前
 * @param {(zoom: number) => void} options.onApply 倍率（100 が元の大きさ）を受け取って大きさを変える
 * @returns {{set: (zoom: number) => void}|null} 外から倍率を変えたとき（ホイールなど）に表示を合わせる
 */
export function addZoomButtons(tools, { storageKey, what, onApply }) {
  if (!tools) return null;
  let zoom = Number(safeStorage.get(storageKey)) || 100;
  if (!CODE_ZOOMS.includes(zoom)) zoom = 100;

  const group = document.createElement('span');
  group.className = 'code-zoom';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', `${what}の大きさ`);
  const make = (text, label) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tool-btn';
    b.textContent = text;
    b.title = label;
    b.setAttribute('aria-label', label);
    return b;
  };
  const smaller = make('−', `${what}を小さくする`);
  const value = make('', `${what}を元の大きさ（100%）に戻す`);
  value.classList.add('code-zoom-value');
  const larger = make('＋', `${what}を大きくする`);
  group.append(smaller, value, larger);
  tools.prepend(group);

  const show = () => {
    value.textContent = `${zoom}%`;
    smaller.disabled = zoom <= CODE_ZOOMS[0];
    larger.disabled = zoom >= CODE_ZOOMS[CODE_ZOOMS.length - 1];
  };
  const apply = () => {
    onApply(zoom);
    show();
    safeStorage.set(storageKey, String(zoom));
  };
  const step = (dir) => {
    // 外から半端な倍率になっていても、次の段へ進める
    const next = dir > 0 ? CODE_ZOOMS.find(z => z > zoom) : [...CODE_ZOOMS].reverse().find(z => z < zoom);
    if (next === undefined) return;
    zoom = next;
    apply();
  };
  smaller.addEventListener('mousedown', (e) => e.preventDefault());
  larger.addEventListener('mousedown', (e) => e.preventDefault());
  smaller.addEventListener('click', () => step(-1));
  larger.addEventListener('click', () => step(1));
  value.addEventListener('click', () => { zoom = 100; apply(); });
  apply();
  return {
    set(next) {
      zoom = Math.round(next);
      show();
      safeStorage.set(storageKey, String(zoom));
    },
  };
}

/**
 * コードの区画の見出しに「− 100% ＋」を置き、エディタの字を大きく・小さくする（全ページで同じ大きさを覚える）
 * @param {object[]} editors CodeMirror（同時に大きさを変えるもの）
 * @param {HTMLElement} tools ボタンを置く場所（区画の見出しの道具の列）
 */
export function addCodeZoom(editors, tools) {
  if (!editors.length) return;
  addZoomButtons(tools, {
    storageKey: CODE_ZOOM_KEY,
    what: 'コードの字',
    onApply: (zoom) => {
      for (const cm of editors) {
        // 各画面の文字サイズに倍率をかける。字下げの塗りやまとまりの罫は ch で決めているので、同時に大きくなる
        cm.getWrapperElement().style.fontSize = zoom === 100 ? '' : `calc(var(--editor-size, var(--text-sm)) * ${zoom / 100})`;
        cm.refresh();
      }
    },
  });
}

/**
 * 実行結果の区画の見出しに「− 100% ＋」を置く。結果の字も、エラーの案内も、同時に大きくする
 * @param {HTMLElement} body 実行結果の中身（.panel-body）
 * @param {HTMLElement} tools ボタンを置く場所
 */
export function addOutputZoom(body, tools) {
  if (!body) return;
  addZoomButtons(tools, {
    storageKey: 'easycode_output_zoom',
    what: '実行結果の字',
    onApply: (zoom) => { body.style.zoom = zoom === 100 ? '' : String(zoom / 100); },
  });
}

/**
 * ブロックの区画の見出しに「− 100% ＋」を置く。ブロックの作業場の拡大と同じもの
 * （作業場の中でホイールやピンチで大きさを変えたときも、数字を合わせる）
 * @param {object} workspace Blockly の作業場
 * @param {HTMLElement} tools ボタンを置く場所
 * @param {number} base 100% にあたる作業場の倍率
 */
export function addBlocksZoom(workspace, tools, base) {
  if (!workspace) return;
  let applying = false;
  const control = addZoomButtons(tools, {
    storageKey: 'easycode_blocks_zoom',
    what: 'ブロック',
    onApply: (zoom) => {
      applying = true;
      workspace.setScale(base * zoom / 100);
      applying = false;
    },
  });
  // ホイール・ピンチ・「整列」も最後は setScale を通るので、そこで数字を合わせる
  // （viewport_change の知らせは 1 回遅れて届くことがあり、数字がずれる）
  const setScale = workspace.setScale.bind(workspace);
  workspace.setScale = (scale) => {
    setScale(scale);
    if (!applying && control) control.set(workspace.scale / base * 100);
  };
}
