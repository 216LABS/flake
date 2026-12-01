import { isLocalOrTest } from './env';

/**
 * Is this person on the ADMIN_EMAILS list (216LABS)? Local and test runs with no list treat everyone as an admin; with
 * a list, it applies there too. No database, so the request proxy can call it.
 */
export function isAdminEmail(email: string | null | undefined): boolean {
  const admins = (process.env.ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!admins.length) return isLocalOrTest();
  return Boolean(email && admins.includes(email.toLowerCase()));
}
