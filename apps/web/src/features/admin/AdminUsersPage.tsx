import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useDebouncedValue } from '../../shared/hooks/useDebouncedValue';
import { plural } from '../../shared/lib/format';
import { ApiError } from '../../shared/api/client';
import type { AdminUser, Role, UserStatus } from '../../shared/api/types';
import { useDocumentTitle } from '../../shared/hooks/useDocumentTitle';
import { ROLE_LABEL } from '../../shared/lib/format';
import { Button } from '../../shared/ui/Button';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { Dialog } from '../../shared/ui/Dialog';
import { TextAreaField } from '../../shared/ui/Field';
import { EmptyState, ErrorState, PageSpinner } from '../../shared/ui/states';
import { useToast } from '../../shared/ui/Toast';
import { useMe } from '../auth/hooks';
import { Avatar } from '../../shared/ui/Avatar';
import {
  AddButton,
  CELL,
  ClearFilters,
  DataTable,
  FilterSelect,
  ROW,
  RowActions,
  SearchField,
  StatusBadge,
  Toolbar,
} from '../../shared/ui/DataTable';
import { Page, PageHeader } from '../../shared/ui/Page';
import { NO_USER_FILTERS, type UserFilters } from './api';
import {
  useAdminDepartments,
  useAdminUsers,
  useApproveUser,
  useChangeRole,
  useDeleteUser,
  useDeletedUsers,
  useRejectUser,
  useRestoreUser,
  useUpdateUser,
} from './hooks';
import { UserDialog } from './UserDialog';

const ROLES = Object.keys(ROLE_LABEL) as Role[];

const STATUS_LABEL: Record<UserStatus, string> = {
  PENDING_VERIFICATION: 'Awaiting email confirmation',
  PENDING_APPROVAL: 'Waiting for approval',
  ACTIVE: 'Active',
  DISABLED: 'Disabled',
  REJECTED: 'Rejected',
};
const STATUS_TONE: Record<UserStatus, 'ok' | 'muted' | 'danger'> = {
  PENDING_VERIFICATION: 'muted',
  PENDING_APPROVAL: 'muted',
  ACTIVE: 'ok',
  DISABLED: 'danger',
  REJECTED: 'danger',
};
/** The tabs above the list: the registrations first, since that is what an admin comes here to act on. */
const TABS: { status: UserStatus | ''; label: string }[] = [
  { status: 'PENDING_APPROVAL', label: 'Waiting for approval' },
  { status: 'ACTIVE', label: 'Active' },
  { status: 'DISABLED', label: 'Disabled' },
  { status: 'REJECTED', label: 'Rejected' },
  { status: 'PENDING_VERIFICATION', label: 'Awaiting email' },
  { status: '', label: 'All' },
];
/** A server that predates `status` (or a test double) still says whether the account is active. */
const statusOf = (u: AdminUser): UserStatus => u.status ?? (u.active ? 'ACTIVE' : 'DISABLED');

const STATUSES = Object.keys(STATUS_LABEL) as UserStatus[];
/** `?status=` from a link (the nav badge, the email to admins); anything that is not a status is ignored. */
const statusFromUrl = (v: string | null): UserStatus | '' => STATUSES.find((s) => s === v) ?? '';

const message = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong.');

function DeletedUsers() {
  const deleted = useDeletedUsers();
  const restore = useRestoreUser();
  const toast = useToast();
  const gone = deleted.data?.pages.flatMap((p) => p.items) ?? [];
  if (gone.length === 0) return null;
  return (
    <section aria-labelledby="deleted-users" className="mt-10">
      <h2 id="deleted-users" className="font-serif text-xl font-semibold">
        Deleted users
      </h2>
      <p className="mb-3 mt-1 text-sm text-ink-soft">
        They cannot sign in, and their questions and history are kept. You can restore an account
        for 30 days after deleting it; after that its name and email are removed (their questions
        then show &ldquo;Deleted user&rdquo;). A restored account comes back switched off: edit it
        and tick Active when you want them back in.
      </p>
      {restore.isError && (
        <p role="alert" className="mb-3 text-sm font-medium text-danger">
          {message(restore.error)}
        </p>
      )}
      <DataTable
        caption="Deleted users"
        columns={['User', 'Role', { label: 'Actions', srOnly: true }]}
      >
        {gone.map((u) => (
          <tr key={u.id} className={ROW}>
            <th scope="row" className={`${CELL} text-left font-normal`}>
              <div className="flex items-center gap-3">
                <Avatar name={u.name} />
                <div className="min-w-0">
                  <span className="block font-medium">{u.name}</span>
                  <span className="text-ink-soft">{u.email}</span>
                </div>
              </div>
            </th>
            <td className={CELL}>{ROLE_LABEL[u.role]}</td>
            <td className={CELL}>
              <RowActions>
                <Button
                  size="sm"
                  aria-label={`Restore ${u.name}`}
                  loading={restore.isPending && restore.variables === u.id}
                  onClick={() =>
                    restore.mutate(u.id, {
                      onSuccess: () =>
                        toast(
                          `Restored ${u.name}. Their account is switched off until you activate it.`,
                        ),
                    })
                  }
                >
                  Restore
                </Button>
              </RowActions>
            </td>
          </tr>
        ))}
      </DataTable>
      {deleted.hasNextPage && (
        <div className="mt-4 text-center">
          <Button loading={deleted.isFetchingNextPage} onClick={() => void deleted.fetchNextPage()}>
            Load more
          </Button>
        </div>
      )}
    </section>
  );
}

export function AdminUsersPage() {
  useDocumentTitle('Users');
  const { data: me } = useMe();
  const [typed, setTyped] = useState('');
  const [params] = useSearchParams();
  const urlStatus = statusFromUrl(params.get('status'));
  const [filters, setFilters] = useState<UserFilters>({ ...NO_USER_FILTERS, status: urlStatus });
  // Following a link to this page while already on it (the badge, then the email) changes the URL, not the page.
  useEffect(() => {
    setFilters((f) => (f.status === urlStatus ? f : { ...f, status: urlStatus }));
  }, [urlStatus]);
  // The list follows the box as you type, after a short pause.
  const q = useDebouncedValue(typed.trim(), 300);
  const applied = { ...filters, q };
  const users = useAdminUsers(applied);
  const departments = useAdminDepartments();
  const rows = users.data?.pages.flatMap((p) => p.items) ?? [];
  const changeRole = useChangeRole();
  const toast = useToast();
  const remove = useDeleteUser();
  const approve = useApproveUser();
  const reject = useRejectUser();
  const update = useUpdateUser();
  const [rejecting, setRejecting] = useState<AdminUser | null>(null);
  const [reason, setReason] = useState('');
  const [disabling, setDisabling] = useState<AdminUser | null>(null);
  // undefined = closed, null = add a user, a user = edit that user.
  const [editing, setEditing] = useState<AdminUser | null | undefined>(undefined);
  const [deleting, setDeleting] = useState<AdminUser | null>(null);
  const filtered =
    q !== '' || filters.role !== '' || filters.status !== '' || filters.departmentId !== '';
  const clear = () => {
    setTyped('');
    setFilters(NO_USER_FILTERS);
  };

  const onRole = (u: AdminUser, role: Role) =>
    changeRole.mutate(
      { id: u.id, role },
      {
        onSuccess: () => toast(`${u.name} is now ${ROLE_LABEL[role]}`),
        onError: (e) => toast(message(e), 'error'),
      },
    );

  const onApprove = (u: AdminUser) =>
    approve.mutate(u.id, {
      onSuccess: () => toast(`Approved ${u.name}. They have been emailed.`),
      onError: (e) => toast(message(e), 'error'),
    });
  const onEnable = (u: AdminUser) =>
    update.mutate(
      { id: u.id, patch: { active: true } },
      {
        onSuccess: () => toast(`${u.name} can sign in again`),
        onError: (e) => toast(message(e), 'error'),
      },
    );

  return (
    <Page>
      <PageHeader
        title="Users"
        description="Add people, change what each can do and which departments they can see, or remove them."
        actions={<AddButton onClick={() => setEditing(null)}>Add user</AddButton>}
      />

      <div role="group" aria-label="Show users by status" className="mb-3 flex flex-wrap gap-2">
        {TABS.map((t) => (
          <Button
            key={t.status || 'all'}
            size="sm"
            variant={filters.status === t.status ? 'primary' : 'ghost'}
            aria-pressed={filters.status === t.status}
            onClick={() => setFilters({ ...filters, status: t.status })}
          >
            {t.label}
          </Button>
        ))}
      </div>

      <Toolbar
        summary={
          users.isSuccess &&
          `${plural(rows.length, 'user')}${users.hasNextPage ? ' so far, more below' : ''}`
        }
      >
        <SearchField
          label="Search users"
          value={typed}
          onChange={setTyped}
          placeholder="Search by name or email"
        />
        <FilterSelect
          label="Role"
          value={filters.role}
          onChange={(v) => setFilters({ ...filters, role: v as Role | '' })}
        >
          <option value="">All roles</option>
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
            </option>
          ))}
        </FilterSelect>
        <FilterSelect
          label="Status"
          value={filters.status}
          onChange={(v) => setFilters({ ...filters, status: v as UserFilters['status'] })}
        >
          <option value="">Any status</option>
          {TABS.filter((t) => t.status !== '').map((t) => (
            <option key={t.status} value={t.status}>
              {STATUS_LABEL[t.status as UserStatus]}
            </option>
          ))}
        </FilterSelect>
        <FilterSelect
          label="Department"
          value={filters.departmentId}
          onChange={(v) => setFilters({ ...filters, departmentId: v })}
        >
          <option value="">All departments</option>
          {departments.data?.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </FilterSelect>
        {filtered && <ClearFilters onClick={clear} />}
      </Toolbar>

      {users.isPending ? (
        <PageSpinner label="Loading users" />
      ) : users.isError ? (
        <ErrorState title="Couldn't load users" onRetry={() => void users.refetch()}>
          {users.error.message}
        </ErrorState>
      ) : rows.length === 0 ? (
        <EmptyState
          title={filtered ? 'No users match' : 'No users yet'}
          action={filtered ? <ClearFilters onClick={clear} /> : undefined}
        >
          {filtered ? 'Try a different name, role, status or department.' : undefined}
        </EmptyState>
      ) : (
        <DataTable
          caption="Users, their role, departments and status"
          columns={['User', 'Role', 'Departments', 'Status', { label: 'Actions', srOnly: true }]}
        >
          {rows.map((u) => {
            const self = u.id === me?.id;
            return (
              <tr key={u.id} className={ROW}>
                <th scope="row" className={`${CELL} text-left font-normal`}>
                  <div className="flex items-center gap-3">
                    <Avatar name={u.name} />
                    <div className="min-w-0">
                      <span className="block font-medium">{u.name}</span>
                      <span className="text-ink-soft">{u.email}</span>
                    </div>
                  </div>
                </th>
                <td className={CELL}>
                  <select
                    aria-label={`Role for ${u.name}`}
                    value={u.role}
                    disabled={self || changeRole.isPending}
                    aria-describedby={self ? 'self-role-hint' : undefined}
                    onChange={(e) => onRole(u, e.target.value as Role)}
                    className="min-h-10 rounded-lg border border-control bg-surface px-2 hover:border-ink-soft disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {ROLES.map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABEL[r]}
                      </option>
                    ))}
                  </select>
                  {self && (
                    <p id="self-role-hint" className="mt-1 text-xs text-ink-soft">
                      You can't change your own role.
                    </p>
                  )}
                </td>
                <td className={CELL}>
                  {u.role === 'ADMIN' ? (
                    <span className="text-ink-soft">All departments</span>
                  ) : (
                    u.departments.map((c) => c.name).join(', ') || 'None'
                  )}
                </td>
                <td className={CELL}>
                  <StatusBadge tone={STATUS_TONE[statusOf(u)]}>
                    {STATUS_LABEL[statusOf(u)]}
                  </StatusBadge>
                </td>
                <td className={CELL}>
                  <RowActions>
                    {(statusOf(u) === 'PENDING_APPROVAL' || statusOf(u) === 'REJECTED') && (
                      <Button
                        size="sm"
                        variant="primary"
                        aria-label={`Approve ${u.name}`}
                        loading={approve.isPending && approve.variables === u.id}
                        onClick={() => onApprove(u)}
                      >
                        Approve
                      </Button>
                    )}
                    {statusOf(u) === 'PENDING_APPROVAL' && (
                      <Button
                        size="sm"
                        aria-label={`Reject ${u.name}`}
                        onClick={() => setRejecting(u)}
                      >
                        Reject
                      </Button>
                    )}
                    {statusOf(u) === 'DISABLED' && (
                      <Button
                        size="sm"
                        aria-label={`Enable ${u.name}`}
                        loading={update.isPending && update.variables?.id === u.id}
                        onClick={() => onEnable(u)}
                      >
                        Enable
                      </Button>
                    )}
                    {statusOf(u) === 'ACTIVE' && !self && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Disable ${u.name}`}
                        onClick={() => setDisabling(u)}
                      >
                        Disable
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Edit ${u.name}`}
                      onClick={() => setEditing(u)}
                    >
                      Edit
                    </Button>
                    {!self && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Delete ${u.name}`}
                        onClick={() => setDeleting(u)}
                      >
                        Delete
                      </Button>
                    )}
                  </RowActions>
                </td>
              </tr>
            );
          })}
        </DataTable>
      )}
      {users.hasNextPage && (
        <div className="mt-4 text-center">
          <Button loading={users.isFetchingNextPage} onClick={() => void users.fetchNextPage()}>
            Load more
          </Button>
        </div>
      )}

      <DeletedUsers />

      {editing !== undefined && (
        <UserDialog
          user={editing}
          isSelf={editing !== null && editing.id === me?.id}
          onClose={() => setEditing(undefined)}
        />
      )}

      <ConfirmDialog
        open={disabling !== null}
        title={disabling ? `Disable ${disabling.name}?` : 'Disable user'}
        confirmLabel="Disable user"
        loading={update.isPending}
        error={update.isError ? message(update.error) : undefined}
        onClose={() => {
          update.reset();
          setDisabling(null);
        }}
        onConfirm={() =>
          disabling &&
          update.mutate(
            { id: disabling.id, patch: { active: false } },
            {
              onSuccess: () => {
                toast(`Disabled ${disabling.name}`);
                setDisabling(null);
              },
            },
          )
        }
      >
        <p>
          {disabling?.name} is signed out at once and cannot sign in until you enable the account
          again. Nothing is deleted.
        </p>
      </ConfirmDialog>

      <Dialog
        open={rejecting !== null}
        title={rejecting ? `Reject ${rejecting.name}?` : 'Reject registration'}
        onClose={() => {
          reject.reset();
          setRejecting(null);
          setReason('');
        }}
      >
        <p className="text-sm">
          {rejecting?.name} is emailed that the registration was not approved. Their email address
          stays taken; you can still approve them later.
        </p>
        <div className="mt-4">
          <TextAreaField
            label="Reason (optional, included in the email)"
            maxLength={500}
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        {reject.isError && (
          <p role="alert" className="mt-3 text-sm font-medium text-danger">
            {message(reject.error)}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <Button
            onClick={() => {
              reject.reset();
              setRejecting(null);
              setReason('');
            }}
          >
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={reject.isPending}
            onClick={() =>
              rejecting &&
              reject.mutate(
                { id: rejecting.id, reason: reason.trim() },
                {
                  onSuccess: () => {
                    toast(`Rejected ${rejecting.name}. They have been emailed.`);
                    setRejecting(null);
                    setReason('');
                  },
                },
              )
            }
          >
            Reject registration
          </Button>
        </div>
      </Dialog>

      <ConfirmDialog
        open={deleting !== null}
        title={deleting ? `Delete ${deleting.name}?` : 'Delete user'}
        confirmLabel="Delete user"
        loading={remove.isPending}
        error={remove.isError ? message(remove.error) : undefined}
        onClose={() => {
          remove.reset();
          setDeleting(null);
        }}
        onConfirm={() =>
          deleting &&
          remove.mutate(deleting.id, {
            onSuccess: () => {
              toast(`Deleted ${deleting.name}`);
              setDeleting(null);
            },
          })
        }
      >
        <p>
          {deleting?.name} will no longer be able to sign in and will disappear from this list.
          Their questions and history are kept. You can restore the account for 30 days; after that
          their name and email are removed.
        </p>
      </ConfirmDialog>
    </Page>
  );
}
