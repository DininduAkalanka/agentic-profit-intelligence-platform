import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { failure } from '../common/problem.js';

// The worker's identity: a separate secret, never a user session or a database key (docs/16). Rotate it by
// replacing the file and restarting the API. Without one, the internal routes answer as if they did not exist.
export const WORKERS = Symbol('WORKERS');
// tokensPerWorkspaceDay is the model token allowance of each workspace per UTC day. Unset means 0: every model call
// is refused, so a forgotten setting can never mean unlimited spending.
export type WorkerSecret = { hash: Buffer | null; tokensPerWorkspaceDay?: number };

export function workerSecret(token: string | null | undefined): WorkerSecret {
  if (!token) return { hash: null };
  if (!/^[A-Za-z0-9_-]{43,}$/.test(token)) throw new Error('The worker token must be at least 32 random bytes in base64url');
  return { hash: createHash('sha256').update(token).digest() };
}

export function tokenAllowance(value: string | undefined) {
  if (value === undefined || value === '') return 0;
  if (!/^\d{1,9}$/.test(value)) throw new Error('MODEL_TOKENS_PER_WORKSPACE_DAY must be a whole number of tokens');
  return Number(value);
}

export function workerSecretFromEnv(env: NodeJS.ProcessEnv): WorkerSecret {
  return { ...workerSecret(env.WORKER_TOKEN_FILE ? readFileSync(env.WORKER_TOKEN_FILE, 'utf8').trim() : null),
    tokensPerWorkspaceDay: tokenAllowance(env.MODEL_TOKENS_PER_WORKSPACE_DAY) };
}

@Injectable()
export class WorkerGuard implements CanActivate {
  constructor(@Inject(WORKERS) private readonly secret: WorkerSecret) {}

  canActivate(context: ExecutionContext) {
    if (!this.secret.hash) throw failure(404, 'not_found');
    const header = context.switchToHttp().getRequest<FastifyRequest>().headers.authorization ?? '';
    const presented = createHash('sha256').update(header.startsWith('Worker ') ? header.slice(7) : '').digest();
    // Equal-length digests, compared in constant time.
    if (!timingSafeEqual(presented, this.secret.hash)) throw failure(401, 'worker_required');
    return true;
  }
}
