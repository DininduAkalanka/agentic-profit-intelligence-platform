import { randomUUID } from 'node:crypto';
import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { describe, logEvent } from './log.js';

export class AccessFailure extends HttpException {}

// The cause is kept for the operational log only. It is never part of the response.
export function failure(status: number, code: string, cause?: unknown, detail: object = {}): AccessFailure {
  return new AccessFailure({ type: 'about:blank', title: code.replaceAll('_', ' '), status, code, traceId: randomUUID(), retryable: status === 503, ...detail },
    status, { cause });
}

const transportCodes: Record<number, string> = {
  400: 'malformed_request', 404: 'not_found', 405: 'method_not_allowed', 413: 'request_too_large',
  414: 'malformed_request', 415: 'unsupported_media_type',
};

// Framework messages can quote the request, so only the status is carried over.
function toFailure(error: unknown): AccessFailure {
  if (error instanceof AccessFailure) return error;
  const status = error instanceof HttpException ? error.getStatus()
    : error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
  if (status >= 400 && status < 500) return failure(status, transportCodes[status] ?? 'request_rejected');
  return failure(500, 'internal_error', error);
}

// Readiness shares one result between callers, so the same failure can be answered many times.
const logged = new WeakSet<AccessFailure>();

export function sendProblem(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const problem = toFailure(error);
  const status = problem.getStatus();
  const body = problem.getResponse() as { code: string; traceId: string };
  if (status >= 500 && !logged.has(problem)) {
    logged.add(problem);
    logEvent('request_failed', { traceId: body.traceId, status, code: body.code, method: request.method,
      route: request.routeOptions?.url ?? null, ...describe(problem.cause) });
  }
  return reply.code(status).header('Cache-Control', 'private, no-store').type('application/problem+json').send(body);
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    sendProblem(error, http.getRequest<FastifyRequest>(), http.getResponse<FastifyReply>());
  }
}
