import type { Response } from 'express';

export type GatewayErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'request_too_large'
  | 'rate_limit_error';

/** OpenAI-style error body, the shape every OpenAI SDK already parses. */
export function sendGatewayError(
  res: Response,
  status: number,
  type: GatewayErrorType,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent) return;
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
  res.status(status).json({ error: { message, type, code } });
}

export function sendNotFound(res: Response): void {
  sendGatewayError(res, 404, 'not_found_error', 'not_found', 'Not found');
}
