import { useState } from 'react';
import { Plus, ShieldCheck, UserRoundPlus } from 'lucide-react';
import { useData } from '../lib/useData';
import { apiSend } from '../lib/api';
import type { User } from '../lib/types';
import { DataTable } from './DataTable';
import type { Column } from './DataTable';
import { Button, Modal, SysLabel } from '../components/ui';
import { useApp } from '../store/AppContext';

type Draft = {
  name: string;
  identifier: string;
  password: string;
};

const EMPTY: Draft = { name: '', identifier: '', password: '' };

// Mirrors the server rule so the form doesn't promise less than the API enforces.
const STRONG_PASSWORD_MESSAGE =
  'Password must be at least 14 characters and include uppercase, lowercase, a number and a symbol.';
const isStrongPassword = (p: string) =>
  p.length >= 14 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p) && /[^A-Za-z0-9]/.test(p);

export function AdminsAdmin() {
  const { data: admins, loading, reload } = useData<User[]>('/admin/users/admins');
  const { toast, online, user } = useApp();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [promoteEmail, setPromoteEmail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const promote = async () => {
    const identifier = promoteEmail?.trim().toLowerCase();
    if (!identifier) { toast('error', 'Enter an existing account email or phone.'); return; }
    setBusy(true);
    try {
      await apiSend('POST', '/admin/users/admins/promote', { identifier });
      toast('success', 'Account promoted to admin. They can sign in again to use admin access.');
      setPromoteEmail(null);
      reload();
    } catch (err) {
      toast('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!draft) return;
    if (!draft.name.trim() || !draft.identifier.trim() || !draft.password.trim()) {
      toast('error', 'Name, email/phone and password are required.');
      return;
    }
    if (!isStrongPassword(draft.password)) {
      toast('error', STRONG_PASSWORD_MESSAGE);
      return;
    }

    setBusy(true);
    try {
      await apiSend('POST', '/admin/users/admins', draft);
      toast('success', 'Admin created.');
      setDraft(null);
      reload();
    } catch (err) {
      toast('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const bulkDelete = async (ids: string[]) => {
    let deleted = 0;
    try {
      for (const id of ids) {
        if (id === user?.id) { toast('error', 'You cannot delete your own admin account.'); continue; }
        await apiSend('DELETE', `/admin/users/admins/${id}`);
        deleted += 1;
      }
    } catch (err) {
      toast('error', (err as Error).message);
    }
    if (deleted > 0) toast('success', `${deleted} admin account(s) deleted.`);
    reload();
  };

  const columns: Column<User>[] = [
    {
      key: 'name',
      label: 'Name',
      render: (u) => (
        <span className="inline-flex items-center gap-1.5 font-semibold">
          <ShieldCheck className="h-3.5 w-3.5 text-pink" />
          {u.name}
        </span>
      ),
      sortValue: (u) => u.name,
    },
    { key: 'identifier', label: 'Email / phone', render: (u) => u.identifier, sortValue: (u) => u.identifier },
    { key: 'role', label: 'Role', render: () => <span className="rounded bg-surface2 px-1.5 py-0.5 text-[10px] uppercase text-muted">admin</span> },
  ];

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-2 overflow-hidden">
      <h1 className="text-sm font-bold">Admins</h1>
      <DataTable
        rows={admins}
        columns={columns}
        loading={loading}
        searchText={(u) => `${u.name} ${u.identifier}`}
        onBulkDelete={bulkDelete}
        toolbar={<div className="flex flex-wrap gap-2">
          <Button onClick={() => setPromoteEmail('')} disabled={!online}>
            <UserRoundPlus className="h-3.5 w-3.5" /> Make existing account admin
          </Button>
          <Button variant="ghost" onClick={() => setDraft({ ...EMPTY })} disabled={!online}>
            <Plus className="h-3.5 w-3.5" /> New admin
          </Button>
        </div>}
        emptyMessage="No admins found."
      />

      <Modal open={promoteEmail !== null} onClose={() => setPromoteEmail(null)} title="Make existing account admin">
        {promoteEmail !== null && <div className="space-y-4">
          <p className="text-xs text-muted">Use the email or phone already on their account. They will get admin access when they sign in again.</p>
          <div>
            <SysLabel>Account email or phone</SysLabel>
            <input
              value={promoteEmail}
              onChange={(e) => setPromoteEmail(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void promote(); }}
              className="field mt-1"
              autoComplete="email"
              spellCheck={false}
              placeholder="name@example.com"
            />
          </div>
          <div className="flex justify-end gap-2 border-t border-edge pt-3">
            <Button variant="ghost" onClick={() => setPromoteEmail(null)}>Cancel</Button>
            <Button onClick={promote} busy={busy}>Make admin</Button>
          </div>
        </div>}
      </Modal>

      <Modal open={draft !== null} onClose={() => setDraft(null)} title="New admin">
        {draft && (
          <div className="space-y-4">
            <div>
              <SysLabel>Name</SysLabel>
              <input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                className="field mt-1"
                placeholder="e.g. Mena Manager"
              />
            </div>
            <div>
              <SysLabel>Email or phone</SysLabel>
              <input
                value={draft.identifier}
                spellCheck={false}
                onChange={(e) => setDraft({ ...draft, identifier: e.target.value })}
                className="field mt-1"
                placeholder="manager@example.com"
              />
            </div>
            <div>
              <SysLabel>Password</SysLabel>
              <input
                type="password"
                value={draft.password}
                onChange={(e) => setDraft({ ...draft, password: e.target.value })}
                className="field mt-1"
                placeholder="At least 14 characters"
              />
              <p className="mt-1 text-[10px] text-muted">{STRONG_PASSWORD_MESSAGE}</p>
            </div>

            <div className="flex justify-end gap-2 border-t border-edge pt-3">
              <Button variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
              <Button onClick={save} busy={busy}>Create admin</Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
