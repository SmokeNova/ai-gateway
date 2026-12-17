// The gateway gate: the first middleware every request meets in server mode.
//
// It runs before anything upstream does (host guard, helmet, CORS, body
// parsers, rate limiters, routers), so on the public port a request without a
// valid app key is rejected before its body is read. See
// docs/gateway/milestones/M1.md for the full flow.
import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getDb } from '../../db/index.js';
import { createProxyRateLimiter } from '../../middleware/rateLimit.js';
import type { GatewayConfig } from '../config.js';
import { admitRequest, checkLimits } from '../limits.js';
import { logRejectedRequest } from '../request-log.js';
import { authenticateApp } from './auth.js';
import { sendGatewayError, sendNotFound } from './errors.js';
import { neutraliseRequestHeaders, stripInternalResponseHeaders } from './headers.js';
import { allowedEndpoints, resolveLane } from './lanes.js';
import { checkLaneModalities } from './modality.js';
import { installResponseTap } from './response-tap.js';
import { isBlockedEverywhere, matchPublicRoute, type PublicRoute } from './routes.js';

export interface GateOptions {
  adminPort: number;
  config: GatewayConfig;
  /** Per-IP flood limit on the public port (excluding /livez); 0 disables. */
  publicIpRpm?: number;
}

export type PortRole = 'admin' | 'public';

/** Deny-by-default: only the configured admin port gets the admin role. */
export function portRole(req: Request, adminPort: number): PortRole {
  return req.socket.localPort === adminPort ? 'admin' : 'public';
}

export function createGate(options: GateOptions): RequestHandler {
  const { adminPort, config } = options;
  const ipLimiter = (options.publicIpRpm ?? 0) > 0
    ? createProxyRateLimiter(options.publicIpRpm)
    : null;
  const jsonParsers = new Map<number, RequestHandler>();
  const jsonParser = (limit: number): RequestHandler => {
    let parser = jsonParsers.get(limit);
    if (!parser) {
      parser = express.json({ limit });
      jsonParsers.set(limit, parser);
    }
    return parser;
  };

  return function gatewayGate(req: Request, res: Response, next: NextFunction) {
    const url = req.originalUrl ?? req.url;
    if (isBlockedEverywhere(url)) return sendNotFound(res);
    if (portRole(req, adminPort) === 'admin') return next();
    handlePublic(req, res, next, url, config, jsonParser, ipLimiter);
  };
}

function handlePublic(
  req: Request,
  res: Response,
  next: NextFunction,
  url: string,
  config: GatewayConfig,
  jsonParser: (limit: number) => RequestHandler,
  ipLimiter: RequestHandler | null,
): void {
  const route = matchPublicRoute(req.method, url);
  if (route?.endpoint === 'livez') {
    stripInternalResponseHeaders(res);
    res.status(200).json({ status: 'ok' });
    return;
  }

  const runAfterIpLimit = () => {
    if (!route) return sendNotFound(res);
    if (route.endpoint === 'livez') return;
    stripInternalResponseHeaders(res);

    if (!bodyWithinLimit(req, route)) {
      return sendGatewayError(res, 413, 'request_too_large', 'body_too_large',
        `Request body exceeds the ${Math.round(route.bodyLimitBytes / (1024 * 1024))} MB limit for ${route.path}`);
    }

    // Compressed request bodies are not supported: they'd be inflated past the
    // Content-Length check above.
    const encoding = String(req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
    if (route.method === 'POST' && encoding !== 'identity') {
      return sendGatewayError(res, 415, 'invalid_request_error', 'unsupported_encoding',
        'Compressed request bodies are not supported (send without Content-Encoding)');
    }

    const auth = authenticateApp(req, config);
    if (!auth.ok) {
      if (auth.reason === 'app_not_configured') {
        return sendGatewayError(res, 403, 'permission_error', 'app_not_configured',
          'This key is valid but has no gateway policy. Add the app to gateway.config.json.');
      }
      if (auth.reason === 'app_ambiguous') {
        return sendGatewayError(res, 403, 'permission_error', 'app_ambiguous',
          'More than one enabled app key has this name; gateway policies need unique names.');
      }
      return sendGatewayError(res, 401, 'authentication_error', 'invalid_api_key', 'Invalid API key');
    }
    const app = auth.app;

    if (route.endpoint === 'models') {
      res.status(200).json({
        object: 'list',
        data: app.policy.lanes.map(id => ({ id, object: 'model', created: 0, owned_by: 'gateway' })),
      });
      return;
    }

    const db = getDb();
    const endpoint = route.endpoint;
    if (!allowedEndpoints(app, config).has(endpoint)) {
      logRejectedRequest(db, {
        profileId: app.profileId,
        lane: null,
        endpoint,
        statusCode: 403,
        errorCode: 'endpoint_not_allowed',
      });
      return sendGatewayError(res, 403, 'permission_error', 'endpoint_not_allowed',
        `This key has no lane for ${route.path}`);
    }

    // Reject over-limit apps BEFORE reading/parsing the request body.
    const preLimit = checkLimits(db, app.profileId, app.policy);
    if (!preLimit.ok) {
      logRejectedRequest(db, {
        profileId: app.profileId,
        lane: null,
        endpoint,
        statusCode: 429,
        errorCode: preLimit.code,
      });
      return sendGatewayError(res, 429, 'rate_limit_error', preLimit.code, preLimit.message, {
        'Retry-After': String(preLimit.retryAfterSec),
      });
    }

    if (!route.json) {
      const sttLane = app.policy.lanes.find(id => config.lanes[id]?.endpoint === 'transcriptions') ?? null;
      const admitted = admitRequest(db, {
        profileId: app.profileId,
        lane: sttLane,
        endpoint,
        policy: app.policy,
      });
      if (!admitted.ok) {
        return sendGatewayError(res, 429, 'rate_limit_error', admitted.code, admitted.message, {
          'Retry-After': String(admitted.retryAfterSec),
        });
      }
      neutraliseRequestHeaders(req, admitted.requestId);
      const laneId = sttLane ?? 'lane:stt';
      installResponseTap(res, {
        db,
        requestId: admitted.requestId,
        admittedAtMs: admitted.admittedAtMs,
        rewrite: { laneId, endpoint, upstreamTarget: null },
      });
      res.locals.gateway = {
        requestId: admitted.requestId,
        app: app.name,
        profileId: app.profileId,
        lane: laneId,
      };
      return next(); // multipart STT: permitted by path, upstream parses it
    }

    jsonParser(route.bodyLimitBytes)(req, res, (err?: unknown) => {
      if (err) {
        const e = err as { type?: string; status?: number };
        const isTooLarge = e?.type === 'entity.too.large' || e?.status === 413;
        logRejectedRequest(db, {
          profileId: app.profileId,
          lane: null,
          endpoint,
          statusCode: isTooLarge ? 413 : 400,
          errorCode: isTooLarge ? 'body_too_large' : 'invalid_json',
        });
        return sendParseError(res, err);
      }
      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        logRejectedRequest(db, {
          profileId: app.profileId,
          lane: null,
          endpoint,
          statusCode: 400,
          errorCode: 'invalid_body',
        });
        return sendGatewayError(res, 400, 'invalid_request_error', 'invalid_body',
          'Request body must be a JSON object (Content-Type: application/json)');
      }
      const lane = resolveLane(body.model, endpoint, app, config);
      if (!lane.ok) {
        logRejectedRequest(db, {
          profileId: app.profileId,
          lane: typeof body.model === 'string' ? body.model.slice(0, 64) : null,
          endpoint,
          statusCode: lane.status,
          errorCode: lane.code,
        });
        const type = lane.status === 403 ? 'permission_error' : 'invalid_request_error';
        return sendGatewayError(res, lane.status, type, lane.code, lane.message);
      }

      const modalityCheck = checkLaneModalities(db, lane.laneId, lane.lane, body);
      if (!modalityCheck.ok) {
        logRejectedRequest(db, {
          profileId: app.profileId,
          lane: lane.laneId,
          endpoint,
          statusCode: modalityCheck.status,
          errorCode: modalityCheck.code,
        });
        return sendGatewayError(res, modalityCheck.status, 'invalid_request_error', modalityCheck.code, modalityCheck.message);
      }

      const admitted = admitRequest(db, {
        profileId: app.profileId,
        lane: lane.laneId,
        endpoint,
        policy: app.policy,
      });
      if (!admitted.ok) {
        return sendGatewayError(res, 429, 'rate_limit_error', admitted.code, admitted.message, {
          'Retry-After': String(admitted.retryAfterSec),
        });
      }

      neutraliseRequestHeaders(req, admitted.requestId);
      installResponseTap(res, {
        db,
        requestId: admitted.requestId,
        admittedAtMs: admitted.admittedAtMs,
        rewrite: { laneId: lane.laneId, endpoint, upstreamTarget: lane.upstreamModel },
      });
      body.model = lane.upstreamModel;
      res.locals.gateway = {
        requestId: admitted.requestId,
        app: app.name,
        profileId: app.profileId,
        lane: lane.laneId,
      };
      next();
    });
  };

  if (ipLimiter) {
    ipLimiter(req, res, (err?: unknown) => {
      if (err) return next(err);
      runAfterIpLimit();
    });
    return;
  }
  runAfterIpLimit();
}

function bodyWithinLimit(req: Request, route: PublicRoute): boolean {
  const raw = req.headers['content-length'];
  if (raw === undefined) return true; // chunked: bounded by Caddy and by the parser's limit
  const length = Number(raw);
  if (!Number.isFinite(length) || length < 0) return false;
  return length <= route.bodyLimitBytes;
}

function sendParseError(res: Response, err: unknown): void {
  const e = err as { type?: string; status?: number };
  if (e?.type === 'entity.too.large' || e?.status === 413) {
    return sendGatewayError(res, 413, 'request_too_large', 'body_too_large', 'Request body too large');
  }
  return sendGatewayError(res, 400, 'invalid_request_error', 'invalid_json', 'Request body is not valid JSON');
}
