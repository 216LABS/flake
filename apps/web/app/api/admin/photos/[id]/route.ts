import { NextResponse } from 'next/server';
import { eq, serviceDb, visit_photo } from '@flake/db';
import { currentUser } from '@/lib/auth';
import { isAdminEmail } from '@/lib/admins';
import { HttpError, isUuid, route } from '@/lib/http';
import { visitPhotoUrl } from '@/lib/driver';

/**
 * A visit photo from any company, for 216LABS's admin pages (issue 250): ADMIN_EMAILS only, anyone else gets a 404.
 * A fresh short-lived URL each time, so the page never holds a storage path or a lasting link.
 */
export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await currentUser();
  if (!user || !isAdminEmail(user.email)) throw new HttpError(404, 'Not found');
  const { id } = await params;
  if (!isUuid(id)) throw new HttpError(404, 'Not found');
  const [p] = await serviceDb().select({ storage_path: visit_photo.storage_path, width: visit_photo.width }).from(visit_photo).where(eq(visit_photo.id, id));
  const url = p ? await visitPhotoUrl(p, new URL(req.url).searchParams.has('thumb')) : null;
  if (!url) return new NextResponse('This photo is unavailable.', { status: 404 });
  return NextResponse.redirect(url, { headers: { 'Cache-Control': 'private, max-age=300' } });
});
