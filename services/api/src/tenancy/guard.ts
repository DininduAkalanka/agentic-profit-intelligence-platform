import { createParamDecorator, Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { TENANCY, TenantAccess } from './access.js';
import type { Identity } from './session.js';

const verified = Symbol('verifiedIdentity');
type SessionRequest = FastifyRequest & { [verified]: Identity };
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(@Inject(TENANCY) private readonly access: TenantAccess) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<SessionRequest>();
    request[verified] = await this.access.authenticate(request.headers.authorization);
    return true;
  }
}
export const Actor = createParamDecorator((_data: unknown, context: ExecutionContext): Identity =>
  context.switchToHttp().getRequest<SessionRequest>()[verified]);
