// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type FormEvent } from 'react';
import { api, ago, bytes, usd, useLoad } from '../lib/api';
import { Badge, Button, Card, Copy, Empty, ErrorText, Input, Loading, Notice, PageTitle, Pager, Select, useAction } from '../lib/ui';
import { BulkBar, Facts, FilterBar, isWaiting, PaymentTable, SelectBox, Sender, StatusBadges, WhitelistForm, WhitelistTable, useSelection, type Message } from './mail';
import { useSession } from '../layout';
import { useSearchParams } from 'react-router';

export function Messages() {
  const [status, setStatusRaw] = useState('held');
  const [q, setQRaw] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const { data, error, reload } = useLoad(`/me/messages?page=${page}&q=${encodeURIComponent(q)}${status === 'all' ? '' : `&status=${status}`}`, 30000);
  const selection = useSelection(data?.items);
  const setStatus = (s: string) => { setStatusRaw(s); setPage(1); };
  if (open) return <Reader id={open} back={() => { setOpen(null); reload(); }} />;
  const c = data?.counts;
  return <>
    <PageTitle lead="What arrived for you, and what is waiting for payment. Read and write your email in the webmail or your mail program.">Incoming email</PageTitle>
    <Prompts reload={reload} />
    <Card>
      <FilterBar status={status} setStatus={setStatus} q={q} setQ={(v) => { setQRaw(v); setPage(1); }} options={[
        ['held', `Held${c?.held ? ` (${c.held})` : ''}`], ['released', 'Delivered'], ['blocked', `Blocked${c?.blocked ? ` (${c.blocked})` : ''}`], ['expired', 'Expired'], ['all', 'All']]} />
      <ErrorText error={error} />
      <BulkBar selection={selection} path="/me/messages/bulk" whitelist reload={reload} />
      {!data ? !error && <Loading /> : !data.items.length ? <Empty title={q ? 'Nothing matches this search' : status === 'held' ? 'No email is waiting for payment' : 'No messages here'}>{status === 'released' && !q && 'Whitelisted and paid email is listed here as soon as it arrives.'}</Empty> : (
        <ul className="border-t border-line">
          {data.items.map((m: Message) => (
            <li key={m.id} className="flex border-b border-line last:border-0">
              {selection.waiting.length > 0 && <label className="flex w-11 shrink-0 cursor-pointer items-center justify-center pl-1">{isWaiting(m) && <SelectBox m={m} selection={selection} />}</label>}
              <button type="button" onClick={() => setOpen(m.id)} className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-3 text-left hover:bg-sunk/60 md:grid-cols-[14rem_minmax(0,1fr)_auto_4.5rem]">
                <Sender m={m} />
                <span className={"order-3 col-span-2 truncate md:order-none md:col-span-1"}>{m.subject || '(no subject)'}</span>
                <span className="order-4 col-span-2 md:order-none md:col-span-1"><StatusBadges m={m} /></span>
                <span className="text-right text-sm whitespace-nowrap text-soft">{ago(m.received_at)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {data && <Pager page={page} more={data.more} go={setPage} />}
    </Card>
  </>;
}

function Prompts({ reload }: { reload: () => void }) {
  const { data, reload: again } = useLoad('/me/prompts');
  const [busy, run] = useAction();
  if (!data?.items.length) return null;
  const answer = (id: string, value: string) => void run(() => api(`/me/prompts/${id}`, { answer: value }).then(() => { again(); reload(); }));
  return (
    <div className="mb-5 grid gap-2">
      {data.items.map((p: any) => (
        <Card key={p.id} className="flex flex-wrap items-center justify-between gap-3 border-post/40 p-4">
          <p className="min-w-0"><span className="font-semibold break-all">{p.from_addr}</span> paid to write to you. Whitelist them?</p>
          <div className="flex gap-2"><Button small kind="primary" disabled={busy} onClick={() => answer(p.id, 'yes')}>Yes</Button><Button small disabled={busy} onClick={() => answer(p.id, 'no')}>No</Button></div>
        </Card>
      ))}
    </div>
  );
}

function Reader({ id, back }: { id: string; back: () => void }) {
  const { data: m, error, reload } = useLoad<Message>(`/me/messages/${id}`);
  const [busy, run] = useAction();
  const [plain, setPlain] = useState(false);
  const { user } = useSession();
  if (!m) return error ? <><Button small onClick={back}>Back</Button><div className="mt-4"><ErrorText error={error} /></div></> : <Loading />;
  const waiting = ['held', 'blocked', 'expired'].includes(m.status);
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap gap-2">
        <Button small onClick={back}>Back to messages</Button>
        {waiting && <Button small kind="primary" busy={busy} onClick={() => void run(() => api(`/me/messages/${id}/release`, {}).then(reload), 'The email was delivered without payment.')}>Deliver without payment</Button>}
        {m.from_addr && !(m.status === 'released' && m.release_reason === 'whitelist') && <Button small busy={busy} onClick={() => void run(() => api('/me/whitelist', { pattern: m.from_addr }).then(reload), `${m.from_addr} is whitelisted.`)}>Whitelist sender</Button>}
        {m.status === 'released' && m.body && <a href={`/api/me/messages/${id}/raw`} className="rounded-lg border border-line bg-card px-2.5 py-1.5 text-sm font-semibold hover:bg-sunk">Download original</a>}
        {waiting && <Button small kind="danger" busy={busy} onClick={() => { if (confirm('Delete this message for good?')) void run(() => api(`/me/messages/${id}/delete`, {}), 'The message was deleted.').then((ok) => ok && back()); }}>Delete</Button>}
      </div>
      <Card>
        <div className="border-b border-line p-5">
          <h1 className="text-xl font-bold break-words">{m.subject || '(no subject)'}</h1>
          <p className="mt-1 break-all"><span className="font-semibold">{m.from_name || m.from_addr}</span>{m.from_name && <span className="text-soft"> {m.from_addr}</span>}</p>
          <div className="mt-2"><StatusBadges m={m} /></div>
          <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-soft">Delivery details</summary><div className="mt-3"><Facts m={m} /></div></details>
        </div>
        {m.body ? <>
          {m.body.html && !plain ? <HtmlBody html={m.body.html} /> : <pre className="p-5 font-sans break-words whitespace-pre-wrap">{m.body.text || '(This message has no text.)'}</pre>}
          <div className="flex flex-wrap items-center gap-3 border-t border-line px-5 py-3 text-sm text-soft">
            {m.body.html && <Button small kind="quiet" onClick={() => setPlain(!plain)}>{plain ? 'Show formatted' : 'Show plain text'}</Button>}
            {m.body.html && !plain && <span>Images are hidden, so the sender cannot see that you read this.</span>}
            {m.body.attachments.map((a: any, i: number) => <Badge key={i}>{a.name || a.type} · {bytes(a.size)}</Badge>)}
            {m.body.attachments.length > 0 && <span>Attachments are in the downloaded original.</span>}
          </div>
        </> : (
          <div className="p-5">
            {m.status === 'released'
              ? <Notice>This page keeps the content for a limited time only. The email itself is in your {user?.deliveryMode === 'forward' ? 'other mailbox' : 'mailbox'}.</Notice>
              : <Notice tone="warn">The content opens once the sender has paid, is whitelisted, or you deliver it without payment.</Notice>}
          </div>
        )}
      </Card>
      {m.payments?.length > 0 && <Card><h2 className="px-5 pt-4 font-bold">Payments</h2><PaymentTable items={m.payments.map((p: any) => ({ ...p, subject: m.subject, fromAddr: m.from_addr }))} /></Card>}
    </div>
  );
}

/** Sanitized on the server, then shown in a frame without scripts. Two walls, since email is hostile input. */
function HtmlBody({ html }: { html: string }) {
  const [height, setHeight] = useState(400);
  const doc = `<!doctype html><meta name="color-scheme" content="light"><style>body{font:16px/1.5 system-ui,sans-serif;margin:20px;color:#151c2c;background:#fff;overflow-wrap:anywhere}img{max-width:100%}table{max-width:100%}</style>${html}`;
  return <iframe title="Message" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer" srcDoc={doc} style={{ height }} className="block w-full rounded-b-xl bg-white"
    onLoad={(e) => setHeight(Math.min(20000, (e.currentTarget.contentDocument?.documentElement.scrollHeight ?? 400) + 4))} />;
}

export function MyWhitelist() {
  const { data, error, reload } = useLoad('/me/whitelist');
  return <>
    <PageTitle lead="These senders reach you without paying. They still have to prove who they are through SPF or DKIM, which most mail services do.">Whitelist</PageTitle>
    <div className="grid gap-5">
      <Card><WhitelistForm post={(b) => api('/me/whitelist', b)} reload={reload} /></Card>
      <ErrorText error={error} />
      <Card>{!data ? <Loading /> : data.items.length ? <WhitelistTable items={data.items} remove={(id) => api(`/me/whitelist/${id}`, undefined, 'DELETE').then(reload)} /> : <Empty title="Your whitelist is empty">Add people and services whose email you always want, such as your bank or your family.</Empty>}</Card>
      {data?.global.length > 0 && <Card><h2 className="px-5 pt-4 font-bold">Whitelisted for everyone by the administrator</h2><WhitelistTable items={data.global} /></Card>}
    </div>
  </>;
}

export function MyPayments() {
  const { data, error } = useLoad('/me/payments');
  return <>
    <PageTitle lead="What strangers pay to reach you, and what they paid.">Payments</PageTitle>
    <PaymentSettings />
    <Card><ErrorText error={error} />{!data ? !error && <Loading /> : data.items.length ? <PaymentTable items={data.items} /> : <Empty title="No payments yet" />}</Card>
  </>;
}

/** The user's own price and Algorand account. */
function PaymentSettings() {
  const { data, error, reload } = useLoad('/me/payment-settings');
  const [busy, run] = useAction();
  const [address, setAddress] = useState<string | null>(null);
  if (!data) return error ? <ErrorText error={error} /> : <Loading />;
  const current = address ?? data.payToAlgorand;
  const moving = current.trim() !== data.payToAlgorand;
  const price = usd(data.globalPriceUsd);
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const p = String(f.get('priceUsd') ?? '').trim();
    void run(() => api('/me/payment-settings', { priceUsd: p === '' ? null : Number(p), payToAlgorand: current.trim(), password: f.get('password') || undefined }, 'PUT'),
      'Your payment settings were saved.').then((ok) => { if (ok) { setAddress(null); reload(); } });
  };
  if (!data.allowed) {
    return <div className="mb-5"><Card className="p-5"><h2 className="font-bold">Your price</h2>
      <p className="mt-2 text-soft">Strangers pay {data.priceUsd === null ? `the standard price, ${price}` : usd(data.priceUsd)} per email. Payments go to this server's account. Your administrator sets this.</p></Card></div>;
  }
  return <div className="mb-5 max-w-2xl"><Card className="p-5">
    <h2 className="font-bold">Your price and payment account</h2>
    {!data.requirePayment && <div className="mt-3"><Notice tone="warn">Your administrator lets all email through to you for free, so nobody pays at the moment.</Notice></div>}
    <form onSubmit={save} className="mt-4 grid gap-4">
      <Input label="Price per email in USD" name="priceUsd" type="number" step="0.01" min={data.minUsd} max={data.maxUsd} defaultValue={data.priceUsd ?? ''} placeholder={String(data.globalPriceUsd)}
        hint={`Leave empty for the standard price, ${price}. Between ${usd(data.minUsd)} and ${usd(data.maxUsd)}. Senders pay the same value in ALGO or USDC.`} />
      <Input label={`Your Algorand address (${data.network === 'mainnet' ? 'MainNet' : 'TestNet'})`} value={current} onChange={(e) => setAddress(e.target.value)}
        autoCapitalize="characters" spellCheck={false} placeholder="Leave empty to have payments go to this server's account" className="font-mono text-sm"
        hint="Payments for email to you go straight to this account. To receive USDC, the account must opt in to USDC first, for example in Pera Wallet." />
      {data.payToAlgorand && !moving && <ul className="grid gap-1 text-sm">{data.assets.map((a: any) => <li key={a.assetId}>
        <Badge tone={a.ready ? 'ok' : 'warn'}>{a.ready ? 'Accepted' : 'Not yet'}</Badge> {a.symbol}{!a.ready && <span className="text-soft"> — {a.assetId === '0' ? 'the account needs at least 0.1 ALGO' : `opt in to asset ${a.assetId}, then press Save`}</span>}</li>)}</ul>}
      {moving && <Input label="Your password" name="password" type="password" required autoComplete="current-password" hint="Needed to change where your money goes." />}
      <div><Button type="submit" kind="primary" busy={busy}>Save</Button></div>
    </form>
  </Card></div>;
}

const REMINDER_DAYS = [1, 2, 3, 4, 5, 6, 7, 10, 14, 21, 30];

const hourName = (h: number) => new Date(2026, 0, 1, h).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** How often, and at what time, the user is reminded of email that waits for payment. */
function HeldReminder() {
  const { user, refresh } = useSession();
  const [busy, run] = useAction();
  const [changedDays, setDays] = useState<number | null>(null);
  const [changedHour, setHour] = useState<string | null>(null);
  const savedDays = user?.heldReminderDays ?? 0;
  const days = changedDays ?? savedDays;
  // 8:00 is only a suggestion for somebody who turns reminders on. Without a saved hour, they come at any time.
  const hour = changedHour ?? String(user?.heldReminderHour ?? (savedDays ? '' : 8));
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const saved = user?.heldReminderTimeZone;
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const body = days && hour !== '' ? { days, hour: Number(hour), timeZone: here } : { days: days || null };
    void run(() => api('/me/held-reminder', body, 'PUT').then(refresh), days ? 'Your reminder was saved.' : 'You will not get reminders about held email.')
      .then((ok) => { if (ok) { setDays(null); setHour(null); } });
  };
  return (
    <Card className="p-5">
      <h2 className="font-bold">Reminders about held email</h2>
      <p className="mt-1 text-sm text-soft">An email that says how many messages are held waiting for payment, with their subject lines. You get none while nothing is held.</p>
      <form onSubmit={save} className="mt-4 grid gap-4">
        <Select label="Remind me" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={0}>Never</option>
          {REMINDER_DAYS.map((d) => <option key={d} value={d}>{d === 1 ? 'Every day' : `Every ${d} days`}</option>)}
        </Select>
        {days > 0 && <Select label="Time" value={hour} onChange={(e) => setHour(e.target.value)}
          hint={hour === '' ? 'As soon as a reminder is due.' : saved && saved !== here ? `Now set in ${saved} time. Saving here changes that to ${here} time.` : `In your time zone, ${here}. It can arrive a few minutes later.`}>
          <option value="">Any time</option>
          {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourName(h)}</option>)}
        </Select>}
        <Button type="submit" busy={busy} className="justify-self-start">Save reminder</Button>
      </form>
    </Card>
  );
}

export function Account() {
  const { user, refresh } = useSession();
  const [busy, run] = useAction();
  const [params] = useSearchParams();
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form)) as Record<string, string>;
    if ('displayName' in f) return void run(() => api('/me/profile', f, 'PUT').then(refresh), 'Your name was saved.');
    void run(() => api('/auth/password', f), 'Your password was changed. Enter the new one in your mail programs too.').then((ok) => ok && form.reset());
  };
  return (
    <div className="max-w-xl">
      <PageTitle>Account</PageTitle>
      {params.has('welcome') && <div className="mb-5"><Notice tone="ok">Welcome! <strong>{user?.address}</strong> is ready. Read and write your email in the <a className="underline" href={user?.webmailUrl}>webmail</a>, or set up your phone with the settings below.</Notice></div>}
      <div className="grid gap-5">
        <Card className="grid gap-4 p-5">
          <p>Your address is <strong className="break-all">{user?.address}</strong>. {user?.deliveryMode === 'forward' ? <>Delivered email is forwarded to <strong className="break-all">{user.forwardTo}</strong>.</> : <>Read your email in the <a className="font-semibold text-post underline" href={user?.webmailUrl}>webmail</a> or in any mail program.</>}</p>
          <p className="text-sm text-soft">Only an administrator can change where your email goes.</p>
          <form onSubmit={save} className="grid gap-4"><Input label="Your name" name="displayName" defaultValue={user?.displayName} maxLength={100} /><Button type="submit" busy={busy} className="justify-self-start">Save name</Button></form>
        </Card>
        <HeldReminder />
        <Card className="p-5">
          <h2 className="font-bold">Set up a phone or mail program</h2>
          <p className="mt-1 text-sm text-soft">Add an account of the type "IMAP" or "Other" and enter:</p>
          <dl className="mt-4 grid gap-3 text-sm">
            {([['User name', user?.address ?? '', ''], ['Incoming server (IMAP)', user?.mailHost ?? '', 'Port 993, SSL/TLS'], ...(user?.canSend ? [['Outgoing server (SMTP)', user.mailHost, 'Port 465, SSL/TLS. Or port 587 with STARTTLS']] : [])] as string[][]).map(([k, v, hint]) => (
              <div key={k} className="flex items-center justify-between gap-3"><div className="min-w-0"><dt className="text-soft">{k}</dt><dd className="font-semibold break-all">{v}</dd>{hint && <dd className="text-soft">{hint}</dd>}</div><Copy value={v!} /></div>
            ))}
          </dl>
          <p className="mt-4 text-sm text-soft">The password is the same as here, for receiving and for sending.{user && !user.canSend && ' Your administrator has not allowed this account to send.'}</p>
        </Card>
        <Card className="p-5">
          <h2 className="mb-4 font-bold">Change password</h2>
          <form onSubmit={save} className="grid gap-4">
            <Input label="Current password" name="current" type="password" required autoComplete="current-password" />
            <Input label="New password" name="password" type="password" required minLength={12} autoComplete="new-password" hint="At least 12 characters." />
            <Button type="submit" busy={busy} className="justify-self-start">Change password</Button>
          </form>
        </Card>
      </div>
    </div>
  );
}
