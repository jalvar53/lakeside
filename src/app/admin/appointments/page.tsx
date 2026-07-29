import { AppShell } from '@/components/AppShell';
import { AppointmentInbox } from '@/components/AppointmentInbox';
import { EmptyState } from '@/components/ui';
import { requireUser } from '@/server/page';
import { getInbox } from '@/server/services/appointments';

export default async function AppointmentsPage() {
  const { db, user, ctx } = await requireUser();

  if (user.role !== 'admin') {
    return (
      <AppShell user={user}>
        <EmptyState
          title="Administrators only"
          hint="Appointment reconciliation is an operational function."
        />
      </AppShell>
    );
  }

  const inbox = getInbox(db, user, ctx);

  return (
    <AppShell user={user}>
      <AppointmentInbox initial={inbox} />
    </AppShell>
  );
}
