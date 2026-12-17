// Rewrites upstream responses back into gateway lane identity (`lane:*`),
// stripping internal routing metadata (`_routed_via`, `provider`) and
// scrubbing upstream profile chain / embedding family / provider names from
// errors while keeping usage payloads and non-routing fields intact.
import type { LaneEndpoint } from '../config.js';

export interface RewriteContext {
  laneId: string;
  endpoint: LaneEndpoint;
  upstreamTarget: string | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripUpstreamPrefix(upstreamTarget: string | null): string | null {
  if (!upstreamTarget) return null;
  return upstreamTarget.startsWith('auto:') ? upstreamTarget.slice(5) : upstreamTarget;
}

export function rewriteErrorMessage(message: string, ctx: RewriteContext): string {
  let out = message;
  const rawChain = stripUpstreamPrefix(ctx.upstreamTarget);

  if (rawChain) {
    out = out.replace(
      new RegExp(`\\bprofile\\s+['"]${escapeRegExp(rawChain)}['"]`, 'gi'),
      `Lane '${ctx.laneId}'`,
    );
    out = out.replace(
      new RegExp(`unknown\\s+(?:embedding\\s+)?(?:family|model)\\s+['"]${escapeRegExp(rawChain)}['"]`, 'gi'),
      `Unknown lane '${ctx.laneId}'`,
    );
    out = out.replace(
      new RegExp(`(?:embedding\\s+)?family\\s+['"]${escapeRegExp(rawChain)}['"]`, 'gi'),
      `lane '${ctx.laneId}'`,
    );
  }

  // Catch any gateway profile or embedding family wording even if the target varied.
  out = out.replace(/\bprofile\s+['"]gw-[^'"]+['"]/gi, `Lane '${ctx.laneId}'`);
  out = out.replace(/unknown\s+(?:embedding\s+)?(?:family|model)\s+['"][^'"]+['"]/gi, `Unknown lane '${ctx.laneId}'`);

  // Replace upstream-suggested `'auto'` fallback guidance & dashboard phrasing with gateway lane guidance.
  out = out.replace(
    /Use\s+'auto'\s+for\s+the\s+default\s+profile,\s+or\s+call\s+\/v1\/models\s+for\s+available\s+options\.?/gi,
    'Call /v1/models for available lanes.',
  );
  out = out.replace(
    /Use\s+'auto',\s+a\s+family\s+name,\s+or\s+a\s+provider\s+model\s+id\.?/gi,
    'Call /v1/models for available lanes.',
  );
  out = out.replace(/\s*Add models to this profile in the dashboard\.?/gi, '');

  // Redact upstream provider display name in `Provider error (<name>): ...`.
  out = out.replace(/provider error\s*\([^)]+\)\s*:?/gi, 'Upstream provider error:');

  // Scrub any literal upstream chain/family token still visible inside quotes or identifiers.
  if (ctx.upstreamTarget && ctx.upstreamTarget !== ctx.laneId && ctx.upstreamTarget.startsWith('auto:')) {
    out = out.replace(new RegExp(escapeRegExp(ctx.upstreamTarget), 'g'), ctx.laneId);
  }
  if (rawChain && rawChain !== ctx.laneId) {
    const quoted = new RegExp(`(['"])${escapeRegExp(rawChain)}\\1`, 'g');
    out = out.replace(quoted, `$1${ctx.laneId}$1`);
    if (rawChain.startsWith('gw') || rawChain.includes('-')) {
      out = out.replace(new RegExp(`\\b${escapeRegExp(rawChain)}\\b`, 'g'), ctx.laneId);
    }
  }

  return out;
}

function scrubRoutingFields(obj: Record<string, unknown>, ctx: RewriteContext): void {
  if ('_routed_via' in obj) delete obj._routed_via;
  if ('provider' in obj) delete obj.provider;
  if ('model' in obj && typeof obj.model === 'string') {
    obj.model = ctx.laneId;
  }
}

export function rewriteJsonObject(obj: Record<string, unknown>, ctx: RewriteContext): Record<string, unknown> {
  scrubRoutingFields(obj, ctx);

  if (Array.isArray(obj.data)) {
    for (const item of obj.data) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        scrubRoutingFields(item as Record<string, unknown>, ctx);
      }
    }
  }

  if (obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
    const err = obj.error as Record<string, unknown>;
    delete err._routed_via;
    delete err.provider;
    delete err.platform;
    delete err.upstream_model;
    if (typeof err.model === 'string') {
      err.model = ctx.laneId;
    }
    if (typeof err.message === 'string') {
      err.message = rewriteErrorMessage(err.message, ctx);
    }
  }

  if (typeof obj.message === 'string' && !('choices' in obj)) {
    obj.message = rewriteErrorMessage(obj.message, ctx);
  }

  return obj;
}

export function rewriteJsonResponseBody(buf: Buffer, ctx: RewriteContext): Buffer | null {
  if (buf.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const rewritten = rewriteJsonObject(parsed as Record<string, unknown>, ctx);
  return Buffer.from(JSON.stringify(rewritten), 'utf8');
}

export function rewriteSseLine(rawLine: string, ctx: RewriteContext): string {
  let eol = '';
  let body = rawLine;
  if (body.endsWith('\r\n')) {
    eol = '\r\n';
    body = body.slice(0, -2);
  } else if (body.endsWith('\n')) {
    eol = '\n';
    body = body.slice(0, -1);
  } else if (body.endsWith('\r')) {
    eol = '\r';
    body = body.slice(0, -1);
  }

  const trimmed = body.trimStart();
  if (!trimmed.startsWith('data:')) {
    return rawLine;
  }

  const payload = trimmed.slice(5).trim();
  if (!payload || payload === '[DONE]') {
    return rawLine;
  }

  try {
    const parsed = JSON.parse(payload) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rawLine;
    }
    const rewritten = rewriteJsonObject(parsed as Record<string, unknown>, ctx);
    return `data: ${JSON.stringify(rewritten)}${eol}`;
  } catch {
    return rawLine;
  }
}
