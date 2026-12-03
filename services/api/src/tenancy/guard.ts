import { Catch, createParamDecorator, Inject, Injectable, type ArgumentsHost, type CanActivate, type ExceptionFilter, type ExecutionContext } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AccessFailure, TENANCY, TenantAccess } from './access.js';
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

@Catch(AccessFailure)
export class ProblemFilter implements ExceptionFilter {
  catch(error: AccessFailure, host: ArgumentsHost) {
    host.switchToHttp().getResponse<FastifyReply>().code(error.getStatus()).type('application/problem+json').send(error.getResponse());
  }
}
