'use client';

import { useState, type FormEvent } from 'react';
import { tenantPath, type Page, type Role, type Workspace } from './api';
import { exportFileName, joinCsvPages } from './export-format';

export type Member = { id: string; email: string | null; role: Role; active: boolean };
export type Invitation = { id: string; email: string; role: Exclude<Role, 'owner'>; expiresAt: string };
type Call = <T>(path: string, options?: { method?: string; body?: unknown }) => Promise<T>;
type Run = (work: () => Promise<void>) => Promise<boolean>;
type CallCsv = (path: string) => Promise<{ text: string; next: string | null }>;

const roleNames: Record<Role, string> = { owner: 'Owner', admin: 'Admin', reviewer: 'Reviewer', viewer: 'Viewer' };
const roleArticles: Record<Role, string> = { owner: 'an owner', admin: 'an admin', reviewer: 'a reviewer', viewer: 'a viewer' };
const roleHelp = 'Owners manage everything. Admins invite and manage people. Reviewers enter and approve invoices. Viewers only read.';

function expiry(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

// People, invitations and deletion for one workspace. Owners and admins only; the API checks every action again.
export function TeamSettings({ workspace, call, callCsv, run, busy, notify, onDeleted }: {
  workspace: Workspace; call: Call; callCsv: CallCsv; run: Run; busy: boolean; notify: (text: string) => void; onDeleted: () => Promise<void>;
}) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [issued, setIssued] = useState<{ email: string; token: string } | null>(null);
  const [inviteRole, setInviteRole] = useState<Invitation['role']>('reviewer');
  const [confirmName, setConfirmName] = useState('');
  const path = tenantPath(workspace.id);
  const isOwner = workspace.role === 'owner';

  async function loadAll<T>(first: string) {
    const items: T[] = [];
    let cursor: string | null = null;
    do {
      const page: Page<T> = await call(first + (cursor ? '?after=' + encodeURIComponent(cursor) : ''));
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }

  function load() {
    return run(async () => {
      const [people, waiting] = await Promise.all([loadAll<Member>(path + '/members'), loadAll<Invitation>(path + '/invitations')]);
      setMembers(people);
      setInvitations(waiting);
    });
  }

  // The code is shown once, until the next action.
  function act(work: () => Promise<void>) {
    setIssued(null);
    return run(work);
  }

  function change(member: Member, role: Role, active: boolean) {
    const name = member.email ?? 'This member';
    void act(async () => {
      await call(path + '/members/' + encodeURIComponent(member.id), { method: 'PATCH', body: { role, active } });
      setMembers(previous => previous?.map(item => item.id === member.id ? { ...item, role, active } : item) ?? null);
      // Changing someone's access can cancel invitations they sent.
      setInvitations(await loadAll<Invitation>(path + '/invitations'));
      notify(active === member.active ? `${name} is now ${roleArticles[role]}.`
        : active ? `${name} can open this workspace again.` : `${name} can no longer open this workspace.`);
    });
  }

  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const email = String(new FormData(form).get('email') ?? '').trim();
    void act(async () => {
      const created = await call<{ id: string; token: string }>(path + '/invitations', { method: 'POST', body: { email, role: inviteRole } });
      setInvitations(await loadAll<Invitation>(path + '/invitations'));
      form.reset();
      setIssued({ email, token: created.token });
    });
  }

  function revoke(invitation: Invitation) {
    void act(async () => {
      await call(path + '/invitations/' + encodeURIComponent(invitation.id) + '/revoke', { method: 'POST' });
      setInvitations(previous => previous.filter(item => item.id !== invitation.id));
      notify('Invitation revoked. The code no longer works.');
    });
  }

  // Every page of approved invoices, saved as one file. Each page the API serves is recorded in the audit log.
  function download() {
    void act(async () => {
      const pages: string[] = [];
      let after: string | null = null;
      do {
        const page = await callCsv(path + '/exports/invoices?limit=100' + (after ? '&after=' + encodeURIComponent(after) : ''));
        pages.push(page.text);
        after = page.next;
      } while (after);
      const { csv, rows } = joinCsvPages(pages);
      if (!rows) return notify('There are no approved invoices to download yet.');
      // The byte order mark lets Excel read names such as Café correctly.
      const url = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = exportFileName(workspace.name, new Date());
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      notify(`Downloaded ${rows} approved invoice${rows === 1 ? '' : 's'}.`);
    });
  }

  function requestDeletion(event: FormEvent) {
    event.preventDefault();
    void act(async () => {
      await call(path + '/deletion', { method: 'POST', body: { confirmName: confirmName.trim() } });
      await onDeleted();
      notify(`Deletion requested for ${workspace.name}. It is locked for every member and will be removed.`);
    });
  }

  return (
    <details className="invoice-card invoice-catalog invoice-team" onToggle={event => {
      // Each opening shows the latest team, including people who joined since.
      if (event.currentTarget.open) void load();
    }}>
      <summary>Team and settings</summary>
      <section aria-labelledby="team-heading">
        <h3 id="team-heading">Team</h3>
        <p className="invoice-muted">{roleHelp}</p>
        {members === null ? <p className="invoice-muted">Loading the team…</p> : (
          <ul className="invoice-team-list" aria-label="Members">
            {members.map(member => {
              const name = member.email ?? 'Member without an email';
              const editable = isOwner || member.role !== 'owner';
              return (
                <li key={member.id} className={member.active ? undefined : 'invoice-team-removed'}>
                  <span className="invoice-team-name">{name}{member.id === workspace.membershipId && <span className="invoice-tag">You</span>}
                    {!member.active && <span className="invoice-tag">Removed</span>}</span>
                  {editable ? <span className="invoice-team-actions">
                    <label className="sr-only" htmlFor={'role-' + member.id}>Role for {name}</label>
                    <select id={'role-' + member.id} value={member.role} disabled={busy}
                      onChange={event => change(member, event.target.value as Role, member.active)}>
                      {(isOwner ? ['owner', 'admin', 'reviewer', 'viewer'] as const : ['admin', 'reviewer', 'viewer'] as const)
                        .map(role => <option key={role} value={role}>{roleNames[role]}</option>)}
                    </select>
                    <button type="button" className="invoice-button" disabled={busy} onClick={() => change(member, member.role, !member.active)}>
                      {member.active ? 'Remove' : 'Restore access'}</button>
                  </span> : <span className="invoice-muted">{roleNames[member.role]}</span>}
                </li>
              );
            })}
          </ul>
        )}

        <h3>Invite someone</h3>
        <form className="invoice-team-invite" onSubmit={invite}>
          <label className="invoice-field"><span>Email to invite</span>
            <input name="email" type="email" required maxLength={254} autoComplete="off" disabled={busy} /></label>
          <label className="invoice-field"><span>Role for the invitation</span>
            <select value={inviteRole} disabled={busy} onChange={event => setInviteRole(event.target.value as Invitation['role'])}>
              {(['admin', 'reviewer', 'viewer'] as const).map(role => <option key={role} value={role}>{roleNames[role]}</option>)}
            </select></label>
          <button type="submit" className="invoice-button invoice-primary" disabled={busy}>Create invitation</button>
        </form>
        {issued && <section className="invoice-team-code" aria-label="Invitation code">
          <p>Send this code to <strong>{issued.email}</strong> yourself. ProfitGuard sends no email. It works once, for 24 hours,
            and only when they sign in with that email.</p>
          <label className="invoice-field"><span>Code to send</span>
            <input readOnly value={issued.token} onFocus={event => event.currentTarget.select()} /></label>
          <button type="button" className="invoice-button" onClick={() => void navigator.clipboard?.writeText(issued.token)
            .then(() => notify('Code copied.'), () => notify('Select the code and copy it.'))}>Copy code</button>
        </section>}

        <h3 id="waiting-heading">Waiting invitations</h3>
        {invitations.length ? <ul className="invoice-team-list" aria-labelledby="waiting-heading">
          {invitations.map(invitation => <li key={invitation.id}>
            <span className="invoice-team-name">{invitation.email}
              <span className="invoice-muted"> {roleNames[invitation.role]}, until {expiry(invitation.expiresAt)}</span></span>
            <button type="button" className="invoice-button" disabled={busy} onClick={() => revoke(invitation)}>Revoke</button>
          </li>)}
        </ul> : <p className="invoice-muted">No invitations are waiting.</p>}
      </section>

      <section aria-labelledby="export-heading">
        <h3 id="export-heading">Export approved invoices</h3>
        <p className="invoice-muted">One CSV file with every approved invoice: number, date, supplier, currency and total.
          A cell a spreadsheet could run as a formula starts with an apostrophe, so it stays plain text.</p>
        <button type="button" className="invoice-button invoice-team-export" disabled={busy} onClick={download}>Download CSV</button>
      </section>

      {isOwner && <section className="invoice-team-danger" aria-labelledby="delete-heading">
        <h3 id="delete-heading">Delete this workspace</h3>
        <p>Every invoice, file and price in {workspace.name} will be removed for every member. It locks as soon as you ask,
          and an operator then deletes it. Backups made before the request still hold it until they are deleted.</p>
        <form onSubmit={requestDeletion}>
          <label className="invoice-field"><span>Type the workspace name to confirm</span>
            <input value={confirmName} autoComplete="off" disabled={busy} onChange={event => setConfirmName(event.target.value)} /></label>
          <button type="submit" className="invoice-button invoice-danger" disabled={busy || confirmName.trim() !== workspace.name}>
            Ask to delete this workspace</button>
        </form>
      </section>}
    </details>
  );
}
