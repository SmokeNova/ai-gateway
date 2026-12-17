// Non-buffering response tap on `res.write` / `res.end` to capture token usage,
// SSE `stream_error` frames, final HTTP status, and client aborts.
import type { Response } from 'express';
import type { Db } from '../../db/types.js';
import { completeRequest, type GatewayOutcome } from '../request-log.js';

export interface ResponseTapOptions {
  db: Db;
  requestId: string;
  admittedAtMs: number;
}

const MAX_JSON_TAP_BYTES = 4 * 1024 * 1024;
const MAX_SSE_LINE_CHARS = 64 * 1024;

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer | null {
  if (chunk === undefined || chunk === null) return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding ?? 'utf8');
  return null;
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
  const { db, requestId, admittedAtMs } = opts;
  let promptTokens = 0;
  let completionTokens = 0;
  let sawStreamError = false;
  let errorCode: string | null = null;
  let mode: 'unknown' | 'sse' | 'json' | 'other' = 'unknown';

  let sseBuffer = '';
  const jsonChunks: Buffer[] = [];
  let jsonBytes = 0;
  let jsonOverflow = false;
  let tailText = '';

  const detectMode = (): 'sse' | 'json' | 'other' => {
    if (mode !== 'unknown') return mode;
    const ct = String(res.getHeader('content-type') ?? '').toLowerCase();
    if (ct.includes('text/event-stream')) mode = 'sse';
    else if (ct.includes('application/json') || ct.includes('+json') || ct === '') mode = 'json';
    else mode = 'other';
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

  const feedChunk = (chunk: unknown, encoding?: BufferEncoding) => {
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

  const parseJsonSummary = () => {
    if (mode === 'sse') {
      if (sseBuffer.trim().length > 0) {
        inspectSseLine(sseBuffer);
        sseBuffer = '';
      }
      return;
    }
    if (mode !== 'json') return;
    if (!jsonOverflow && jsonChunks.length > 0) {
      try {
        const parsed = JSON.parse(Buffer.concat(jsonChunks).toString('utf8'));
        const usage = extractUsage(parsed);
        if (usage) {
          promptTokens = usage.promptTokens;
          completionTokens = usage.completionTokens;
        }
        if (res.statusCode >= 400) {
          errorCode = extractErrorCode(parsed) ?? errorCode;
        }
      } catch {
        // Non-JSON response even with json/empty content-type
      }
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
    parseJsonSummary();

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

  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);

  res.write = function tappedWrite(chunk: unknown, ...rest: unknown[]) {
    const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined;
    feedChunk(chunk, encoding);
    return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  } as Response['write'];

  res.end = function tappedEnd(chunk?: unknown, ...rest: unknown[]) {
    const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined;
    if (typeof chunk !== 'function') feedChunk(chunk, encoding);
    // Finalize synchronously before releasing the socket so callers immediately
    // observing the HTTP response also see the finished log row.
    const ret = (originalEnd as (...args: unknown[]) => Response)(chunk, ...rest);
    finalize(true);
    return ret;
  } as Response['end'];

  res.once('finish', () => finalize(true));
  res.once('close', () => finalize(res.writableFinished));
}
