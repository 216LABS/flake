import { createServerClient } from '@supabase/ssr';
import { and, eq, membership, serviceDb, tenant, withUser, type MemberRole, type Tx } from '@flake/db';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { cache } from 'react';
import { HttpError } from './http';
import { RANK_OF, roleAllows, type Role } from './roles';

export type { Role } from './roles';
export interface OfficeContext {
  userId: string;
  email: string | null;
  tenantId: string;
  /** The rank this member acts with: one of the original three (issue 227). */
  role: Role;
  /** Their actual role, including branch manager, billing and field lead. */
  memberRole?: MemberRole;
  /** Branches they're limited to; null is every branch. */
  branchIds?: string[] | null;
  tenant: typeof tenant.$inferSelect;
}

export async function supabaseServer() {
  const store = await cookies();
  return createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => {
        try {
          list.forEach(({ name, value, options }) => store.set(name, value, options));
        } catch {
          // Server components can't set cookies; the proxy refreshes sessions.
        }
      },
    },
  });
}

/**
 * The signed-in person, checked with Supabase Auth once per request: the layout and the page both ask, and each ask was
 * a network call to Auth (speed pass, Dec 2: 3 to 4 per page). React's cache lasts one server request, never longer.
 */
export const currentUser = cache(async (): Promise<{ id: string; email: string | null } | null> => {
  const supabase = await supabaseServer();
  const { data } = await supabase.auth.getUser();
  return data.user ? { id: data.user.id, email: data.user.email ?? null } : null;
});

/** Their membership and company, once per request too. */
const contextFor = cache(async (user: { id: string; email: string | null }): Promise<OfficeContext | null> => contextForUncached(user));

async function contextForUncached(user: { id: string; email: string | null }): Promise<OfficeContext | null> {
  const [m] = await serviceDb().select().from(membership).where(eq(membership.user_id, user.id)).limit(1);
  if (!m) return null;
  const [t] = await serviceDb().select().from(tenant).where(eq(tenant.id, m.tenant_id));
  if (!t) return null;
  return { userId: user.id, email: user.email, tenantId: t.id, role: RANK_OF[m.role], memberRole: m.role, branchIds: m.branch_ids ?? null, tenant: t };
}

/** For pages: sends visitors to login, and new users to company setup. */
export async function requirePage(): Promise<OfficeContext> {
  const user = await currentUser();
  if (!user) redirect('/login');
  const ctx = await contextFor(user);
  if (!ctx) redirect('/onboarding');
  // A field lead opening a money page lands on the storm board instead (issue 227).
  if (!roleAllows(ctx.memberRole ?? ctx.role, (await headers()).get('x-flake-path'))) redirect('/storms');
  return ctx;
}

/**
 * For 216LABS's admin pages (issue 254): the admin's own company isn't needed, so a platform admin with no company
 * gets the page instead of company setup. Anyone `allowed` turns away gets the same 404 as a missing page. The
 * company, when there is one, only supplies the time zone.
 */
export async function requireAdminPage(allowed: (email: string | null) => boolean): Promise<{ email: string | null; timezone: string; ctx: OfficeContext | null }> {
  const user = await currentUser();
  if (!user) redirect('/login');
  if (!allowed(user.email)) notFound();
  const ctx = await contextFor(user);
  return { email: user.email, timezone: ctx?.tenant.timezone ?? 'America/New_York', ctx };
}

/** The signed-in person and their company, or null for either; for the app layout, which decides what to show. */
export async function pageContext() {
  const user = await currentUser();
  return user ? { user, ctx: await contextFor(user) } : null;
}

/** For API routes: 401 with no session, 403 when the role is too low. */
export async function requireApi(minRole: Role = 'viewer'): Promise<OfficeContext> {
  const user = await currentUser();
  if (!user) throw new HttpError(401, 'Sign in first');
  const ctx = await contextFor(user);
  if (!ctx) throw new HttpError(403, 'No company on this account');
  const rank: Record<Role, number> = { viewer: 0, dispatcher: 1, owner: 2 };
  if (rank[ctx.role] < rank[minRole]) throw new HttpError(403, 'Your role cannot do this');
  const h = await headers();
  if (!roleAllows(ctx.memberRole ?? ctx.role, h.get('x-flake-path'), h.get('x-flake-method') ?? 'GET')) throw new HttpError(403, 'Your role cannot do this');
  return ctx;
}

/** Runs as the signed-in user so Postgres RLS applies. */
export const asUser = <T>(ctx: Pick<OfficeContext, 'userId'>, fn: (tx: Tx) => Promise<T>) => withUser(ctx.userId, fn);

export async function isMember(userId: string, tenantId: string) {
  const [m] = await serviceDb().select().from(membership).where(and(eq(membership.user_id, userId), eq(membership.tenant_id, tenantId)));
  return Boolean(m);
}
