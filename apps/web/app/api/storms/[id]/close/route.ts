import { stormClose } from '@flake/contracts';
import { requireApi } from '@/lib/auth';
import { parseJson, route } from '@/lib/http';
import { closeStormAndDraft } from '@/lib/storms';

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const ctx = await requireApi('dispatcher');
  const { force, discard } = await parseJson(req, stormClose);
  return closeStormAndDraft(ctx, (await params).id, force, { discard });
});
