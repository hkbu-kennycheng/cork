'use strict';
// Cork port of Node's lib/internal/errors/error_source.js.
//
// Cork adaptation: Node resolves the failing expression via V8's
// `getErrorSourcePositions` binding (structured stack data) + acorn
// tokenization. JSC exposes no structured stack API, so we parse
// `error.stack` (captured via Error.captureStackTrace with limit 1) for the
// top frame's `file:line:column`, read the source line from disk (fs is a
// Cork builtin), and extract the call expression with a small hand-rolled
// scanner (no acorn vendored in Cork).

const primordials = require('internal/primordials');
const {
  FunctionPrototypeBind,
  StringPrototypeSlice,
} = primordials;

const {
  getSourceMapsSupport,
  findSourceMap,
  getSourceLine,
} = require('internal/source_map/source_map_cache');

// Parse "at fn (file:line:col)" / "at file:line:col" / "file:line:col" frames.
// V8 (Node / host-node harness): "  at fn (file:line:col)" / "  at file:line:col"
const atLineRegExp = /^\s*at\s/;
const lineColRegExp = /^(.*?):(\d+):(\d+)$/;
// JSC (Cork x32 runtime): "fn@file:line:col" / "@file:line:col" / "file:line:col".
// JSC column numbers are byte-offset based (≈ 0-based code-unit offsets),
// unlike V8's 1-based columns; getFirstExpression is tolerant of an
// off-by-one (it returns the trailing close paren in both cases).
const jscFrameRegExp = /^\s*(?:[\w$.<>\[\] ]*?@)?(.*?):(\d+):(\d+)$/;
// Frames from Node/Cork internal modules (node:assert, node:internal/...)
// are skipped when locating the user call site — mirrors Node's
// getErrorSourceLocation, which drops internal frames via V8's structured
// stack data.
const internalFrameRegExp = /(?:^|[\\/(])node:/;

function parseStackFrameLocation(stack) {
  const lines = StringPrototypeSplit(String(stack), '\n');
  // Start at 0: JSC stacks have no "Name: message" header line (the first
  // line IS the frame). V8-format header lines never match the frame
  // regexes, so scanning from 0 is safe for both engines.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let inner = StringPrototypeReplace(line, /^\s+/, '');
    if (atLineRegExp.test(line)) {
      // V8 format: strip leading "at fn (" and trailing ")"
      const parenOpen = StringPrototypeIndexOf(inner, '(');
      if (parenOpen !== -1) {
        const parenClose = StringPrototypeLastIndexOf(inner, ')');
        inner = StringPrototypeSlice(inner, parenOpen + 1, parenClose);
      } else {
        inner = StringPrototypeReplace(inner, /^\s*at\s+/, '');
      }
      // Dynamic frames (anonymous / eval) have no file:line:col;
      // stop here rather than falling through to the outer caller frame.
      if (inner === '<anonymous>' || inner === 'eval') {
        return undefined;
      }
      const m = RegExpPrototypeExec(lineColRegExp, inner);
      if (m === null) continue;
      if (RegExpPrototypeTest(internalFrameRegExp, m[1])) continue;
      return {
        file: m[1],
        lineNumber: Number(m[2]),
        column: Number(m[3]),
      };
    }
    // Dynamic frames (anonymous@ / eval code@) have no file:line:col;
    // stop here rather than falling through to the outer caller frame.
    if (/^\s*(?:anonymous|eval code)@$/.test(inner)) {
      return undefined;
    }
    // JSC format
    const m = RegExpPrototypeExec(jscFrameRegExp, inner);
    if (m === null) continue;
    // Skip internal-module frames (node:assert, node:internal/...): the user
    // call site is the first frame outside Node/Cork internals.
    if (RegExpPrototypeTest(internalFrameRegExp, m[1])) continue;
    return {
      file: m[1],
      lineNumber: Number(m[2]),
      column: Number(m[3]),
    };
  }
  return undefined;
}

const {
  RegExpPrototypeExec,
  RegExpPrototypeTest,
  StringPrototypeReplace,
  StringPrototypeSplit,
  StringPrototypeLastIndexOf,
  StringPrototypeIndexOf,
  StringPrototypeStartsWith,
} = primordials;

// Cached file contents so repeated assertions in the same file don't re-read.
const fileCache = new Map();

function readFileLines(file) {
  if ((file === '[eval]' || file.endsWith('/[eval]')) && typeof globalThis.__corkEvalSource === 'string') {
    return globalThis.__corkEvalSource.split('\n');
  }
  let lines = fileCache.get(file);
  if (lines === undefined) {
    let content;
    try {
      // file:// URLs → file paths
      let path = file;
      if (StringPrototypeStartsWith(path, 'file://')) {
        const { fileURLToPath } = require('url');
        path = fileURLToPath(path);
      }
      content = require('fs').readFileSync(path, 'utf8');
    } catch {
      content = '';
    }
    lines = content.split('\n');
    fileCache.set(file, lines);
  }
  return lines;
}

// Cork adaptation: JSC stack frames report the column of a function CALL's
// opening '(' (1-based), while Node's getFirstExpression expects the start
// column of the callee expression. Walk backward from the '(' over the
// member chain `name ( '.' | '?.' ) name ( ... )*` and return the 1-based
// start of the outermost callee name. If the token before '(' is not a
// member-chain name, leave the column unchanged (safe no-op).
const kCjsWrapperPrefixLen = 62;

function adjustJscColumn(sourceLine, column, lineNumber, file) {
  const tokens = tokenize(sourceLine);
  const findCalleeCol = (col) => {
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].start === col - 1 && tokens[i].type.label === '(') {
        const callee = tokens[i - 1];
        if (callee && callee.type.label === 'name') return callee.start;
        return null;
      }
    }
    return null;
  };
  if (lineNumber === 1 && column > kCjsWrapperPrefixLen) {
    const isEsmFile = file.endsWith('.mjs') ||
      ((file === '[eval]' || file.endsWith('/[eval]')) && globalThis.__corkEvalIsCjs === false);
    if (!isEsmFile) {
      const unshifted = findCalleeCol(column - kCjsWrapperPrefixLen);
      if (unshifted !== null) return unshifted;
    }
  }
  const direct = findCalleeCol(column);
  if (direct !== null) return direct;
  if (lineNumber === 1 && column > kCjsWrapperPrefixLen) {
    return Math.max(0, column - 1 - kCjsWrapperPrefixLen);
  }
  return Math.max(0, column - 1);
}

/**
 * Get the source location of an error. If source map is enabled, resolve the source location
 * based on the source map.
 *
 * The `error.stack` must not have been accessed. The resolution is based on the structured
 * error stack data.
 * @param {Error|object} error An error object, or an object being invoked with ErrorCaptureStackTrace
 * @returns {{sourceLine: string, startColumn: number}|undefined}
 */
function getErrorSourceLocation(error) {
  let stack;
  try {
    stack = error.stack;
  } catch {
    return undefined;
  }
  if (typeof stack !== 'string') return undefined;
  const loc = parseStackFrameLocation(stack);
  const isDynamicFrame = /^\s*(?:anonymous|eval code)@(?:\n|$)/.test(stack);
  if (isDynamicFrame || loc === undefined) {
    const pos = internalBinding('process').getErrorSourcePosition?.();
    if (pos && typeof pos.source === 'string' && pos.line > 0) {
      const lines = StringPrototypeSplit(pos.source, '\n');
      let sourceLine = lines[pos.line - 1];
      if (sourceLine !== undefined) {
        let col = pos.column;
        if (pos.line === 1 && StringPrototypeStartsWith(sourceLine, '(function (exports, require, module, __filename, __dirname) { ')) {
          sourceLine = StringPrototypeSlice(sourceLine, kCjsWrapperPrefixLen);
          col = Math.max(1, col - kCjsWrapperPrefixLen);
        }
        return { sourceLine, startColumn: adjustJscColumn(sourceLine, col, pos.line, pos.url || '[dynamic]') };
      }
    }
  }
  if (loc === undefined) return undefined;

  const { file, lineNumber, column } = loc;

  // Source map is not enabled. Return the source line directly.
  let support;
  try {
    support = getSourceMapsSupport();
  } catch {
    support = { enabled: false };
  }
  if (!support.enabled) {
    const lines = readFileLines(file);
    const sourceLine = lines[lineNumber - 1];
    if (sourceLine === undefined) return undefined;
    // V8 stack columns are 1-based callee-start columns (Node-faithful).
    // JSC columns point at the call's '(' — adjust to the callee start.
    return { sourceLine, startColumn: adjustJscColumn(sourceLine, column, lineNumber, file) };
  }

  const sm = findSourceMap(file);
  if (sm === undefined) {
    return;
  }
  const {
    originalLine,
    originalColumn,
    originalSource,
  } = sm.findEntry(lineNumber - 1, column);
  const originalSourceLine = getSourceLine(sm, originalSource, originalLine, originalColumn);

  if (!originalSourceLine) {
    return;
  }

  return {
    sourceLine: originalSourceLine,
    startColumn: originalColumn,
  };
}

// ---------------------------------------------------------------------------
// Minimal tokenizer (Cork adaptation: Node uses acorn; JSC bundles have no
// acorn dep). We only need enough token classes to implement Node's
// getFirstExpression: name/string/num, member-access tokens (. ? [ ]),
// ( ) ; and a generic "other".
// ---------------------------------------------------------------------------

const IDENT_START = /[A-Za-z_$\u0080-\uFFFF]/;
const IDENT_BODY = /[A-Za-z0-9_$\u0080-\uFFFF]/;

function tokenize(code) {
  const tokens = [];
  let i = 0;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    // whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' ||
        ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    // line comment
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    // block comment
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    // string
    if (ch === '"' || ch === "'") {
      const start = i;
      i++;
      while (i < len && code[i] !== ch) {
        if (code[i] === '\\') i++;
        i++;
      }
      i++;
      tokens.push({ type: { label: 'string' }, start, end: i });
      continue;
    }
    // template literal (treat as string; skip backtick-delimited content
    // naively — nested ${} not supported, good enough for assert call sites)
    if (ch === '`') {
      const start = i;
      i++;
      while (i < len && code[i] !== '`') {
        if (code[i] === '\\') i++;
        i++;
      }
      i++;
      tokens.push({ type: { label: 'string' }, start, end: i });
      continue;
    }
    // number
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i++;
      while (i < len && /[0-9a-fA-FxX._eE+\-]/.test(code[i])) {
        // stop at '+'/'-' unless part of exponent
        const prev = code[i - 1];
        if ((code[i] === '+' || code[i] === '-') &&
            !(prev === 'e' || prev === 'E' || prev === 'x' || prev === 'X')) break;
        i++;
      }
      tokens.push({ type: { label: 'num' }, start, end: i });
      continue;
    }
    // identifier / keyword
    if (IDENT_START.test(ch)) {
      const start = i;
      i++;
      while (i < len && IDENT_BODY.test(code[i])) i++;
      tokens.push({ type: { label: 'name' }, start, end: i });
      continue;
    }
    // punctuation
    if (ch === '.') {
      // ?. handled below; plain '.'
      tokens.push({ type: { label: '.' }, start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === '?') {
      if (code[i + 1] === '.') {
        tokens.push({ type: { label: '?.' }, start: i, end: i + 2 });
        i += 2;
        continue;
      }
      tokens.push({ type: { label: '?' }, start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === '[') { tokens.push({ type: { label: '[' }, start: i, end: i + 1 }); i++; continue; }
    if (ch === ']') { tokens.push({ type: { label: ']' }, start: i, end: i + 1 }); i++; continue; }
    if (ch === '(') { tokens.push({ type: { label: '(' }, start: i, end: i + 1 }); i++; continue; }
    if (ch === ')') { tokens.push({ type: { label: ')' }, start: i, end: i + 1 }); i++; continue; }
    if (ch === ';') { tokens.push({ type: { label: ';' }, start: i, end: i + 1 }); i++; continue; }
    // regex literal detection is hard; treat '/' as generic punctuation
    tokens.push({ type: { label: 'punct' }, start: i, end: i + 1 });
    i++;
  }
  return tokens;
}

const memberAccessTokens = ['.', '?.', '[', ']'];
const memberNameTokens = ['name', 'string', 'num'];

/**
 * Get the first expression in a code string at the startColumn.
 * @param {string} code source code line
 * @param {number} startColumn which column the error is constructed
 * @returns {string}
 */
function getFirstExpression(code, startColumn) {
  // Cork adaptation: Node's startColumn is 1-based (V8 positions). Our
  // stack-parse yields V8-style 1-based columns.
  const tokens = tokenize(code);

  let lastToken;
  let firstMemberAccessNameToken;
  let terminatingCol;
  let parenLvl = 0;
  // Tokenize the line to locate the expression at the startColumn.
  // The source line may be an incomplete JavaScript source, so do not parse the source line.
  for (const token of tokens) {
    // Peek before the startColumn.
    if (token.start < startColumn) {
      // There is a semicolon. This is a statement before the startColumn, so reset the memo.
      if (token.type.label === ';') {
        firstMemberAccessNameToken = null;
        continue;
      }
      // Try to memo the member access expressions before the startColumn, so that the
      // returned source code contains more info:
      //   assert.ok(value)
      //          ^ startColumn
      // The member expression can also be like
      //   assert['ok'](value) or assert?.ok(value)
      //               ^ startColumn      ^ startColumn
      if (memberAccessTokens.includes(token.type.label) && lastToken?.type.label === 'name') {
        // First member access name token must be a 'name'.
        firstMemberAccessNameToken ??= lastToken;
      } else if (!memberAccessTokens.includes(token.type.label) &&
        !memberNameTokens.includes(token.type.label)) {
        // Reset the memo if it is not a simple member access.
        // For example: assert[(() => 'ok')()](value)
        //                                    ^ startColumn
        firstMemberAccessNameToken = null;
      }
      lastToken = token;
      continue;
    }
    // Now after the startColumn, this must be an expression.
    if (token.type.label === '(') {
      parenLvl++;
      continue;
    }
    if (token.type.label === ')') {
      parenLvl--;
      if (parenLvl === 0) {
        // A matched closing parenthesis found after the startColumn,
        // terminate here. Include the token.
        //   (assert.ok(false), assert.ok(true))
        //           ^ startColumn
        terminatingCol = token.start + 1;
        break;
      }
      continue;
    }
    if (token.type.label === ';') {
      // A semicolon found after the startColumn, terminate here.
      //   assert.ok(false); assert.ok(true));
      //          ^ startColumn
      terminatingCol = token;
      break;
    }
    // If no semicolon found after the startColumn. The string after the
    // startColumn must be the expression.
    //   assert.ok(false)
    //          ^ startColumn
  }
  const start = firstMemberAccessNameToken?.start ?? startColumn;
  return StringPrototypeSlice(code, start, terminatingCol);
}

/**
 * Get the source expression of an error. If source map is enabled, resolve the source location
 * based on the source map.
 *
 * The `error.stack` must not have been accessed, or the source location may be incorrect. The
 * resolution is based on the structured error stack data.
 * @param {Error|object} error An error object, or an object being invoked with ErrorCaptureStackTrace
 * @returns {string|undefined}
 */
function getErrorSourceExpression(error) {
  const loc = getErrorSourceLocation(error);
  if (loc === undefined) {
    return;
  }
  const { sourceLine, startColumn } = loc;
  return getFirstExpression(sourceLine, startColumn);
}

module.exports = {
  getErrorSourceLocation,
  getErrorSourceExpression,
};
