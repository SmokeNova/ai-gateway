// Response tap and optional `lane:*` response rewriter on `res.writeHead` /
// `res.write` / `res.end`. Captures token usage, SSE `stream_error` frames,
// final HTTP status, and client aborts without buffering large streams.
import type { OutgoingHttpHeaders } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import type { Response } from 'express';
import type { Db } from '../../db/types.js';
import { completeRequest, type GatewayOutcome } from '../request-log.js';
import {
  rewriteJsonResponseBody,
  rewriteSseLine,
  type RewriteContext,
} from './response-rewrite.js';

export interface ResponseTapOptions {
  db: Db;
  requestId: string;
  admittedAtMs: number;
  rewrite?: RewriteContext;
}

const MAX_JSON_TAP_BYTES = 4 * 1024 * 1024;
const MAX_SSE_LINE_CHARS = 64 * 1024;

type WriteHeadHeaders = OutgoingHttpHeaders | readonly string[];

interface PendingWriteHead {
  statusCode: number;
  statusMessage?: string;
  headers?: WriteHeadHeaders;
}

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer | null {
  if (chunk === undefined || chunk === null) return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding ?? 'utf8');
  return null;
}

function extractHeaderCaseInsensitive(headers: WriteHeadHeaders | undefined, target: string): string {
  if (!headers) return '';
  const needle = target.toLowerCase();
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === needle) {
        return String(headers[i + 1]);
      }
    }
    return '';
  }
  for (const [k, v] of Object.entries(headers as OutgoingHttpHeaders)) {
    if (k.toLowerCase() === needle && v !== undefined) {
      return Array.isArray(v) ? v.join(', ') : String(v);
    }
  }
  return '';
}

function withoutContentLength(headers: WriteHeadHeaders | undefined): WriteHeadHeaders | undefined {
  if (!headers) return headers;
  if (Array.isArray(headers)) {
    const out: string[] = [];
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === 'content-length') continue;
      out.push(String(headers[i]), String(headers[i + 1]));
    }
    return out;
  }
  const copy: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers as OutgoingHttpHeaders)) {
    if (k.toLowerCase() === 'content-length') continue;
    copy[k] = v;
  }
  return copy;
}

function extractUsage(obj: unknown): { promptTokens: number; completionTokens: number } | null {
  if (!obj || typeof obj !== 'object') return null;
  const usage = (obj as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown };
  const prompt = typeof u.prompt_tokens === 'number' && Number.isFinite(u.prompt_tokens) ? u.prompt_tokens : 0;
  const completion = typeof u.completion_tokens === 'number' && Number.isFinite(u.completion_tokens) ? u.completion_tokens : 0;
  if (prompt === 0 && completion === 0 && u.prompt_tokens === undefined && u.completion_tokens === undefined) {
    return null;
  }
  return { promptTokens: prompt, completionTokens: completion };
}

function extractErrorCode(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const err = (obj as { error?: unknown }).error;
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; type?: unknown };
  if (typeof e.code === 'string' && e.code.length > 0) return e.code;
  if (typeof e.type === 'string' && e.type.length > 0) return e.type;
  return null;
}

export function installResponseTap(res: Response, opts: ResponseTapOptions): void {
  const { db, requestId, admittedAtMs, rewrite } = opts;
  let promptTokens = 0;
  let completionTokens = 0;
  let sawStreamError = false;
  let errorCode: string | null = null;
  let mode: 'unknown' | 'sse' | 'json' | 'other' = 'unknown';

  let sseBuffer = '';
  const sseDecoder = new StringDecoder('utf8');
  const jsonChunks: Buffer[] = [];
  let jsonBytes = 0;
  let jsonOverflow = false;
  let tailText = '';
  let jsonAlreadyParsed = false;
  let pendingWriteHead: PendingWriteHead | null = null;

  const classifyContentType = (ct: string, ce = ''): 'sse' | 'json' | 'other' => {
    const encoding = ce.trim().toLowerCase();
    if (encoding && encoding !== 'identity') return 'other';
    const lower = ct.toLowerCase();
    if (lower.includes('text/event-stream')) return 'sse';
    if (lower.includes('application/json') || lower.includes('+json') || lower === '') return 'json';
    return 'other';
  };

  const detectMode = (): 'sse' | 'json' | 'other' => {
    if (mode !== 'unknown') return mode;
    const headerCt = res.getHeader('content-type');
    const headerCe = res.getHeader('content-encoding');
    const ct = headerCt !== undefined
      ? String(headerCt)
      : extractHeaderCaseInsensitive(pendingWriteHead?.headers, 'content-type');
    const ce = headerCe !== undefined
      ? String(headerCe)
      : extractHeaderCaseInsensitive(pendingWriteHead?.headers, 'content-encoding');
    mode = classifyContentType(ct, ce);
    return mode;
  };

  const inspectSseLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      const usage = extractUsage(parsed);
      if (usage) {
        promptTokens = usage.promptTokens;
        completionTokens = usage.completionTokens;
      }
      const err = parsed.error as { type?: unknown } | undefined;
      if (err && err.type === 'stream_error') {
        sawStreamError = true;
        errorCode = 'stream_error';
      }
    } catch {
      // Ignore partial or non-JSON frames
    }
  };

  const tapJsonBuffer = (buf: Buffer) => {
    if (buf.length === 0) return;
    try {
      const parsed = JSON.parse(buf.toString('utf8'));
      const usage = extractUsage(parsed);
      if (usage) {
        promptTokens = usage.promptTokens;
        completionTokens = usage.completionTokens;
      }
      if ((res.statusCode || 200) >= 400) {
        errorCode = extractErrorCode(parsed) ?? errorCode;
      }
    } catch {
      // Non-JSON response even with json/empty content-type
    }
  };

  const feedChunkNoRewrite = (chunk: unknown, encoding?: BufferEncoding) => {
    const buf = toBuffer(chunk, encoding);
    if (!buf || buf.length === 0) return;
    const currentMode = detectMode();
    if (currentMode === 'sse') {
      sseBuffer += buf.toString('utf8');
      let nl = sseBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = sseBuffer.slice(0, nl);
        sseBuffer = sseBuffer.slice(nl + 1);
        inspectSseLine(line);
        nl = sseBuffer.indexOf('\n');
      }
      if (sseBuffer.length > MAX_SSE_LINE_CHARS) {
        sseBuffer = sseBuffer.slice(-MAX_SSE_LINE_CHARS);
      }
      return;
    }

    if (currentMode === 'json') {
      if (!jsonOverflow && jsonBytes + buf.length <= MAX_JSON_TAP_BYTES) {
        jsonChunks.push(buf);
        jsonBytes += buf.length;
      } else {
        jsonOverflow = true;
        jsonChunks.length = 0;
        tailText = (tailText + buf.toString('utf8')).slice(-4096);
      }
    }
  };

  const parseSummaryOnFinalize = () => {
    if (mode === 'sse') {
      if (sseBuffer.trim().length > 0) {
        inspectSseLine(sseBuffer);
        sseBuffer = '';
      }
      return;
    }
    if (mode !== 'json' || jsonAlreadyParsed) return;
    if (!jsonOverflow && jsonChunks.length > 0) {
      tapJsonBuffer(Buffer.concat(jsonChunks));
      jsonChunks.length = 0;
    } else if (jsonOverflow && tailText) {
      const m = tailText.match(/"usage"\s*:\s*\{[^}]*\}/);
      if (m) {
        try {
          const parsed = JSON.parse(`{${m[0]}}`);
          const usage = extractUsage(parsed);
          if (usage) {
            promptTokens = usage.promptTokens;
            completionTokens = usage.completionTokens;
          }
        } catch {
          // ignore
        }
      }
    }
  };

  let finalized = false;
  const finalize = (finishedNaturally: boolean) => {
    if (finalized) return;
    finalized = true;
    parseSummaryOnFinalize();

    const statusCode = res.statusCode || 200;
    let outcome: GatewayOutcome;
    if (!finishedNaturally && !res.writableFinished) {
      outcome = 'client_abort';
      errorCode ??= 'client_abort';
    } else if (sawStreamError) {
      outcome = 'stream_error';
      errorCode = 'stream_error';
    } else if (statusCode >= 200 && statusCode < 300) {
      outcome = 'ok';
    } else if (statusCode >= 500 || statusCode === 429) {
      outcome = 'upstream_error';
    } else {
      outcome = 'client_error';
    }

    try {
      completeRequest(db, requestId, {
        finishedAtMs: Date.now(),
        admittedAtMs,
        statusCode,
        outcome,
        errorCode,
        promptTokens,
        completionTokens,
      });
    } catch {
      // Best effort: DB may already be closed during test teardown or shutdown.
    }
  };

  const originalWriteHead = res.writeHead.bind(res);
  const originalFlushHeaders = res.flushHeaders.bind(res);
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);

  const restoreWriteHead = () => {
    res.writeHead = originalWriteHead;
    res.flushHeaders = originalFlushHeaders;
  };

  const flushPendingWriteHead = (dropContentLength: boolean) => {
    restoreWriteHead();
    const pending = pendingWriteHead;
    if (!pending) return;
    pendingWriteHead = null;
    const headers = dropContentLength ? withoutContentLength(pending.headers) : pending.headers;
    const args: unknown[] = [pending.statusCode];
    if (pending.statusMessage !== undefined) args.push(pending.statusMessage);
    if (headers !== undefined) args.push(headers);
    (originalWriteHead as (...a: unknown[]) => Response)(...args);
  };

  if (!rewrite) {
    res.write = function tappedWrite(chunk: unknown, ...rest: unknown[]) {
      const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined;
      feedChunkNoRewrite(chunk, encoding);
      return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    } as Response['write'];

    res.end = function tappedEnd(chunk?: unknown, ...rest: unknown[]) {
      const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined;
      if (typeof chunk !== 'function') feedChunkNoRewrite(chunk, encoding);
      // Finalize synchronously before releasing the socket so callers immediately
      // observing the HTTP response also see the finished log row.
      const ret = (originalEnd as (...args: unknown[]) => Response)(chunk, ...rest);
      finalize(true);
      return ret;
    } as Response['end'];

    res.once('finish', () => finalize(true));
    res.once('close', () => finalize(res.writableFinished));
    return;
  }

  // Rewriting enabled: hold JSON writeHead/body up to MAX_JSON_TAP_BYTES to keep
  // Content-Length accurate, while streaming SSE line-by-line immediately.
  res.writeHead = function tappedWriteHead(
    statusCode: number,
    statusMessageOrHeaders?: string | WriteHeadHeaders,
    maybeHeaders?: WriteHeadHeaders,
  ) {
    const statusMessage = typeof statusMessageOrHeaders === 'string' ? statusMessageOrHeaders : undefined;
    const headers = typeof statusMessageOrHeaders === 'string' ? maybeHeaders : statusMessageOrHeaders;
    const explicitCt = extractHeaderCaseInsensitive(headers, 'content-type');
    const explicitCe = extractHeaderCaseInsensitive(headers, 'content-encoding');
    const ct = explicitCt || String(res.getHeader('content-type') ?? '');
    const ce = explicitCe || String(res.getHeader('content-encoding') ?? '');
    const inferred = classifyContentType(ct, ce);
    res.statusCode = statusCode;

    if (inferred === 'sse' || inferred === 'other') {
      mode = inferred;
      restoreWriteHead();
      if (inferred === 'sse' && !res.headersSent) {
        res.removeHeader('Content-Length');
      }
      const nextHeaders = inferred === 'sse' ? withoutContentLength(headers) : headers;
      const args: unknown[] = [statusCode];
      if (statusMessage !== undefined) args.push(statusMessage);
      if (nextHeaders !== undefined) args.push(nextHeaders);
      return (originalWriteHead as (...a: unknown[]) => Response)(...args);
    }

    pendingWriteHead = { statusCode, statusMessage, headers };
    return res;
  } as Response['writeHead'];

  res.flushHeaders = function tappedFlushHeaders() {
    const currentMode = detectMode();
    if (currentMode === 'json' && !jsonOverflow) {
      jsonOverflow = true;
      flushPendingWriteHead(false);
      for (const c of jsonChunks) {
        (originalWrite as (...a: unknown[]) => boolean)(c);
      }
      jsonChunks.length = 0;
    } else {
      if (currentMode === 'sse' && !res.headersSent) {
        res.removeHeader('Content-Length');
      }
      flushPendingWriteHead(currentMode === 'sse');
    }
    originalFlushHeaders();
  };

  const writeSseChunk = (buf: Buffer | null, isEnd: boolean) => {
    if (!res.headersSent) {
      res.removeHeader('Content-Length');
    }
    flushPendingWriteHead(true);
    if (buf && buf.length > 0) {
      sseBuffer += sseDecoder.write(buf);
    }
    if (isEnd) {
      sseBuffer += sseDecoder.end();
    }

    let ok = true;
    let nl = sseBuffer.indexOf('\n');
    while (nl !== -1) {
      const rawLine = sseBuffer.slice(0, nl + 1);
      sseBuffer = sseBuffer.slice(nl + 1);
      const rewritten = rewriteSseLine(rawLine, rewrite);
      inspectSseLine(rewritten);
      ok = (originalWrite as (...a: unknown[]) => boolean)(rewritten, 'utf8');
      nl = sseBuffer.indexOf('\n');
    }

    if (isEnd && sseBuffer.length > 0) {
      const rewritten = rewriteSseLine(sseBuffer, rewrite);
      sseBuffer = '';
      inspectSseLine(rewritten);
      ok = (originalWrite as (...a: unknown[]) => boolean)(rewritten, 'utf8');
    } else if (!isEnd && sseBuffer.length > MAX_SSE_LINE_CHARS) {
      ok = (originalWrite as (...a: unknown[]) => boolean)(sseBuffer, 'utf8');
      sseBuffer = '';
    }
    return ok;
  };

  res.write = function tappedWrite(chunk: unknown, ...rest: unknown[]) {
    const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined;
    const cb = rest.find(arg => typeof arg === 'function') as ((err?: Error | null) => void) | undefined;
    const buf = toBuffer(chunk, encoding);
    const currentMode = detectMode();

    if (currentMode === 'sse') {
      const ok = writeSseChunk(buf, false);
      if (cb) cb(null);
      return ok;
    }

    if (currentMode === 'json') {
      if (!buf || buf.length === 0) {
        if (cb) cb(null);
        return true;
      }
      if (!jsonOverflow && jsonBytes + buf.length <= MAX_JSON_TAP_BYTES) {
        jsonChunks.push(buf);
        jsonBytes += buf.length;
        if (cb) cb(null);
        return true;
      }
      flushPendingWriteHead(false);
      if (!jsonOverflow) {
        for (const buffered of jsonChunks) {
          (originalWrite as (...a: unknown[]) => boolean)(buffered);
        }
        jsonChunks.length = 0;
        jsonOverflow = true;
      }
      tailText = (tailText + buf.toString('utf8')).slice(-4096);
      return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }

    flushPendingWriteHead(false);
    return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  } as Response['write'];

  res.end = function tappedEnd(chunk?: unknown, ...rest: unknown[]) {
    const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined;
    const cb = typeof chunk === 'function'
      ? (chunk as () => void)
      : (rest.find(arg => typeof arg === 'function') as (() => void) | undefined);
    const hasData = chunk !== undefined && chunk !== null && typeof chunk !== 'function';
    const buf = hasData ? toBuffer(chunk, encoding) : null;
    const currentMode = detectMode();

    if (currentMode === 'sse') {
      writeSseChunk(buf, true);
      const ret = (originalEnd as (...args: unknown[]) => Response)(...(cb ? [cb] : []));
      finalize(true);
      return ret;
    }

    if (currentMode === 'json' && !jsonOverflow) {
      if (buf && buf.length > 0) {
        if (jsonBytes + buf.length <= MAX_JSON_TAP_BYTES) {
          jsonChunks.push(buf);
          jsonBytes += buf.length;
        } else {
          flushPendingWriteHead(false);
          for (const buffered of jsonChunks) {
            (originalWrite as (...a: unknown[]) => boolean)(buffered);
          }
          jsonChunks.length = 0;
          jsonOverflow = true;
          tailText = (tailText + buf.toString('utf8')).slice(-4096);
          const ret = (originalEnd as (...args: unknown[]) => Response)(chunk, ...rest);
          finalize(true);
          return ret;
        }
      }

      const rawBuf = jsonChunks.length > 0 ? Buffer.concat(jsonChunks) : Buffer.alloc(0);
      jsonChunks.length = 0;
      tapJsonBuffer(rawBuf);
      jsonAlreadyParsed = true;

      const rewritten = rewriteJsonResponseBody(rawBuf, rewrite);
      const outBuf = rewritten ?? rawBuf;
      if (rewritten && !res.headersSent) {
        res.setHeader('Content-Length', String(outBuf.length));
      }
      flushPendingWriteHead(Boolean(rewritten));

      const args: unknown[] = [];
      if (outBuf.length > 0 || hasData) args.push(outBuf);
      if (cb) args.push(cb);
      const ret = (originalEnd as (...a: unknown[]) => Response)(...args);
      finalize(true);
      return ret;
    }

    flushPendingWriteHead(false);
    if (currentMode === 'json' && buf && buf.length > 0) {
      tailText = (tailText + buf.toString('utf8')).slice(-4096);
    }
    const ret = (originalEnd as (...args: unknown[]) => Response)(chunk, ...rest);
    finalize(true);
    return ret;
  } as Response['end'];

  res.once('finish', () => finalize(true));
  res.once('close', () => finalize(res.writableFinished));
}
