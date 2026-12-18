import { z } from 'zod';

export const id = z.uuid();
// PostgreSQL text and jsonb reject NUL and unpaired surrogates.
export const printable = /^[^\p{Cc}\p{Cs}]+$/u;
const name = z.string().trim().min(1).max(120).regex(printable);
const role = z.enum(['owner','admin','reviewer','viewer']);
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const pagination = z.strictObject({ after: id.optional() });
export const workspaceInput = z.strictObject({ name, timezone: z.string().min(1).max(64).regex(printable), currency: z.enum(['USD','LKR']) });
export const inviteInput = z.strictObject({ email: z.email().max(254), role: z.enum(['admin','reviewer','viewer']) });
export const acceptInput = z.strictObject({ token });
export const memberChange = z.strictObject({ role, active: z.boolean() });
// The owner types the workspace name to confirm; it must match exactly after trimming.
export const deletionInput = z.strictObject({ confirmName: name });
const page = (item: z.ZodType) => z.strictObject({ items: z.array(item).max(100), nextCursor: id.nullable() });
export const tenantSchemas = {
  WorkspaceInput: workspaceInput, CreatedWorkspace: z.strictObject({ id }),
  WorkspacePage: page(z.strictObject({ id, name, role, membershipId: id })),
  InvitationInput: inviteInput, IssuedInvitation: z.strictObject({ id, token }), AcceptInvitation: acceptInput,
  InvitationPage: page(z.strictObject({ id, email: z.email(), role: inviteInput.shape.role, expiresAt: z.iso.datetime() })),
  RevokedInvitation: z.strictObject({ id }),
  AcceptedMembership: z.strictObject({ membershipId: id }), ChangeMember: memberChange,
  ChangedMember: memberChange.extend({ id }), MemberPage: page(memberChange.extend({ id, email: z.email().nullable() })),
  SupplierPage: page(z.strictObject({ id, name })),
  WorkspaceDeletionInput: deletionInput,
  WorkspaceDeletion: z.strictObject({ id, status: z.literal('requested'), requestedAt: z.iso.datetime() }),
};
