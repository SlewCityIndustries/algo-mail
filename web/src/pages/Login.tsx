// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useEffect, useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, useLoad } from '../lib/api';
import { Button, Card, ErrorText, Input, Loading } from '../lib/ui';
import { useSession } from '../layout';

export function Login() {
  const { user, refresh } = useSession();
  const [params] = useSearchParams();
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  // Only paths on this site; "//evil.example" would leave it.
  const next = params.get('next');
  if (user) return <Navigate to={next && /^\/(?![/\\])/.test(next) ? next : '/mail'} replace />;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true); setError(null);
    api('/auth/login', Object.fromEntries(new FormData(e.currentTarget))).then(refresh).catch(setError).finally(() => setBusy(false));
  };
  return (
    <Card className="mx-auto max-w-sm p-6">
      <h1 className="text-xl font-bold">Sign in</h1>
      <form onSubmit={submit} className="mt-5 grid gap-4">
        <Input label="Email address" name="login" required autoComplete="username" autoCapitalize="none" autoFocus />
        <Input label="Password" name="password" type="password" required autoComplete="current-password" />
        <ErrorText error={error} />
        <Button type="submit" kind="primary" busy={busy}>Sign in</Button>
        <p className="text-sm text-soft">Forgot your password? Your administrator can send you a new link.</p>
      </form>
    </Card>
  );
}

export function Setup() {
  const { token } = useParams();
  const { data, error } = useLoad(`/auth/setup/${token}`);
  const { refresh } = useSession();
  const navigate = useNavigate();
  const [failed, setFailed] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  if (!data) return error ? <div className="mx-auto max-w-md"><ErrorText error={error} /></div> : <Loading />;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (f.get('password') !== f.get('repeat')) return setFailed(new Error('The two passwords are different.'));
    setBusy(true); setFailed(null);
    api(`/auth/setup/${token}`, { password: f.get('password') }).then(refresh).then(() => navigate('/mail')).catch(setFailed).finally(() => setBusy(false));
  };
  return (
    <Card className="mx-auto max-w-sm p-6">
      <h1 className="text-xl font-bold">Choose a password</h1>
      <p className="mt-1 text-soft">For {data.address}</p>
      <form onSubmit={submit} className="mt-5 grid gap-4">
        <input type="hidden" name="username" autoComplete="username" value={data.address} readOnly />
        <Input label="New password" name="password" type="password" minLength={12} required autoComplete="new-password" hint="At least 12 characters." />
        <Input label="Repeat the password" name="repeat" type="password" required autoComplete="new-password" />
        <ErrorText error={failed} />
        <Button type="submit" kind="primary" busy={busy}>Save and sign in</Button>
      </form>
    </Card>
  );
}

/** Opening an account from an invitation: the person picks the address (unless one was kept for them) and the password. */
export function Join() {
  const { token } = useParams();
  const { data, error } = useLoad(`/auth/join/${token}`);
  const { refresh } = useSession();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [nameProblem, setNameProblem] = useState<string | null>(null);
  const [failed, setFailed] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const chosen = name.trim().toLowerCase();
  // Tells about a taken name while typing, not only after the whole form.
  useEffect(() => {
    if (!chosen || data?.localPart) { setNameProblem(null); return; }
    const t = setTimeout(() => {
      api(`/auth/join/${token}/name?name=${encodeURIComponent(chosen)}`).then((r) => setNameProblem(r.problem)).catch(() => setNameProblem(null));
    }, 350);
    return () => clearTimeout(t);
  }, [chosen, token, data?.localPart]);
  if (!data) return error ? <Card className="mx-auto max-w-md p-6"><h1 className="text-xl font-bold">This invitation cannot be used</h1><p className="mt-2 text-soft">{error.message}</p></Card> : <Loading />;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (f.get('password') !== f.get('repeat')) return setFailed(new Error('The two passwords are different.'));
    setBusy(true); setFailed(null);
    api(`/auth/join/${token}`, { name: chosen, displayName: f.get('displayName'), password: f.get('password') })
      .then(refresh).then(() => navigate('/mail/account?welcome=1')).catch(setFailed).finally(() => setBusy(false));
  };
  return (
    <Card className="mx-auto max-w-md p-6">
      <h1 className="text-xl font-bold">Open your email account</h1>
      <p className="mt-1 text-soft">{data.inviter ? `${data.inviter} invited ${data.email}.` : `An invitation for ${data.email}.`}</p>
      {data.message && <blockquote className="mt-4 border-l-4 border-line pl-3 whitespace-pre-line">{data.message}</blockquote>}
      <form onSubmit={submit} className="mt-5 grid gap-4">
        {data.localPart
          ? <div><p className="text-sm font-semibold">Your address</p><p className="mt-1 text-lg font-semibold">{data.localPart}@{data.domain}</p></div>
          : <div className="grid gap-1.5">
              <label htmlFor="join-name" className="text-sm font-semibold">Choose your address</label>
              <div className="flex items-center gap-2">
                <input id="join-name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={64} autoCapitalize="none" autoComplete="off" spellCheck={false} autoFocus
                  pattern="[A-Za-z0-9]([A-Za-z0-9._\-]*[A-Za-z0-9])?" aria-describedby="join-name-hint"
                  className="w-full min-w-0 rounded-lg border border-line bg-card px-3 py-2 text-ink focus:border-post" placeholder="yourname" />
                <span className="shrink-0 text-soft">@{data.domain}</span>
              </div>
              <p id="join-name-hint" className={nameProblem ? 'text-sm text-due' : 'text-sm text-soft'} aria-live="polite">
                {nameProblem ?? (chosen ? `${chosen}@${data.domain} is free.` : 'Letters, digits, dots and dashes. It cannot be changed later.')}</p>
            </div>}
        <Input label="Your name" name="displayName" maxLength={100} autoComplete="name" hint="Shown to the people you write to. Optional." />
        <input type="hidden" name="username" autoComplete="username" value={data.localPart ? `${data.localPart}@${data.domain}` : `${chosen}@${data.domain}`} readOnly />
        <Input label="Password" name="password" type="password" minLength={12} required autoComplete="new-password" hint="At least 12 characters. The same password works in the webmail and in mail apps." />
        <Input label="Repeat the password" name="repeat" type="password" required autoComplete="new-password" />
        <ErrorText error={failed} />
        <Button type="submit" kind="primary" busy={busy} disabled={!!nameProblem}>Open my account</Button>
      </form>
    </Card>
  );
}
