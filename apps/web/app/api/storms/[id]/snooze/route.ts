import { requireApi } from '@/lib/auth';
import { route } from '@/lib/http';
import { snoozeStorm } from '@/lib/idle-storms';

/** "Keep it open" on a storm with no visits (issue 249): the nudge and the automatic close wait a day. */
export const POST = route<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const ctx = await requireApi('dispatcher');
  return snoozeStorm(ctx, (await params).id);
});
