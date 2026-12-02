import { Badge, Wordmark } from '@flake/ui';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { asUser, pageContext, requirePage } from '@/lib/auth';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { isAdminEmail } from '@/lib/admins';
import { isProd, isTestEnv } from '@/lib/env';
import { AppNav, MobileTabs } from './app-nav';
import { ViewOnly } from './view-only';
import { FeedbackButton } from './feedback-button';
import { FIELD_PAGES } from '@/lib/roles';
import { eq, sql, storm } from '@flake/db';
import { isCompaniesAdmin } from '@/lib/admin-companies';

/**
 * A sidebar on a desk. On a phone, one compact header row that stays at the top, and a tab bar at the bottom
 * (issue 40). The company name wraps to a second line rather than pushing Sign out off the edge.
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  // A platform admin with no company of their own still gets 216LABS's admin pages (issue 254); anyone else with no
  // company goes to setup as before, and an admin page is a 404 for them.
  const who = await pageContext();
  if (!who) redirect('/login');
  if (!who.ctx) {
    const path = (await headers()).get('x-flake-path') ?? '';
    if (path !== '/admin' && !path.startsWith('/admin/')) redirect('/onboarding');
    if (!isAdminEmail(who.user.email)) notFound();
    return <AdminOnlyShell>{children}</AdminOnlyShell>;
  }
  const ctx = await requirePage();
  const test = isTestEnv();
  const only = ctx.memberRole === 'field_lead' ? FIELD_PAGES : undefined;
  // A storm running anywhere puts Live on Storms in both navs (issue 187).
  // 216LABS's Admin tab (issue 250): rendered for a platform admin only, never hidden with CSS.
  const admin = isCompaniesAdmin(ctx.email);
  const live = (await asUser(ctx, (tx) => tx.select({ n: sql<number>`count(*)::int` }).from(storm).where(eq(storm.status, 'active'))))[0]!.n > 0;
  return (
    <div className="app-shell min-h-dvh md:grid md:grid-cols-[14.5rem_minmax(0,1fr)]">
      {/* Keyboard users skip the nav to the page (issue 127). */}
      <a href="#main" className="sr-only z-50 rounded-control bg-surface px-3 py-2 font-semibold text-ink focus:not-sr-only focus:fixed focus:left-3 focus:top-3" data-testid="skip-link">Skip to content</a>
      {/* On a phone the header scrolls away and only the tab bar stays, so the page gets the screen (issue 268). */}
      <header className="z-30 bg-slate-950 text-slate-300 md:sticky md:top-0 md:h-dvh" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="chevrons" />
        <div className="flex items-center gap-3 py-2 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] md:h-[calc(100dvh-6px)] md:flex-col md:items-stretch md:gap-y-5 md:px-3 md:py-5">
          <Link href="/dashboard" className="shrink-0 md:px-2.5" aria-label="Flake dashboard"><Wordmark /></Link>
          <AppNav showDev={!isProd()} live={live} only={only} admin={admin} />
          <div className="flex min-w-0 flex-1 items-center gap-3 text-sm md:mt-auto md:flex-none md:flex-col md:items-start md:gap-2 md:px-2.5">
            <span className="line-clamp-2 min-w-0 flex-1 break-words text-sm leading-tight text-slate-200 md:flex-none" data-testid="company-name">{ctx.tenant.name}</span>
            {test ? <Badge tone="amber" className="shrink-0 md:order-first" title="Test: no real charges or texts" data-testid="test-badge"><span className="md:hidden">Test</span><span className="hidden md:inline">Test: no real charges or texts</span></Badge> : null}
            {/* Your own sign-in: Microsoft, Google, a password (issue 242). On a phone it's under More. */}
            <Link href="/account" className="hidden shrink-0 whitespace-nowrap text-slate-300 underline-offset-2 hover:text-white hover:underline md:inline" data-testid="account-link">Account</Link>
            <form action="/auth/signout" method="post" className="shrink-0"><button type="submit" className="min-h-11 whitespace-nowrap px-1 text-slate-300 underline-offset-2 hover:text-white hover:underline md:min-h-0 md:px-0" data-testid="sign-out">Sign out</button></form>
          </div>
        </div>
      </header>
      <main id="main" tabIndex={-1} className="mx-auto w-full outline-none min-w-0 max-w-[1500px] px-4 pt-5 pb-[calc(5rem+env(safe-area-inset-bottom))] md:px-8 md:pb-24 md:pt-8">
        {ctx.role === 'viewer' ? <p className="mb-4 rounded-md bg-tint-3 p-3 text-sm text-ink" data-testid="view-only">You have view-only access. An owner can change that in Settings.</p> : null}
        {ctx.role === 'viewer' ? <ViewOnly>{children}</ViewOnly> : children}
        <FeedbackButton />
      </main>
      <MobileTabs showDev={!isProd()} live={live} only={only} admin={admin} />
    </div>
  );
}

/** The shell for a platform admin with no company (issue 254): the admin pages, a way to set up a company, sign out. */
function AdminOnlyShell({ children }: { children: ReactNode }) {
  return (
    <div className="app-shell min-h-dvh">
      <header className="sticky top-0 z-30 bg-slate-950 text-slate-300" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="chevrons" />
        <div className="mx-auto flex max-w-[1500px] items-center gap-3 px-4 py-2 md:px-8">
          <Link href="/admin/companies" className="shrink-0" aria-label="Flake admin"><Wordmark /></Link>
          <nav aria-label="Main" className="flex min-w-0 flex-1 items-center gap-3 text-sm">
            <Link href="/admin/companies" className="min-h-11 content-center font-semibold text-white" data-testid="nav-admin">Admin</Link>
            <Link href="/onboarding" className="min-h-11 content-center whitespace-nowrap underline-offset-2 hover:text-white hover:underline" data-testid="admin-setup-company">Set up a company</Link>
          </nav>
          <form action="/auth/signout" method="post" className="shrink-0"><button type="submit" className="min-h-11 whitespace-nowrap px-1 text-slate-300 underline-offset-2 hover:text-white hover:underline" data-testid="sign-out">Sign out</button></form>
        </div>
      </header>
      <main id="main" tabIndex={-1} className="mx-auto w-full min-w-0 max-w-[1500px] px-4 pb-16 pt-5 outline-none md:px-8 md:pt-8">{children}</main>
    </div>
  );
}
