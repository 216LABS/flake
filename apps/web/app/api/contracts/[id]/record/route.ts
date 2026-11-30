import { requireApi } from '@/lib/auth';
import { HttpError, route } from '@/lib/http';
import { officeAgreement, recordAgreement } from '@/lib/quotes';

/**
 * "Mark signed (paper or verbal)" (issue 246): owners only. A form post, so a photo or PDF of the signed page can come
 * with it. Nothing is sent to the customer.
 */
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const ctx = await requireApi('owner');
  if ((ctx.memberRole ?? ctx.role) !== 'owner') throw new HttpError(403, 'Only an owner can record an agreement.');
  const form = await req.formData().catch(() => {
    throw new HttpError(400, 'Send the form');
  });
  const parsed = officeAgreement.safeParse({ name: form.get('name'), date: form.get('date'), method: form.get('method'), confirm: form.get('confirm') === 'true' });
  if (!parsed.success) throw new HttpError(422, parsed.error.issues[0]?.message ?? 'Check the form', 'invalid');
  const file = form.get('file');
  const upload = file instanceof Blob && file.size > 0 ? { bytes: new Uint8Array(await file.arrayBuffer()), type: file.type } : null;
  return recordAgreement(ctx, (await params).id, parsed.data, upload);
});
