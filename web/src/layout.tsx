// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router';
import { api } from './lib/api';
import { Button, cx } from './lib/ui';

export interface User { address: string; displayName: string; role: 'user' | 'admin'; deliveryMode: 'local' | 'forward'; canSend: boolean; forwardTo: string | null; heldReminderDays: number | null; heldReminderHour: number | null; heldReminderTimeZone: string | null; webmailUrl: string; mailHost: string }
const Session = createContext<{ user: User | null | undefined; refresh: () => Promise<void> }>({ user: undefined, refresh: async () => {} });
export const useSession = () => useContext(Session);
export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const refresh = useCallback(() => api('/auth/me').then((r) => setUser(r.user && { ...r.user, webmailUrl: r.webmailUrl, mailHost: r.mailHost }), () => setUser(null)), []);
  useEffect(() => { void refresh(); }, [refresh]);
  return <Session value={{ user, refresh }}>{children}</Session>;
}

function ThemeButton() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  return (
    <Button kind="quiet" small aria-label={dark ? 'Use light colors' : 'Use dark colors'} onClick={() => {
      document.documentElement.classList.toggle('dark', !dark);
      try { localStorage.setItem('theme', dark ? 'light' : 'dark'); } catch { /* storage may be blocked */ }
      setDark(!dark);
    }}>{dark ? 'Light' : 'Dark'}</Button>
  );
}
// The service's name and domain come from the server's settings (SITE_NAME, MAIL_DOMAIN), asked once per page load.
let siteInfo: Promise<{ siteName: string; domain: string }> | null = null;
export function useSite() {
  const [site, setSite] = useState<{ siteName: string; domain: string } | null>(null);
  useEffect(() => {
    (siteInfo ??= api('/public/info')).then((s) => { document.title = s.siteName; setSite(s); }, () => { siteInfo = null; });
  }, []);
  return site;
}
const Logo = () => {
  const site = useSite();
  return (
    <Link to="/" className="flex items-center gap-2 font-bold tracking-tight whitespace-nowrap">
      <img src="/favicon.svg" alt="" className="size-7" />{site?.siteName ?? 'AlgoMail'}
    </Link>
  );
};
const link = ({ isActive }: { isActive: boolean }) =>
  cx('rounded-lg px-3 py-1.5 text-sm font-medium whitespace-nowrap', isActive ? 'bg-sunk text-ink' : 'text-soft hover:text-ink');

export function PublicLayout() {
  const { user } = useSession();
  const site = useSite();
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-line bg-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
          <Logo />
          <nav className="ml-auto flex flex-wrap items-center gap-1" aria-label="Main">
            <NavLink to="/send" className={link}>Send</NavLink>
            <NavLink to="/agents" className={link}>For agents</NavLink>
            <NavLink to={user ? '/mail' : '/login'} className={link}>{user ? 'My mail' : 'Sign in'}</NavLink>
            <ThemeButton />
          </nav>
        </div>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8"><Outlet /></main>
      <footer className="border-t border-line px-4 py-5 text-center text-sm text-soft">{site ? `${site.siteName}, the paid front door of ${site.domain}` : '\u00a0'}</footer>
    </div>
  );
}

const MAIL = [['/mail', 'Incoming'], ['/mail/whitelist', 'Whitelist'], ['/mail/payments', 'Payments'], ['/mail/account', 'Account']];
const ADMIN = [['/admin', 'Overview'], ['/admin/messages', 'All mail'], ['/admin/users', 'Users'], ['/admin/invitations', 'Invitations'], ['/admin/whitelist', 'Whitelist'],
  ['/admin/payments', 'Payments'], ['/admin/pricing', 'Pricing'], ['/admin/system', 'System'], ['/admin/audit', 'Audit log']];

export function AppLayout() {
  const { user, refresh } = useSession();
  const navigate = useNavigate();
  const group = (title: string, items: string[][]) => (
    <nav aria-label={title} className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
      <p className="hidden px-3 pt-4 pb-1 text-sm font-semibold text-soft md:block">{title}</p>
      {items.map(([to, label]) => <NavLink key={to} to={to!} end className={link}>{label}</NavLink>)}
    </nav>
  );
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-line bg-card">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
          <Logo />
          <span className="ml-auto max-w-full truncate text-sm text-soft">{user?.address}</span>
          {user && <a href={user.webmailUrl} className="rounded-lg bg-post px-3 py-1.5 text-sm font-semibold text-post-ink hover:opacity-90">Open webmail</a>}
          <ThemeButton />
          <Button kind="quiet" small onClick={() => void api('/auth/logout', {}).then(refresh).then(() => navigate('/'))}>Sign out</Button>
        </div>
      </header>
      <div className="mx-auto grid w-full max-w-7xl flex-1 grid-cols-[minmax(0,1fr)] content-start gap-4 px-4 py-4 md:grid-cols-[11rem_minmax(0,1fr)] md:gap-8 md:py-6">
        <div className="grid content-start gap-1">
          {group('My mail', MAIL)}
          {user?.role === 'admin' && group('Administration', ADMIN)}
        </div>
        <main className="min-w-0"><Outlet /></main>
      </div>
    </div>
  );
}
