// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, Outlet, RouterProvider } from 'react-router';
import './index.css';
import { Toaster, Loading } from './lib/ui';
import { PublicLayout, AppLayout, SessionProvider, useSession } from './layout';
import { Landing } from './pages/Landing';
import { Send } from './pages/Send';
import { Agents } from './pages/Agents';
import { Join, Login, Setup } from './pages/Login';
import { WhitelistAnswer } from './pages/WhitelistAnswer';

const Pay = lazy(() => import('./pages/Pay'));
const portal = () => import('./pages/Portal');
const admin = () => import('./pages/Admin');
const pick = <K extends string>(load: () => Promise<Record<K, React.ComponentType>>, name: K) =>
  lazy(() => load().then((m) => ({ default: m[name] })));
const Messages = pick(portal, 'Messages'), MyWhitelist = pick(portal, 'MyWhitelist'), MyPayments = pick(portal, 'MyPayments'), Account = pick(portal, 'Account');
const Overview = pick(admin, 'Overview'), Users = pick(admin, 'Users'), Invitations = pick(admin, 'Invitations'), AllWhitelist = pick(admin, 'AllWhitelist'), AllMessages = pick(admin, 'AllMessages'),
  AllPayments = pick(admin, 'AllPayments'), Pricing = pick(admin, 'Pricing'), System = pick(admin, 'System'), Audit = pick(admin, 'Audit');

const Root = () => <SessionProvider><Toaster><Suspense fallback={<Loading />}><Outlet /></Suspense></Toaster></SessionProvider>;
function Guard({ admin }: { admin?: boolean }) {
  const { user } = useSession();
  if (user === undefined) return <Loading />;
  if (!user) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname)}`} replace />;
  if (admin && user.role !== 'admin') return <Navigate to="/mail" replace />;
  return <AppLayout />;
}

const router = createBrowserRouter([{
  element: <Root />,
  children: [
    { element: <PublicLayout />, children: [
      { path: '/', element: <Landing /> }, { path: '/send', element: <Send /> }, { path: '/agents', element: <Agents /> },
      { path: '/pay/:token', element: <Pay /> }, { path: '/w/:token', element: <WhitelistAnswer /> },
      { path: '/login', element: <Login /> }, { path: '/setup/:token', element: <Setup /> }, { path: '/join/:token', element: <Join /> },
      { path: '*', element: <div className="py-24 text-center"><h1 className="text-2xl font-bold">There is no page here</h1><a className="text-post underline" href="/">Go to the start page</a></div> },
    ] },
    { element: <Guard />, children: [
      { path: '/mail', element: <Messages /> }, { path: '/mail/whitelist', element: <MyWhitelist /> },
      { path: '/mail/payments', element: <MyPayments /> }, { path: '/mail/account', element: <Account /> },
    ] },
    { element: <Guard admin />, children: [
      { path: '/admin', element: <Overview /> }, { path: '/admin/users', element: <Users /> }, { path: '/admin/invitations', element: <Invitations /> }, { path: '/admin/messages', element: <AllMessages /> },
      { path: '/admin/whitelist', element: <AllWhitelist /> }, { path: '/admin/payments', element: <AllPayments /> },
      { path: '/admin/pricing', element: <Pricing /> }, { path: '/admin/system', element: <System /> }, { path: '/admin/audit', element: <Audit /> },
    ] },
  ],
}]);
createRoot(document.getElementById('root')!).render(<StrictMode><RouterProvider router={router} /></StrictMode>);
