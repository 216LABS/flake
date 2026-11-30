import { PageHeader, buttonVariants } from '@flake/ui';
import Link from 'next/link';
import { seesMoney } from '@/lib/roles';
import { notFound } from 'next/navigation';
import { asUser, requirePage } from '@/lib/auth';
import { HttpError, isUuid } from '@/lib/http';
import { canTextFrom } from '@/lib/messaging';
import { getProviders } from '@/lib/providers';
import { stormLive } from '@/lib/storms';
import { StormBoard } from './storm-board';
import { lotOptions } from '@/lib/lots';

export const metadata = { title: 'Storm' };

export default async function StormPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const ctx = await requirePage();
  const live = await stormLive({ userId: ctx.userId, tenantId: ctx.tenantId, timezone: ctx.tenant.timezone, role: ctx.role }, id).catch((e) => {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  });
  if (!live) notFound();
  const { tiles } = await getProviders();
  const sites = await asUser(ctx, (tx) => lotOptions(tx));
  return (
    <>
      {/* Billing and Sub pay are for after the storm: quiet links while it runs, buttons once it's closed (UX pass, Nov 23). */}
      <PageHeader title={live.storm.name} actions={seesMoney(ctx.memberRole ?? ctx.role) ? <>
        <Link className={buttonVariants({ variant: live.storm.status === 'active' ? 'ghost' : 'outline', size: live.storm.status === 'active' ? 'sm' : 'md' })} href={`/billing?storm=${id}`}>Billing</Link>
        <Link className={buttonVariants({ variant: live.storm.status === 'active' ? 'ghost' : 'outline', size: live.storm.status === 'active' ? 'sm' : 'md' })} href={`/storms/${id}/pay`}>Sub pay</Link>
      </> : null} />
      <StormBoard stormId={id} tz={ctx.tenant.timezone} initial={JSON.parse(JSON.stringify(live))} layers={tiles.layers()} canEdit={ctx.role !== 'viewer'} canText={canTextFrom(ctx.tenant)} company={ctx.tenant.name} sites={sites} />
    </>
  );
}
