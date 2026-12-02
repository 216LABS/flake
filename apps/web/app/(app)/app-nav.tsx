'use client';

import { cn } from '@flake/ui';
import { Bug, ClipboardList, CloudSnow, FileCheck2, LayoutDashboard, LifeBuoy, LogOut, Menu, Mountain, Receipt, Route, Settings, ShieldCheck, UserRound, Users, Wrench, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { useModal } from '@/components/use-modal';
import { OPEN_FEEDBACK } from './feedback-button';

const ALL_NAV = [
  ['/dashboard', 'Dashboard', LayoutDashboard],
  ['/storms', 'Storms', CloudSnow],
  ['/customers', 'Customers', Users],
  ['/routes', 'Routes', Route],
  ['/billing', 'Billing', Receipt],
  ['/proof', 'Proof', FileCheck2],
  // Salt as its own place (issue 197).
  ['/salt', 'Salt', Mountain],
  ['/reports', 'Reports', ClipboardList],
  ['/settings', 'Settings', Settings],
  // The storm-night guide (issue 201): a place in the nav, not a lone footer link.
  ['/help', 'Help', LifeBuoy],
] as const;

/** A field lead's nav lists only the pages they can open (issue 227). */
const navFor = (only?: string[]) => (only ? ALL_NAV.filter(([href]) => only.includes(href)) : ALL_NAV);

/** On a phone, the four places a storm night lives get a tab. The rest are one tap away under More. */
const TABS = ['/dashboard', '/storms', '/customers', '/billing'];

const isHere = (path: string, href: string) => path === href || path.startsWith(`${href}/`);

/**
 * 216LABS's own tab (issue 250): every company, read-only. The layout renders it only for a platform admin; for
 * anyone else it isn't in the page at all.
 */
const ADMIN_HREF = '/admin/companies';
const inAdmin = (path: string) => isHere(path, '/admin');

/** "Live" on Storms while a storm runs, so it's one tap from any page (issue 187). */
function LiveDot({ tab = false }: { tab?: boolean }) {
  return (
    <span className={tab ? 'absolute right-[18%] top-1 flex size-2.5' : 'ml-auto inline-flex items-center gap-1 rounded-full bg-beacon px-1.5 py-0.5 text-xs font-bold uppercase tracking-wide text-slate-950'} data-testid="nav-live">
      {tab ? <><span className="absolute inline-flex size-full animate-ping rounded-full bg-beacon opacity-75 motion-reduce:animate-none" aria-hidden="true" /><span className="relative inline-flex size-2.5 rounded-full bg-beacon" aria-hidden="true" /><span className="sr-only">Live storm</span></> : 'Live'}
    </span>
  );
}

/** The sidebar on a desk. Phones get the bottom tab bar below instead (issue 40). */
export function AppNav({ showDev, live = false, only, admin = false }: { showDev: boolean; live?: boolean; only?: string[]; admin?: boolean }) {
  const NAV = navFor(only);
  const path = usePathname();
  const item = 'flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium transition-colors';
  return (
    <nav aria-label="Main" className="hidden flex-col gap-1 whitespace-nowrap md:flex">
      {NAV.map(([href, label, Icon]) => {
        const here = isHere(path, href);
        return (
          <Link key={href} href={href} aria-current={here ? 'page' : undefined} className={cn(item, here ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-slate-900 hover:text-white')}>
            <Icon size={17} aria-hidden="true" className={here ? 'text-beacon' : undefined} />
            {label}
            {live && href === '/storms' ? <LiveDot /> : null}
          </Link>
        );
      })}
      {admin ? (
        <Link href={ADMIN_HREF} aria-current={inAdmin(path) ? 'page' : undefined} data-testid="nav-admin" className={cn(item, inAdmin(path) ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-slate-900 hover:text-white')}>
          <ShieldCheck size={17} aria-hidden="true" className={inAdmin(path) ? 'text-beacon' : undefined} />Admin
        </Link>
      ) : null}
      {showDev ? <Link href="/dev" className={cn(item, 'text-amber-300 hover:bg-slate-900')}><Wrench size={17} aria-hidden="true" />Dev</Link> : null}
    </nav>
  );
}

/**
 * A thumb-reach tab bar fixed to the bottom of a phone, clear of the home indicator. It stays put on a long storm
 * board or customer list, where a nav at the top would have scrolled away.
 */
export function MobileTabs({ showDev, live = false, only, admin = false }: { showDev: boolean; live?: boolean; only?: string[]; admin?: boolean }) {
  const NAV = navFor(only);
  const path = usePathname();
  const [more, setMore] = useState(false);
  const menu = useRef<HTMLElement>(null);
  useModal(menu, { active: more });
  useEffect(() => setMore(false), [path]);
  useEffect(() => {
    if (!more) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMore(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [more]);
  // Account sits in the header on a desk; on a phone it's here, so the header keeps room for the company name (issue 242).
  const rest = [...NAV.filter(([href]) => !TABS.includes(href)), ['/account', 'Account', UserRound] as const];
  const inMore = rest.some(([href]) => isHere(path, href)) || (showDev && isHere(path, '/dev'));
  const tab = 'flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-xs font-medium';
  const row = 'flex min-h-12 w-full items-center gap-3 rounded-md px-3 text-left text-base font-medium hover:bg-slate-900';
  return (
    <div className="md:hidden print:hidden">
      {/* A real dim over the page in light and dark (issue 264); tapping it closes the sheet. */}
      {more ? <button type="button" aria-label="Close menu" className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[2px]" onClick={() => setMore(false)} /> : null}
      {/* The sheet hangs off the tab bar itself, so the two always meet with no gap (issue 264). */}
      <div className="fixed inset-x-0 bottom-0 z-50">
      {more ? (
        <nav ref={menu} aria-label="More" id="more-menu" data-testid="more-menu" className="absolute inset-x-0 bottom-full max-h-[70dvh] overflow-y-auto rounded-t-popup border-t border-slate-800 bg-slate-950 p-2 text-slate-200 shadow-popup">
          <ul className="flex flex-col gap-0.5">
            {[...rest, ...(showDev ? ([['/dev', 'Dev', Wrench]] as const) : [])].map(([href, label, Icon]) => {
              const here = isHere(path, href);
              return (
                <li key={href}>
                  <Link href={href} aria-current={here ? 'page' : undefined} className={cn(row, here ? 'bg-slate-800 text-white' : '')}>
                    <Icon size={20} aria-hidden="true" className={here ? 'text-beacon' : undefined} />{label}
                  </Link>
                </li>
              );
            })}
            {/* Report a problem lives here on a phone instead of floating over cards (issue 261). */}
            <li><button type="button" className={row} data-testid="more-feedback" onClick={() => { setMore(false); window.dispatchEvent(new Event(OPEN_FEEDBACK)); }}><Bug size={20} aria-hidden="true" />Report a problem</button></li>
            <li><form action="/auth/signout" method="post"><button type="submit" className={row} data-testid="more-sign-out"><LogOut size={20} aria-hidden="true" />Sign out</button></form></li>
          </ul>
        </nav>
      ) : null}
      <nav aria-label="Main" data-testid="tab-bar" className="flex border-t border-slate-800 bg-slate-950 text-slate-300" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
        {NAV.filter(([href]) => TABS.includes(href)).map(([href, label, Icon]) => {
          const here = isHere(path, href) && !more;
          return (
            <Link key={href} href={href} aria-current={here ? 'page' : undefined} className={cn(tab, 'relative', here ? 'text-white' : 'hover:text-white')}>
              <Icon size={22} aria-hidden="true" className={here ? 'text-beacon' : undefined} />{label}
              {live && href === '/storms' ? <LiveDot tab /> : null}
            </Link>
          );
        })}
        {admin ? (
          <Link href={ADMIN_HREF} aria-current={inAdmin(path) && !more ? 'page' : undefined} data-testid="tab-admin" className={cn(tab, inAdmin(path) && !more ? 'text-white' : 'hover:text-white')}>
            <ShieldCheck size={22} aria-hidden="true" className={inAdmin(path) && !more ? 'text-beacon' : undefined} />Admin
          </Link>
        ) : null}
        <button type="button" data-testid="more-tab" aria-expanded={more} aria-controls="more-menu" className={cn(tab, (inMore || more) ? 'text-white' : 'hover:text-white')} onClick={() => setMore(!more)}>
          {more ? <X size={22} aria-hidden="true" className="text-beacon" /> : <Menu size={22} aria-hidden="true" className={inMore ? 'text-beacon' : undefined} />}More
        </button>
      </nav>
      </div>
    </div>
  );
}
