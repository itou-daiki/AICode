// module/stepper.js
// Python Tutor のような「ステップ実行を追える」機能。
//
// 仕組みは記録＋再生。まず sys.settrace でプログラムを最後まで一気に走らせ、
// 各行での「行番号・変数・そこまでの出力」を記録しておく。
// あとはその記録を前後にたどるだけなので、戻る操作も一瞬でできる。
//
// 変数は「型」と「中身の要素」まで記録するので、
// リストや辞書がどう変わっていくかを目で追える。

/** 記録するステップ数の上限。ここに達したら実行そのものを打ち切る */
export const MAX_STEPS = 3000;

/** 記録にかけてよい時間の上限（秒）。終わらないコードで画面が固まらないようにする */
export const MAX_SECONDS = 6;

/** Pyodide 側に一度だけ流し込むトレーサーの定義 */
const TRACER_SOURCE = `
import io, json, sys, time, types


class _EasycodeStop(BaseException):
    """記録の上限または入力不足で実行を打ち切る合図。

    BaseException にしているのは、学習者のコードに
    「except Exception:」があっても、そこで止まらずに抜けるため。
    """
    pass


_EASYCODE_TRACE_FILE = '<easycode>'
_EASYCODE_MAX_ITEMS = 60

_EASYCODE_TYPE_LABELS = {
    'int': '整数', 'float': '小数', 'str': '文字列', 'bool': '真偽値',
    'list': 'リスト', 'dict': '辞書', 'tuple': 'タプル', 'set': '集合',
    'range': '範囲', 'NoneType': 'なし',
}


def _easycode_repr(value, limit=120):
    try:
        text = repr(value)
    except Exception:
        return '<表示できません>'
    return text if len(text) <= limit else text[:limit] + '…'


def _easycode_visible(name, value):
    """学習者に見せたい変数だけを残す"""
    if name.startswith('_'):
        return False
    if isinstance(value, (types.ModuleType, types.FunctionType, types.BuiltinFunctionType)):
        return False
    if isinstance(value, type):
        return False
    return True


def _easycode_items(value):
    """リストや辞書の中身を [[キー, 表示], ...] の形で取り出す"""
    try:
        if isinstance(value, dict):
            pairs = list(value.items())[:_EASYCODE_MAX_ITEMS]
            return [[_easycode_repr(k, 40), _easycode_repr(v, 60)] for k, v in pairs]
        if isinstance(value, (list, tuple)):
            return [[str(i), _easycode_repr(v, 60)] for i, v in enumerate(value[:_EASYCODE_MAX_ITEMS])]
        if isinstance(value, (set, frozenset)):
            return [['', _easycode_repr(v, 60)] for v in list(value)[:_EASYCODE_MAX_ITEMS]]
    except Exception:
        return None
    return None


def _easycode_trace_value(value):
    kind = type(value).__name__
    info = {
        'type': kind,
        'label': _EASYCODE_TYPE_LABELS.get(kind, kind),
        'repr': _easycode_repr(value),
    }
    try:
        if isinstance(value, (list, tuple, dict, set, frozenset, str)):
            info['size'] = len(value)
    except Exception:
        pass
    items = _easycode_items(value)
    if items is not None:
        info['items'] = items
    return info


def _easycode_scope(frame):
    variables = {}
    scopes = [frame.f_globals]
    if frame.f_locals is not frame.f_globals:
        scopes.append(frame.f_locals)
    for scope in scopes:
        for name, value in scope.items():
            if _easycode_visible(name, value):
                variables[name] = _easycode_trace_value(value)
    return variables


def _easycode_trace(source, inputs_json, max_steps, max_seconds=6.0, prelude=None):
    values = iter(json.loads(inputs_json))
    out = io.StringIO()
    steps = []
    state = {'stopped': False, 'start': time.time(), 'missing_input': False}
    # input() に渡した値が、出力のどこに書かれたか（画面で「←キーボードから入力」の印を付けるため）
    input_spans = []
    # 例外が呼び出し元に伝わる前の状態。finally で値が変わっても巻き戻せる。
    faults = {}
    fault = None
    # 予想と比べる出力には、入力の問いかけと打った文字を含めない。
    printed = []

    def fake_input(prompt=''):
        offset = input_spans[-1][1] + 1 if input_spans else 0
        printed.append(out.getvalue()[offset:])
        out.write(str(prompt))
        try:
            value = next(values)
        except StopIteration:
            # 未入力と、空のまま Enter を押した場合を区別する。
            state['missing_input'] = True
            raise _EasycodeStop()
        start = out.tell()
        out.write(str(value))
        input_spans.append([start, out.tell()])
        out.write('\\n')
        return value

    namespace = {'__name__': '__main__', 'input': fake_input}

    def tracer(frame, event, arg):
        if frame.f_code.co_filename != _EASYCODE_TRACE_FILE:
            return None
        # いちど上限に達したら、実行そのものを打ち切る。
        # ここで止めないと「while True:」のようなコードで画面が固まってしまう。
        if state['stopped'] or state['missing_input']:
            raise _EasycodeStop()
        if event == 'exception':
            tb = arg[2]
            faults[id(tb)] = {'line': frame.f_lineno, 'func': frame.f_code.co_name,
                              'vars': _easycode_scope(frame)}
        if event in ('line', 'return'):
            if len(steps) >= max_steps or (time.time() - state['start']) > max_seconds:
                state['stopped'] = True
                raise _EasycodeStop()
            steps.append({
                'line': frame.f_lineno,
                'event': event,
                'func': frame.f_code.co_name,
                'vars': _easycode_scope(frame),
                'output': out.getvalue(),
            })
        return tracer

    error = None
    stdout = sys.stdout
    try:
        compiled = compile(source, _EASYCODE_TRACE_FILE, 'exec')
    except SyntaxError as e:
        return json.dumps({
            'steps': [],
            'error': '文法エラー: {} ({} 行目)'.format(e.msg, e.lineno),
            'syntax': {'type': type(e).__name__, 'line': e.lineno, 'message': e.msg},
            'truncated': False,
        })

    sys.stdout = out
    sys.settrace(tracer)
    try:
        # 問題が用意した関数や乱数の種は、学習者の行番号に含めない。
        if prelude:
            exec(compile(prelude, '<easycode-prelude>', 'exec'), namespace)
        exec(compiled, namespace)
    except _EasycodeStop:
        pass
    except Exception as e:
        error = '{}: {}'.format(type(e).__name__, e)
        tb = e.__traceback__
        while tb:
            if tb.tb_frame.f_code.co_filename == _EASYCODE_TRACE_FILE:
                fault = faults.get(id(tb)) or {
                    'line': tb.tb_lineno, 'func': tb.tb_frame.f_code.co_name,
                    'vars': _easycode_scope(tb.tb_frame)}
            tb = tb.tb_next
        # 例外の伝播でも return が来る。正常に戻ったような停止点は作らない。
        while steps and steps[-1]['event'] == 'return':
            steps.pop()
    finally:
        sys.settrace(None)
        sys.stdout = stdout

    steps.append({
        'line': steps[-1]['line'] if steps else 1,
        'event': 'end',
        'needsInput': len(input_spans) + 1 if state['missing_input'] else None,
        'func': '<module>',
        'vars': {k: _easycode_trace_value(v) for k, v in namespace.items() if _easycode_visible(k, v)},
        'output': out.getvalue(),
    })

    if fault:
        steps[-1].update(fault)
    if state['missing_input'] and len(steps) > 1:
        # 関数の中で止まったときも、入力を求めた行の変数を残す。
        steps[-1]['func'] = steps[-2]['func']
        steps[-1]['vars'] = steps[-2]['vars']
    elif input_spans:
        printed.append(out.getvalue()[input_spans[-1][1] + 1:])
        steps[-1]['printed'] = ''.join(printed)

    return json.dumps({'steps': steps, 'error': error, 'truncated': state['stopped'],
                       'missing_input': state['missing_input'], 'input_spans': input_spans})
`;

const tracerReady = new WeakSet();

/**
 * トレーサーを Pyodide に登録する（初回のみ）
 * @param {object} pyodide
 */
function ensureTracer(pyodide) {
  if (tracerReady.has(pyodide)) return;
  // 通常実行やスケッチと名前を共有しない。たとえば json = 1 が残っていても記録できる。
  pyodide.runPython(`
_ec_trace_scope = {}
exec(${JSON.stringify(TRACER_SOURCE)}, _ec_trace_scope)
_easycode_trace = _ec_trace_scope['_easycode_trace']
del _ec_trace_scope
`);
  tracerReady.add(pyodide);
}

/**
 * コードを最後まで走らせて、1行ごとの記録を作る
 * @param {object} pyodide Pyodide インスタンス
 * @param {string} code Python のソースコード
 * @param {string[]} inputs input() が使う値（上から順に使われる）
 * @param {{prelude?: string|null, maxSteps?: number}} [options] 教材に含まれる準備と記録数
 * @returns {Promise<{steps: object[], error: string|null, truncated: boolean}>}
 */
export async function recordTrace(pyodide, code, inputs = [], { prelude = null, maxSteps = MAX_STEPS } = {}) {
  ensureTracer(pyodide);
  const trace = pyodide.globals.get('_easycode_trace');
  try {
    return JSON.parse(trace(code, JSON.stringify(inputs), maxSteps, MAX_SECONDS, prelude));
  } finally {
    if (trace && trace.destroy) trace.destroy();
  }
}

/**
 * ステップ間で値が変わった変数の名前を返す
 * @param {object|undefined} previous 前のステップの変数
 * @param {object} current 今のステップの変数
 * @returns {Set<string>}
 */
export function changedVariables(previous, current) {
  const changed = new Set();
  if (!previous) {
    Object.keys(current).forEach(name => changed.add(name));
    return changed;
  }
  for (const [name, info] of Object.entries(current)) {
    if (!previous[name] || previous[name].repr !== info.repr) changed.add(name);
  }
  return changed;
}

/**
 * リストや辞書のうち、値が変わった要素のキーを返す
 * @param {object|undefined} previousInfo
 * @param {object} info
 * @returns {Set<string>}
 */
export function changedItems(previousInfo, info) {
  const changed = new Set();
  if (!info.items) return changed;
  const before = new Map((previousInfo && previousInfo.items) || []);

  for (const [key, value] of info.items) {
    if (!before.has(key) || before.get(key) !== value) changed.add(key);
  }
  return changed;
}

/**
 * その行で使われている名前を拾う（表示を光らせるために使う）
 * @param {string} lineText ソースコードの1行
 * @returns {Set<string>}
 */
export function namesInLine(lineText) {
  const names = new Set();
  if (!lineText) return names;
  // 文字列の中身は見ない
  const withoutStrings = lineText.replace(/(['"])(?:\\.|(?!\1)[^\\])*\1/g, ' ');
  // 日本語の名前も拾い、コメントは除く。Python は識別子を NFKC で扱う。
  for (const match of withoutStrings.split('#', 1)[0].matchAll(/[\p{ID_Start}_]\p{ID_Continue}*/gu)) {
    names.add(match[0].normalize('NFKC'));
  }
  return names;
}
