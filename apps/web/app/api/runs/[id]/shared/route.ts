import { requireApi } from '@/lib/auth';
import { route } from '@/lib/http';
import { markRunShared } from '@/lib/storms';

/** "Text from my phone" or "Copy link" was pressed for a route link (issue 248). Nothing is sent from here. */
export const POST = route<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const ctx = await requireApi('dispatcher');
  return markRunShared(ctx, (await params).id);
});
