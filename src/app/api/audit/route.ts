import { isOversight } from '@/domain/notes';
import { forbidden } from '@/server/errors';
import { withAuth } from '@/server/http';
import { auditRepo } from '@/server/repos';

/**
 * The audit log describes who accessed which patient's record, so it is itself
 * sensitive (ARD §10). Oversight roles only, and reading it is logged too.
 */
export const GET = withAuth(({ db, user, ctx }, request: Request) => {
  if (!isOversight(user.role)) {
    auditRepo.record(db, {
      actorId: user.id,
      actorRole: user.role,
      action: 'access.denied',
      resourceType: 'audit',
      resourceId: null,
      metadata: { attempted: 'audit.search' },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
    throw forbidden('The audit log is available to supervisors and administrators.');
  }

  const params = new URL(request.url).searchParams;
  const from = params.get('from');
  const to = params.get('to');

  const entries = auditRepo.search(db, {
    actorId: params.get('actor') ?? undefined,
    action: params.get('action') ?? undefined,
    from: from ? new Date(from) : undefined,
    to: to ? new Date(to) : undefined,
    limit: 200,
  });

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

  return {
    entries: entries.map((e) => ({ ...e, occurredAt: e.occurredAt.toISOString() })),
  };
});
