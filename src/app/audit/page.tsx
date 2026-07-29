import { AppShell } from '@/components/AppShell';
import { AuditLog } from '@/components/AuditLog';
// NOTE: no formatting helpers imported here. ui.tsx is a client module, and
// calling one of its functions from a Server Component throws at render time —
// a failure `next build` cannot see. Dates cross as ISO strings and are
// formatted on the client, which also keeps them in the viewer's locale.
import { EmptyState } from '@/components/ui';
import { isOversight } from '@/domain/notes';
import { requireUser } from '@/server/page';
import { auditRepo } from '@/server/repos';

export default async function AuditPage() {
  const { db, user, ctx } = await requireUser();

  if (!isOversight(user.role)) {
    return (
      <AppShell user={user}>
        <EmptyState
          title="Not available"
          hint="The audit log is available to supervisors and administrators."
        />
      </AppShell>
    );
  }

  const entries = auditRepo.search(db, { limit: 200 });

  // Reading the audit log is itself an event worth recording: it describes who
  // accessed which patient's record (ARD §10).
  auditRepo.record(db, {
    actorId: user.id,
    actorRole: user.role,
    action: 'audit.viewed',
    resourceType: 'audit',
    resourceId: null,
    metadata: { resultCount: entries.length },
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });

  return (
    <AppShell user={user}>
      <AuditLog
        initial={entries.map((e) => ({ ...e, occurredAt: e.occurredAt.toISOString() }))}
      />
    </AppShell>
  );
}
