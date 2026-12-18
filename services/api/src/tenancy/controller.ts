import { createHash, randomBytes } from 'node:crypto';
import { Body, Controller, Get, UseGuards, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { failure, TENANCY, TenantAccess } from './access.js';

import { Actor, SessionGuard } from './guard.js';
import type { Identity } from './session.js';

import { id, pagination, workspaceInput, inviteInput, acceptInput, memberChange, deletionInput } from '@profitguard/contracts/tenancy';
function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success) throw failure(422, 'invalid_request');
  return result.data;
}
function page<T extends { id: string }>(rows: T[]) {
  return { items: rows.slice(0, 100), nextCursor: rows.length > 100 ? rows[99]!.id : null };
}
function digest(token: string) { return createHash('sha256').update(token).digest('hex'); }

@UseGuards(SessionGuard)
@Controller()
export class TenantController {
  constructor(@Inject(TENANCY) private readonly access: TenantAccess) {}

  @Post('tenants')
  create(@Actor() actor: Identity, @Body() input: unknown) {
    const data = parse(workspaceInput, input);
    return this.access.transact(actor, null, async tx => {
      const [row] = await tx.$queryRaw<{ id: string | null }[]>`SELECT guard.create_workspace(${data.name},${data.timezone},${data.currency}) AS id`;
      if (!row?.id) throw failure(422, 'invalid_workspace');
      return { id: row.id };
    });
  }

  @Get('tenants')
  list(@Actor() actor: Identity, @Query() input: unknown) {
    const { after } = parse(pagination, input);
    return this.access.transact(actor, null, async tx => page(await tx.$queryRaw<{ id: string; name: string; role: string; membershipId: string }[]>`
      SELECT id,name,role::text,membership_id AS "membershipId" FROM guard.list_workspaces(${after ?? null}::uuid)`));
  }

  @Post('tenants/:tenantId/invitations')
  invite(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Body() input: unknown) {
    const data = parse(inviteInput, input);
    return this.access.transact(actor, parse(id, tenant), async tx => {
      const token = randomBytes(32).toString('base64url');
      const [row] = await tx.$queryRaw<{ id: string | null }[]>`SELECT guard.issue_invite(${data.email.toLowerCase()},${data.role}::"MemberRole",${digest(token)}) AS id`;
      if (!row?.id) throw failure(403, 'role_denied');
      return { id: row.id, token };
    });
  }

  @Get('tenants/:tenantId/invitations')
  invitations(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() input: unknown) {
    const { after } = parse(pagination, input);
    return this.access.transact(actor, parse(id, tenant), async tx => {
      const [me] = await tx.$queryRaw<{ role: string }[]>`SELECT guard.member_role()::text AS role`;
      if (!me || !['owner','admin'].includes(me.role)) throw failure(403, 'role_denied');
      return page(await tx.$queryRaw<{ id: string; email: string; role: string; expiresAt: Date }[]>`
        SELECT id,email,role::text,expires_at AS "expiresAt" FROM guard.list_invitations(${after ?? null}::uuid)`);
    });
  }

  @Post('tenants/:tenantId/invitations/:invitationId/revoke')
  @HttpCode(200)
  revoke(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Param('invitationId') invitation: string) {
    const invitationId = parse(id, invitation).toLowerCase();
    return this.access.transact(actor, parse(id, tenant), async tx => {
      const [row] = await tx.$queryRaw<{ status: number }[]>`SELECT guard.revoke_invite(${invitationId}::uuid) AS status`;
      if (row?.status === 403) throw failure(403, 'role_denied');
      if (row?.status !== 200) throw failure(404, 'invitation_unavailable');
      return { id: invitationId };
    });
  }

  @Post('invitations/accept')
  @HttpCode(200)
  accept(@Actor() actor: Identity, @Body() input: unknown) {
    const { token } = parse(acceptInput, input);
    return this.access.transact(actor, null, async tx => {
      const [row] = await tx.$queryRaw<{ id: string | null }[]>`SELECT guard.accept_invite(${digest(token)}) AS id`;
      if (!row?.id) throw failure(404, 'invitation_unavailable');
      return { membershipId: row.id };
    });
  }

  @Get('tenants/:tenantId/members')
  members(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() input: unknown) {
    const { after } = parse(pagination, input);
    return this.access.transact(actor, parse(id, tenant), async tx => {
      const [me] = await tx.$queryRaw<{ role: string }[]>`SELECT guard.member_role()::text AS role`;
      if (!me || !['owner','admin'].includes(me.role)) throw failure(403, 'role_denied');
      return page(await tx.$queryRaw<{ id: string; email: string | null; role: string; active: boolean }[]>`
        SELECT id,email,role::text,active FROM guard.list_members(${after ?? null}::uuid)`);
    });
  }

  @Patch('tenants/:tenantId/members/:memberId')
  change(@Actor() actor: Identity, @Param('tenantId') tenant: string,
    @Param('memberId') member: string, @Body() input: unknown) {
    const memberId = parse(id, member);
    const data = parse(memberChange, input);
    return this.access.transact(actor, parse(id, tenant), async tx => {
      const [row] = await tx.$queryRaw<{ status: number }[]>`SELECT guard.change_member(${memberId}::uuid,${data.role}::"MemberRole",${data.active}) AS status`;
      if (row?.status === 403) throw failure(403, 'role_denied');
      if (row?.status === 409) throw failure(409, 'last_owner');
      if (row?.status !== 200) throw failure(404, 'member_unavailable');
      return { id: memberId, ...data };
    });
  }

  // The owner asks for the whole workspace to be deleted. It locks for every member at once; an operator purges it later.
  @Post('tenants/:tenantId/deletion')
  @HttpCode(202)
  requestDeletion(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Body() input: unknown) {
    const { confirmName } = parse(deletionInput, input);
    const tenantId = parse(id, tenant).toLowerCase();
    return this.access.transact(actor, tenantId, async tx => {
      const [row] = await tx.$queryRaw<{ outcome: number; requested: Date | null }[]>`
        SELECT outcome, requested FROM guard.request_workspace_deletion(${confirmName})`;
      if (row?.outcome === 403) throw failure(403, 'role_denied');
      if (row?.outcome === 422) throw failure(422, 'name_mismatch');
      if (row?.outcome !== 202 || !row.requested) throw failure(404, 'workspace_unavailable');
      return { id: tenantId, status: 'requested' as const, requestedAt: row.requested.toISOString() };
    });
  }

  @Get('tenants/:tenantId/suppliers')
  suppliers(@Actor() actor: Identity, @Param('tenantId') tenant: string, @Query() input: unknown) {
    const { after } = parse(pagination, input);
    return this.access.transact(actor, parse(id, tenant), async tx => page(await tx.supplier.findMany({
      where: { tenantId: tenant, ...(after ? { id: { gt: after } } : {}) }, select: { id: true, name: true },
      orderBy: { id: 'asc' }, take: 101,
    })));
  }
}
