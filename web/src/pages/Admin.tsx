// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ago, api, usd, useLoad, when } from '../lib/api';
import { Badge, Button, Card, Check, Copy, cx, Dialog, Empty, ErrorText, Input, Loading, Notice, PageTitle, Pager, Select, Table, TextArea, useAction } from '../lib/ui';
import { BulkBar, Facts, FilterBar, isWaiting, PaymentTable, SelectBox, Sender, StatusBadges, WhitelistForm, WhitelistTable, useSelection, type Message } from './mail';

const num = (v: FormDataEntryValue | null): number | null => (v === null || String(v).trim() === '' ? null : Number(v));

// ---- Overview ------------------------------------------------------------------------------------------------
export function Overview() {
  const { data, error } = useLoad('/admin/stats', 30000);
  if (!data) return error ? <ErrorText error={error} /> : <Loading />;
  const t = data.totals;
  return <>
    <PageTitle>Overview</PageTitle>
    <PaymentHealth />
    <div className="grid gap-5">
      <Card className="grid grid-cols-2 divide-line max-md:gap-y-2 md:grid-cols-5 md:divide-x">
        <Stat label="Waiting for payment" value={t.held + t.settling} to="/admin/messages" />
        <Stat label="Received, 30 days" value={t.received30} />
        <Stat label="Delivered, 30 days" value={t.delivered30} />
        <Stat label="Blocked as spam, 30 days" value={t.blocked30} />
        <Stat label="Revenue, 30 days" value={usd(data.revenue30.usd)} to="/admin/payments" />
      </Card>
      <Card className="p-5"><h2 className="font-bold">Email per day</h2><DayChart days={data.days} /></Card>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card><h2 className="px-5 pt-4 font-bold">Revenue, all time</h2>
          {data.revenue.length ? <Table head={['Asset', 'Payments', 'Amount', 'Value when paid']}>
            {data.revenue.map((r: any) => <tr key={r.symbol + r.network}><td className="font-semibold">{r.symbol}</td><td>{r.n}</td><td>{Number(r.amount) / 10 ** r.decimals}</td><td>{r.usd === null ? 'Not priced in USD' : usd(r.usd)}</td></tr>)}
          </Table> : <Empty title="No payments yet" />}
        </Card>
        <Card className="p-5"><h2 className="mb-3 font-bold">Mail server</h2>
          <dl className="grid grid-cols-[1fr_auto] gap-y-2 text-sm">
            {([['Waiting to be sent', data.queue.queued], ['Could not be sent, 7 days', data.queue.failed], ['Bounced, 7 days', data.queue.bounced],
              ['Refused: unknown mailbox, 30 days', data.counters.rejected_unknown_user ?? 0], ['Slowed down by rate limits, 30 days', data.counters.rate_limited ?? 0]] as const)
              .map(([k, v]) => <div key={k} className="contents"><dt className="text-soft">{k}</dt><dd className="text-right font-semibold tabular-nums">{v}</dd></div>)}
          </dl>
        </Card>
      </div>
    </div>
  </>;
}
function Stat({ label, value, to }: { label: string; value: ReactNode; to?: string }) {
  const body = <><p className="text-sm text-soft">{label}</p><p className="mt-1 text-2xl font-bold tracking-tight">{value}</p></>;
  return to ? <Link to={to} className="p-4 hover:bg-sunk/60">{body}</Link> : <div className="p-4">{body}</div>;
}
const SERIES = [['paid', 'Paid', 'bg-[#2a56d8] dark:bg-[#6f90ff]'], ['other', 'Whitelisted or free', 'bg-[#1f9d72] dark:bg-[#2fae82]'], ['unpaid', 'Unpaid', 'bg-[#e0a021] dark:bg-[#c98d14]'], ['blocked', 'Blocked', 'bg-[#8a93a5] dark:bg-[#77829a]']] as const;
function DayChart({ days }: { days: any[] }) {
  const total = (d: any) => SERIES.reduce((n, [k]) => n + d[k], 0);
  const max = Math.max(1, ...days.map(total));
  const label = (d: string) => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
  return (
    <figure>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-soft">{SERIES.map(([k, name, color]) => <li key={k} className="flex items-center gap-1.5"><span className={cx('size-2.5 rounded-sm', color)} />{name}</li>)}</ul>
      <div className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
        <div className="flex h-44 flex-col justify-between text-right text-xs text-soft tabular-nums"><span>{max}</span><span>0</span></div>
        <div className="flex h-44 items-end gap-0.5 border-b border-line">
          {days.map((d) => (
            <div key={d.day} className="group relative flex h-full flex-1 flex-col justify-end gap-0.5" tabIndex={0} aria-label={`${label(d.day)}: ${SERIES.map(([k, name]) => `${name} ${d[k]}`).join(', ')}`}>
              {SERIES.toReversed().map(([k, , color]) => d[k] > 0 && <div key={k} className={cx('w-full first:rounded-t', color)} style={{ height: `${(d[k] / max) * 100}%` }} />)}
              <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 rounded-lg border border-line bg-card px-3 py-2 text-xs whitespace-nowrap shadow-lg group-hover:block group-focus:block">
                <p className="font-semibold">{label(d.day)}</p>{SERIES.map(([k, name]) => <p key={k} className="text-soft">{name}: <span className="text-ink tabular-nums">{d[k]}</span></p>)}
              </div>
            </div>
          ))}
        </div>
        <span /><div className="mt-1 flex justify-between text-xs text-soft"><span>{label(days[0].day)}</span><span>{label(days.at(-1).day)}</span></div>
      </div>
    </figure>
  );
}
function PaymentHealth() {
  const { data } = useLoad('/admin/payment-check');
  if (!data) return null;
  const problems: string[] = [];
  if (!data.configured) problems.push('No Algorand payment address is set, so senders cannot pay and get no payment link.');
  if (data.receiver?.error) problems.push(`The Algorand node could not be asked: ${data.receiver.error}`);
  else for (const r of data.receiver ?? []) if (!r.ready) problems.push(`${r.symbol} payments will fail: ${r.problem}.`);
  if (data.facilitator?.error) problems.push(`The x402 facilitator does not answer: ${data.facilitator.error}`);
  else if (data.facilitator && !data.facilitator.ok) problems.push('The x402 facilitator does not support this Algorand network.');
  if (!problems.length) return null;
  return <div className="mb-5"><Notice tone="due"><p className="font-semibold">Payments need attention</p><ul className="mt-1 list-disc pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul><Link to="/admin/pricing" className="mt-2 inline-block underline">Open pricing</Link></Notice></div>;
}

// ---- All mail ------------------------------------------------------------------------------------------------
export function AllMessages() {
  const [status, setStatus] = useState('held');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<Message | null>(null);
  const [busy, run] = useAction();
  const { data, error, reload } = useLoad(`/admin/messages?page=${page}&q=${encodeURIComponent(q)}${status === 'all' ? '' : `&status=${status}`}`, 20000);
  const selection = useSelection(data?.items);
  const act = (path: string, done: string) => void run(() => api(`/admin/messages/${open!.id}/${path}`, {}), done).then((ok) => { if (ok) { setOpen(null); reload(); } });
  return <>
    <PageTitle lead="Who wrote to whom, and why it is held. Message contents stay private to the recipient.">All mail</PageTitle>
    <Card>
      <FilterBar status={status} setStatus={(s) => { setStatus(s); setPage(1); }} q={q} setQ={(v) => { setQ(v); setPage(1); }} options={[['held', 'Held'], ['settling', 'Payment settling'], ['released', 'Delivered'], ['blocked', 'Blocked'], ['expired', 'Expired'], ['deleted', 'Deleted'], ['all', 'All']]} />
      <ErrorText error={error} />
      <BulkBar selection={selection} path="/admin/messages/bulk" reload={reload} />
      {!data ? !error && <Loading /> : data.items.length ? <Table head={['', 'From', 'To', 'Subject', 'Price', 'Status', 'Received', '']}>
        {data.items.map((m: Message) => <tr key={m.id}>
          <td className="w-4 pr-0!">{isWaiting(m) && <SelectBox m={m} selection={selection} />}</td><td className="max-w-56"><Sender m={m} /></td><td className="max-w-44 truncate">{m.rcpt_addr}</td><td className="max-w-64 truncate">{m.subject || '(no subject)'}</td>
          <td className="whitespace-nowrap">{usd(m.price_usd)}</td><td><StatusBadges m={m} /></td><td className="whitespace-nowrap">{ago(m.received_at)}</td>
          <td className="text-right"><Button small onClick={() => setOpen(m)}>Open</Button></td></tr>)}
      </Table> : <Empty title={status === 'held' ? 'No email is waiting for payment' : 'Nothing to show'} />}
      {data && <Pager page={page} more={data.more} go={setPage} />}
    </Card>
    {open && <Dialog title={open.subject || '(no subject)'} onClose={() => setOpen(null)}>
      <p className="mb-3 font-semibold break-all">{open.from_name} {open.from_addr}</p>
      <Facts m={open} />
      <div className="mt-5 flex flex-wrap gap-2">
        {open.status !== 'released' && open.status !== 'deleted' && <Button kind="primary" small busy={busy} onClick={() => act('release', 'The email was delivered.')}>Deliver without payment</Button>}
        {open.status === 'released' && open.delivery && <Button small busy={busy} onClick={() => act('retry', 'The email is being delivered again.')}>Deliver again</Button>}
        {!['deleted', 'settling', 'released'].includes(open.status) && <Button small kind="danger" busy={busy} onClick={() => act('delete', 'The message was deleted.')}>Delete</Button>}
      </div>
    </Dialog>}
  </>;
}

// ---- Users ---------------------------------------------------------------------------------------------------
export function Users() {
  const { data, error, reload } = useLoad('/admin/users');
  const [edit, setEdit] = useState<any>(null);
  const [link, setLink] = useState<{ link: string; mailed?: boolean } | null>(null);
  return <>
    <PageTitle actions={<div className="flex gap-2"><Link to="/admin/invitations" className="inline-flex items-center rounded-lg border border-line bg-card px-4 py-2.5 font-semibold hover:bg-sunk">Invite by email</Link><Button kind="primary" onClick={() => setEdit({})}>Create user</Button></div>}>Users</PageTitle>
    <ErrorText error={error} />
    <Card>{!data ? !error && <Loading /> : <Table head={['Address', 'Delivery', 'Payment', 'Held', '']}>
      {data.items.map((u: any) => <tr key={u.id}>
        <td><span className="font-semibold">{u.local_part}@{data.domain}</span>{u.display_name && <span className="block text-soft">{u.display_name}</span>}
          <span className="mt-1 flex flex-wrap gap-1.5">{u.role === 'admin' && <Badge tone="post">Admin</Badge>}{!u.active && <Badge tone="due">Disabled</Badge>}{!u.has_password && <Badge tone="warn">No password yet</Badge>}{u.aliases.map((a: any) => <Badge key={a.name}>{a.name}@</Badge>)}</span></td>
        <td className="break-all">{u.delivery_mode === 'forward' ? `Forwards to ${u.forward_to}` : 'Mailbox here'}{!u.can_send && <span className="block text-soft">Cannot send</span>}</td>
        <td className="whitespace-nowrap">{!u.require_payment ? 'Not required' : u.price_usd === null ? 'Global price' : usd(u.price_usd)}</td>
        <td>{u.held}</td><td className="text-right"><Button small onClick={() => setEdit(u)}>Edit</Button></td></tr>)}
    </Table>}</Card>
    {edit && <UserDialog user={edit} domain={data?.domain} close={() => setEdit(null)} reload={reload} showLink={setLink} />}
    {link && <Dialog title="Password link" onClose={() => setLink(null)}>
      <p>{link.mailed ? 'This link was also sent to the forwarding address.' : 'Send this link to the user.'} It works once and expires in 3 days. It is not shown again.</p>
      <p className="my-3 rounded-lg bg-sunk p-3 text-sm break-all">{link.link}</p><Copy value={link.link} label="Copy link" />
    </Dialog>}
  </>;
}
// ---- Invitations -------------------------------------------------------------------------------------------
const INVITE_STATUS: Record<string, [string, 'ok' | 'warn' | 'neutral' | 'post']> = {
  waiting: ['Waiting', 'post'], joined: ['Joined', 'ok'], expired: ['Expired', 'warn'], withdrawn: ['Withdrawn', 'neutral'],
};
export function Invitations() {
  const { data, error, reload } = useLoad('/admin/invitations');
  const [busy, run] = useAction();
  const [sent, setSent] = useState<{ link: string; email: string } | null>(null);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget; const f = new FormData(form);
    void run(async () => { setSent(await api('/admin/invitations', { email: f.get('email'), name: f.get('name'), message: f.get('message') })); },
      'The invitation is on its way.').then((ok) => { if (ok) { form.reset(); reload(); } });
  };
  const again = (i: any) => void run(async () => { setSent(await api(`/admin/invitations/${i.id}/send`, {})); }, 'The invitation was sent again.').then((ok) => ok && reload());
  const withdraw = (i: any) => confirm(`Withdraw the invitation for ${i.email}? Its link stops working.`) &&
    void run(() => api(`/admin/invitations/${i.id}`, undefined, 'DELETE'), 'The invitation was withdrawn.').then((ok) => ok && reload());
  const domain = data?.domain ?? '';
  return <>
    <PageTitle lead="Invite somebody by email. They choose their address and password, and the account opens at once.">Invitations</PageTitle>
    <div className="grid gap-5">
      <Card className="p-5"><form onSubmit={submit} className="grid items-start gap-4 md:grid-cols-2">
        <Input label="Their current email address" name="email" type="email" required placeholder="friend@example.com" />
        <Input label="Address to keep for them" name="name" autoCapitalize="none" spellCheck={false} placeholder="optional"
          hint={`Leave empty to let them choose. Otherwise they get this name@${domain}.`} />
        <div className="md:col-span-2"><TextArea label="Personal note" name="message" rows={3} maxLength={1000} placeholder="Optional. Shown in the email and on the sign-up page." /></div>
        <div><Button type="submit" kind="primary" busy={busy}>Send invitation</Button></div>
      </form>
      <p className="mt-4 text-sm text-soft">New accounts get the usual settings: a mailbox here, may send email, unknown senders pay the global price. Change them under Users. Links expire after 14 days.</p></Card>
      <Card>{!data ? (error ? <div className="p-5"><ErrorText error={error} /></div> : <Loading />) : !data.items.length ? <Empty title="No invitations yet" /> :
        <Table head={['Invited', 'Address', 'Status', '']}>
          {data.items.map((i: any) => { const [label, tone] = INVITE_STATUS[i.status]!; return <tr key={i.id}>
            <td><span className="font-semibold break-all">{i.email}</span><span className="block text-sm text-soft">{ago(i.created_at)}{i.invited_by && `, by ${i.invited_by}`}</span></td>
            <td className="break-all">{i.joined_as ? `${i.joined_as}@${domain}` : i.local_part ? <>{i.local_part}@{domain} <span className="text-soft">(kept)</span></> : <span className="text-soft">They choose</span>}</td>
            <td><Badge tone={tone}>{label}</Badge>{i.status === 'waiting' && <span className="block text-sm text-soft">until {when(i.expires_at)}</span>}</td>
            <td className="text-right whitespace-nowrap">{i.status !== 'joined' && <span className="inline-flex gap-2">
              <Button small disabled={busy} onClick={() => again(i)}>Send again</Button>
              {i.status === 'waiting' && <Button small kind="danger" disabled={busy} onClick={() => withdraw(i)}>Withdraw</Button>}</span>}</td>
          </tr>; })}
        </Table>}</Card>
    </div>
    {sent && <Dialog title="Invitation sent" onClose={() => setSent(null)}>
      <p>We emailed the invitation to <strong>{sent.email}</strong>. If it does not arrive, send them this link yourself. It is not shown again.</p>
      <p className="my-3 rounded-lg bg-sunk p-3 text-sm break-all">{sent.link}</p><Copy value={sent.link} label="Copy link" />
    </Dialog>}
  </>;
}

function UserDialog({ user: u, domain, close, reload, showLink }: { user: any; domain: string; close: () => void; reload: () => void; showLink: (l: any) => void }) {
  const [busy, run] = useAction();
  const [mode, setMode] = useState(u.delivery_mode ?? 'local');
  const [aliases, setAliases] = useState<any[]>(u.aliases ?? []);
  const isNew = !u.id;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = {
      name: f.get('name') ?? undefined, displayName: f.get('displayName'), role: f.has('admin') ? 'admin' : 'user', deliveryMode: mode, forwardTo: f.get('forwardTo') || null,
      active: isNew || f.has('active'), requirePayment: f.has('requirePayment'), canSend: f.has('canSend'), priceUsd: num(f.get('priceUsd')),
    };
    void run(async () => { const r = await api(isNew ? '/admin/users' : `/admin/users/${u.id}`, body, isNew ? 'POST' : 'PUT'); if (r.link) showLink(r); }, 'The user was saved.').then((ok) => { if (ok) { close(); reload(); } });
  };
  return (
    <Dialog title={isNew ? 'Create user' : `${u.local_part}@${domain}`} onClose={close}>
      <form onSubmit={submit} className="grid gap-4">
        {isNew && <Input label="Address" name="name" required autoCapitalize="none" spellCheck={false} placeholder="name" hint={`Becomes name@${domain}. It cannot be changed later.`} />}
        <Input label="Display name" name="displayName" defaultValue={u.display_name ?? ''} maxLength={100} />
        <Select label="Delivered email" value={mode} onChange={(e) => setMode(e.target.value)}><option value="local">Keep in the mailbox on this server</option><option value="forward">Forward to another address instead</option></Select>
        {mode === 'forward' && <Input label="Forward to" name="forwardTo" type="email" required defaultValue={u.forward_to ?? ''} placeholder="name@example.com" />}
        <Check name="canSend" defaultChecked={u.can_send ?? true} label="May send email" hint="Through the webmail and mail programs, only from their own addresses." />
        <Check name="requirePayment" defaultChecked={u.require_payment ?? true} label="Unknown senders must pay" />
        <Input label="Own price in USD" name="priceUsd" type="number" min="0" max="1000" step="0.000001" defaultValue={u.price_usd ?? ''} hint="Leave empty to use the global price." />
        <Check name="admin" defaultChecked={u.role === 'admin'} label="Administrator" hint="Can change prices, payment addresses and all users." />
        {u.pay_to_algorand && <p className="text-sm"><span className="font-semibold">Payments go to the user's own account</span><span className="block font-mono break-all text-soft">{u.pay_to_algorand}</span></p>}
        {!isNew && <Check name="active" defaultChecked={u.active} label="Account is active" hint="Mail to a disabled account is refused." />}
        <Button type="submit" kind="primary" busy={busy}>{isNew ? 'Create user' : 'Save'}</Button>
      </form>
      {!isNew && <div className="mt-6 grid gap-5 border-t border-line pt-5">
        <form className="grid gap-3" onSubmit={(e) => {
          e.preventDefault(); const form = e.currentTarget; const f = new FormData(form);
          const body = { name: String(f.get('alias')).toLowerCase(), bypass: f.has('bypass') };
          void run(() => api(`/admin/users/${u.id}/aliases`, body), 'The alias was added.').then((ok) => { if (ok) { setAliases([...aliases.filter((a) => a.name !== body.name), body]); form.reset(); reload(); } });
        }}>
          <h3 className="font-bold">Other addresses</h3>
          {aliases.map((a) => <div key={a.name} className="flex items-center justify-between gap-2 text-sm"><span>{a.name}@{domain}{a.bypass && <span className="text-soft">, free for everyone</span>}</span>
            <Button small kind="danger" disabled={busy} onClick={() => void run(() => api(`/admin/aliases/${a.name}`, undefined, 'DELETE'), 'The alias was removed.').then((ok) => { if (ok) { setAliases(aliases.filter((x) => x.name !== a.name)); reload(); } })}>Remove</Button></div>)}
          <Input label="Add an address" name="alias" required autoCapitalize="none" placeholder="sales" />
          <Check name="bypass" label="Accept everything without payment" />
          <Button type="submit" small busy={busy} className="justify-self-start">Add address</Button>
        </form>
        <div className="flex flex-wrap gap-2">
          <Button small busy={busy} onClick={() => void run(async () => showLink(await api(`/admin/users/${u.id}/invite`, {})))}>New password link</Button>
          <Button small kind="danger" busy={busy} onClick={() => {
            const password = prompt(`This deletes ${u.local_part}@${domain} with all messages and whitelist entries. Enter your own password to confirm.`);
            if (password) void run(() => api(`/admin/users/${u.id}`, { password }, 'DELETE'), 'The user was deleted.').then((ok) => { if (ok) { close(); reload(); } });
          }}>Delete user</Button>
        </div>
      </div>}
    </Dialog>
  );
}

// ---- Whitelist -----------------------------------------------------------------------------------------------
export function AllWhitelist() {
  const { data, error, reload } = useLoad('/admin/whitelist');
  const users = useLoad('/admin/users').data;
  const [scope, setScope] = useState('all');
  const items = data?.items.filter((w: any) => scope === 'all' || (scope === 'global' ? !w.user_id : w.user_id === scope));
  const options = users?.items.map((u: any) => <option key={u.id} value={u.id}>{u.local_part}@{users.domain}</option>);
  return <>
    <PageTitle lead="Email from these senders is delivered at once, without payment. Entries added here also release matching email that is already held.">Whitelist</PageTitle>
    <div className="grid gap-5">
      <Card><WhitelistForm post={(b) => api('/admin/whitelist', b)} reload={reload} extra={<Select label="Applies to" name="userId"><option value="">Everyone</option>{options}</Select>} /></Card>
      <ErrorText error={error} />
      <Card>
        <div className="w-64 p-4"><Select label="Show" value={scope} onChange={(e) => setScope(e.target.value)}><option value="all">All entries</option><option value="global">Entries for everyone</option>{options}</Select></div>
        {!data ? <Loading /> : items.length ? <WhitelistTable items={items} scope={(w) => w.local_part ? `${w.local_part}@` : <Badge tone="post">Everyone</Badge>} remove={(id) => api(`/admin/whitelist/${id}`, undefined, 'DELETE').then(reload)} /> : <Empty title="No entries here" />}
      </Card>
    </div>
  </>;
}

// ---- Payments ------------------------------------------------------------------------------------------------
export function AllPayments() {
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const { data, error } = useLoad(`/admin/payments?page=${page}&q=${encodeURIComponent(q)}`, 20000);
  return <>
    <PageTitle>Payments</PageTitle>
    <Card>
      <form className="flex items-end gap-3 p-4" onSubmit={(e) => { e.preventDefault(); setPage(1); setQ(String(new FormData(e.currentTarget).get('q'))); }}>
        <div className="min-w-0 flex-1"><Input label="Search" name="q" type="search" placeholder="Transaction, wallet, sender or message id" /></div><Button type="submit">Search</Button>
      </form>
      <ErrorText error={error} />
      {!data ? !error && <Loading /> : data.items.length ? <PaymentTable items={data.items} admin /> : <Empty title="No payments found" />}
      {data && <Pager page={page} more={data.more} go={setPage} />}
    </Card>
  </>;
}

// ---- Pricing and system settings -----------------------------------------------------------------------------
type Values = Record<string, any>;
function useSettings() {
  const { data, error, reload } = useLoad('/admin/settings');
  const [busy, run] = useAction();
  const [pending, setPending] = useState<Values | null>(null);
  const put = (values: Values, password?: string) => api('/admin/settings', { settings: { ...data.settings, ...values }, password }, 'PUT');
  const save = (values: Values) => void run(async () => {
    try { await put(values); reload(); } catch (e) { if ((e as any).status === 428) return setPending(values); throw e; }
  });
  const confirm = pending && <Dialog title="Confirm with your password" onClose={() => setPending(null)}>
    <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); const password = String(new FormData(e.currentTarget).get('password')); void run(() => put(pending, password), 'The settings were saved.').then((ok) => { if (ok) { setPending(null); reload(); } }); }}>
      <p>This change decides where payments go, or which service confirms them.</p>
      {pending.payToAlgorand && <p className="rounded-lg bg-sunk p-3 text-sm break-all">Algorand payments will go to<br /><strong>{pending.payToAlgorand}</strong></p>}
      <Input label="Your password" name="password" type="password" required autoFocus autoComplete="current-password" />
      <Button type="submit" kind="primary" busy={busy}>Save changes</Button>
    </form>
  </Dialog>;
  return { data, error, reload, busy, save, confirm };
}
const NETWORK = { mainnet: 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k', testnet: 'algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe' };
const networkName = (n: string) => (n === NETWORK.mainnet ? 'Algorand MainNet' : n === NETWORK.testnet ? 'Algorand TestNet' : n === 'eip155:8453' ? 'Base' : n);

export function Pricing() {
  const { data, error, reload, busy, save, confirm } = useSettings();
  const [edit, setEdit] = useState<any>(null);
  if (!data) return error ? <ErrorText error={error} /> : <Loading />;
  const s = data.settings;
  const price = (a: any) => a.price_mode === 'fixed' ? `${Number(a.fixed_amount)} ${a.symbol}` : a.usd_rate ? `${Number((s.priceUsd / Number(a.usd_rate)).toFixed(6))} ${a.symbol}` : 'Waiting for a market price';
  return <>
    <PageTitle>Pricing</PageTitle>
    <PaymentHealth key={JSON.stringify(data)} />
    <div className="grid gap-5">
      <Card className="p-5">
        <h2 className="mb-4 font-bold">Where payments go</h2>
        <form key={`pay${s.payToAlgorand}${s.algorandNetwork}`} className="grid max-w-2xl gap-4" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); save({ payToAlgorand: String(f.get('payToAlgorand')).trim(), payToEvm: String(f.get('payToEvm')).trim(), algorandNetwork: f.get('algorandNetwork') }); }}>
          <Input label="Algorand payment address" name="payToAlgorand" defaultValue={s.payToAlgorand} spellCheck={false} autoComplete="off" hint="Left empty, postage goes to SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM (slewcity.algo). This account must be opted in to USDC and every other ASA you accept. Only the address is needed, never a private key." />
          <Select label="Algorand network" name="algorandNetwork" defaultValue={s.algorandNetwork}><option value="mainnet">MainNet (real money)</option><option value="testnet">TestNet (for trying things out)</option></Select>
          <details><summary className="cursor-pointer text-sm font-semibold text-soft">Payment address on other chains</summary><div className="mt-3"><Input label="EVM address" name="payToEvm" defaultValue={s.payToEvm} spellCheck={false} autoComplete="off" placeholder="0x…" hint="For x402 payments by agents on chains such as Base. The human payment page offers Algorand only." /></div></details>
          <Button type="submit" kind="primary" busy={busy} className="justify-self-start">Save payment address</Button>
        </form>
        <p className="mt-4 max-w-2xl rounded-lg bg-sunk p-3 text-sm">
          <strong>Service fee.</strong> Senders who pay postage on Algorand also pay 0.1 ALGO to the developer of the AlgoMail software
          (<span className="break-all">SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM</span>), with an Algorand network fee of 0.003 ALGO.
          It comes on top of your price and does not reduce what you receive. Mail is released only once both have arrived. Payments by agents through x402 carry no service fee.
        </p>
      </Card>
      <Card className="p-5">
        <h2 className="mb-4 font-bold">Price per email</h2>
        <form key={`price${JSON.stringify(s)}`} className="grid max-w-2xl gap-4" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); save({ priceUsd: num(f.get('priceUsd')) ?? 0, dynamicPricing: f.has('dynamicPricing'), perMbUsd: num(f.get('perMbUsd')) ?? 0, spamSurchargeScore: num(f.get('spamSurchargeScore')) ?? 0, spamMultiplier: num(f.get('spamMultiplier')) ?? 1 }); }}>
          <Input label="Price in USD" name="priceUsd" type="number" min="0" max="1000" step="0.000001" required defaultValue={s.priceUsd} hint="0 delivers everything that is not spam for free." className="max-w-48" />
          <Check name="dynamicPricing" defaultChecked={s.dynamicPricing} label="Charge more for large or suspicious email" />
          <div className="grid gap-4 sm:grid-cols-3">
            <Input label="USD per full MB" name="perMbUsd" type="number" min="0" max="100" step="0.000001" defaultValue={s.perMbUsd} />
            <Input label="From spam score" name="spamSurchargeScore" type="number" min="0" max="100" step="0.5" defaultValue={s.spamSurchargeScore} />
            <Input label="Multiply price by" name="spamMultiplier" type="number" min="1" max="100" step="0.5" defaultValue={s.spamMultiplier} />
          </div>
          <Button type="submit" kind="primary" busy={busy} className="justify-self-start">Save price</Button>
          <p className="text-sm text-soft">New prices apply to new email. Email that is already held keeps the price its sender was told.</p>
        </form>
      </Card>
      <Card>
        <div className="flex items-center justify-between gap-3 p-5 pb-2"><h2 className="font-bold">Accepted assets</h2><Button small onClick={() => setEdit({})}>Add asset</Button></div>
        <Table head={['Asset', 'Network', 'Price now', 'Status', '']}>
          {data.assets.map((a: any) => <tr key={a.id}>
            <td className="font-semibold">{a.symbol}<span className="block font-normal break-all text-soft">{a.asset_id === '0' ? 'Native coin' : a.asset_id}</span></td><td>{networkName(a.network)}</td>
            <td>{price(a)}{a.rate_source === 'coinbase' && a.rate_at && <span className="block text-soft">Market price, {ago(a.rate_at)}</span>}</td>
            <td>{!a.enabled ? <Badge>Off</Badge> : a.network.startsWith('algorand:') && a.network !== NETWORK[s.algorandNetwork as 'mainnet'] ? <Badge>Other network</Badge> : !a.network.startsWith('algorand:') && !s.payToEvm ? <Badge tone="warn">No address</Badge> : <Badge tone="ok">Accepted</Badge>}</td>
            <td className="text-right"><Button small onClick={() => setEdit(a)}>Edit</Button></td></tr>)}
        </Table>
      </Card>
    </div>
    {confirm}
    {edit && <AssetDialog asset={edit} network={s.algorandNetwork} close={() => setEdit(null)} reload={reload} />}
  </>;
}
function AssetDialog({ asset: a, network, close, reload }: { asset: any; network: 'mainnet' | 'testnet'; close: () => void; reload: () => void }) {
  const [busy, run] = useAction();
  const [mode, setMode] = useState(a.price_mode ? (a.price_mode === 'fixed' ? 'fixed' : a.rate_source) : 'fixed');
  const plain = (v: any) => (v === null || v === undefined ? '' : String(v).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''));
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    void run(async () => {
      let extra = {};
      try { extra = JSON.parse(String(f.get('extra') || '{}')); } catch { throw new Error('The x402 extras are not valid JSON.'); }
      await api(a.id ? `/admin/assets/${a.id}` : '/admin/assets', {
        network: f.get('network'), assetId: f.get('assetId'), symbol: f.get('symbol'), decimals: num(f.get('decimals')), enabled: f.has('enabled'),
        priceMode: mode === 'fixed' ? 'fixed' : 'usd', rateSource: mode === 'coinbase' ? 'coinbase' : 'manual', usdRate: mode === 'manual' ? f.get('usdRate') : null, fixedAmount: mode === 'fixed' ? f.get('fixedAmount') : null, extra,
      }, a.id ? 'PUT' : 'POST');
    }, 'The asset was saved.').then((ok) => { if (ok) { close(); reload(); } });
  };
  return (
    <Dialog title={a.id ? `Edit ${a.symbol}` : 'Add asset'} onClose={close}>
      <form onSubmit={submit} className="grid gap-4">
        <Input label="Network" name="network" required defaultValue={a.network ?? NETWORK[network]} spellCheck={false} hint="CAIP-2 id. The default is your active Algorand network; eip155:8453 is Base." />
        <div className="grid gap-4 sm:grid-cols-3">
          <Input label="Asset id" name="assetId" required defaultValue={a.asset_id} placeholder="ASA id" spellCheck={false} />
          <Input label="Symbol" name="symbol" required defaultValue={a.symbol} maxLength={12} />
          <Input label="Decimals" name="decimals" type="number" min="0" max="19" required defaultValue={a.decimals} />
        </div>
        <p className="-mt-2 text-sm text-soft">Decimals must match the asset on chain, or senders are charged the wrong amount.</p>
        <Select label="Price" value={mode} onChange={(e) => setMode(e.target.value)}><option value="fixed">A fixed number of tokens per email</option><option value="manual">From the USD price, at a rate I set</option><option value="coinbase">From the USD price, at the market rate (Coinbase)</option></Select>
        {mode === 'fixed' && <Input label="Tokens per email" name="fixedAmount" required inputMode="decimal" defaultValue={plain(a.fixed_amount)} />}
        {mode === 'manual' && <Input label="USD per token" name="usdRate" required inputMode="decimal" defaultValue={plain(a.usd_rate)} hint="1 for a dollar stablecoin." />}
        <Check name="enabled" defaultChecked={a.enabled ?? true} label="Accept this asset" hint="For an ASA, opt your payment account in first." />
        <details><summary className="cursor-pointer text-sm font-semibold text-soft">x402 extras</summary><div className="mt-3"><TextArea label="JSON" name="extra" rows={3} defaultValue={JSON.stringify(a.extra ?? {})} hint="EVM tokens need their EIP-712 name and version here. Leave {} for Algorand." /></div></details>
        <div className="flex gap-2"><Button type="submit" kind="primary" busy={busy}>Save asset</Button>
          {a.id && <Button kind="danger" busy={busy} onClick={() => { if (confirm(`Remove ${a.symbol}? Past payments stay in the log.`)) void run(() => api(`/admin/assets/${a.id}`, undefined, 'DELETE'), 'The asset was removed.').then((ok) => { if (ok) { close(); reload(); } }); }}>Remove</Button>}</div>
      </form>
    </Dialog>
  );
}

export function System() {
  const { data, error, busy, save, confirm } = useSettings();
  if (!data) return error ? <ErrorText error={error} /> : <Loading />;
  const s = data.settings;
  const n = (label: string, name: string, hint?: string, step = '1') => <Input key={name} label={label} name={name} type="number" step={step} min="1" required defaultValue={s[name]} hint={hint} />;
  const section = (title: string, children: ReactNode) => <Card className="p-5"><h2 className="mb-4 font-bold">{title}</h2><div className="grid gap-4 sm:grid-cols-2">{children}</div></Card>;
  return <>
    <PageTitle>System</PageTitle>
    <form key={JSON.stringify(s)} className="grid max-w-3xl gap-5" onSubmit={(e) => {
      e.preventDefault(); const f = new FormData(e.currentTarget); const values: Values = { autoreplyEnabled: f.has('autoreplyEnabled'), whitelistPrompt: f.has('whitelistPrompt'), whitelistRecipients: f.has('whitelistRecipients'), userPayments: f.has('userPayments') };
      for (const k of ['autoreplyPerSenderPerDay', 'holdDays', 'forwardedRetentionDays', 'spamBlockScore', 'sendPerUserPerDay', 'smtpPerIpPerHour', 'smtpPerSenderPerHour', 'userPriceMinUsd', 'userPriceMaxUsd']) values[k] = num(f.get(k));
      for (const k of ['facilitatorUrl', 'algodUrl', 'indexerUrl']) values[k] = String(f.get(k)).trim();
      save(values);
    }}>
      {section('Payment links', <>
        <Check name="autoreplyEnabled" defaultChecked={s.autoreplyEnabled} label="Reply to unknown senders with a payment link" hint="Only verified senders get a reply, so forged mail never makes this server send spam." />
        <Check name="whitelistPrompt" defaultChecked={s.whitelistPrompt} label="Ask to whitelist after the first payment" hint="The recipient gets a yes or no question." />
        <Check name="whitelistRecipients" defaultChecked={s.whitelistRecipients} label="Whitelist everyone a user writes to" hint="So that answers arrive without payment. Entries appear in the user's whitelist." />
        {n('Links per sender per day', 'autoreplyPerSenderPerDay')}
        {n('Days until unpaid email is deleted', 'holdDays')}
      </>)}
      {section('Users\' own prices', <>
        <div className="sm:col-span-2"><Check name="userPayments" defaultChecked={s.userPayments} label="Users may set their own price and Algorand account" hint="Payments for email to such a user go straight to their account, not to yours." /></div>
        <Input label="Lowest price in USD" name="userPriceMinUsd" type="number" step="0.001" min="0" required defaultValue={s.userPriceMinUsd} />
        <Input label="Highest price in USD" name="userPriceMaxUsd" type="number" step="0.01" min="0" required defaultValue={s.userPriceMaxUsd} />
      </>)}
      {section('Limits and spam', <>
        {n('Recipients a user may write to per day', 'sendPerUserPerDay', 'Limits the damage if a password is stolen.')}
        {n('Email per server per hour', 'smtpPerIpPerHour', 'Large services such as Gmail send from many servers.')}
        {n('Email per sender per hour', 'smtpPerSenderPerHour')}
        {n('Block from spam score', 'spamBlockScore', 'Blocked email gets no payment link. Whitelisted senders are not scored out.', '0.5')}
        {n('Days to keep content in this portal', 'forwardedRetentionDays', 'Of delivered email. Mailboxes are not affected; nothing is ever deleted there.')}
      </>)}
      {section('Payment services', <>
        <div className="sm:col-span-2"><Input label="x402 facilitator" name="facilitatorUrl" type="url" required defaultValue={s.facilitatorUrl} hint="Verifies and settles agent payments. It cannot send funds anywhere but your address." /></div>
        <Input label="Algorand node" name="algodUrl" type="url" defaultValue={s.algodUrl} placeholder="Public Nodely endpoint" />
        <Input label="Algorand indexer" name="indexerUrl" type="url" defaultValue={s.indexerUrl} placeholder="Public Nodely endpoint" />
      </>)}
      <Button type="submit" kind="primary" busy={busy} className="justify-self-start">Save settings</Button>
    </form>
    {confirm}
  </>;
}

// ---- Audit log -----------------------------------------------------------------------------------------------
export function Audit() {
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const { data, error } = useLoad(`/admin/audit?page=${page}&q=${encodeURIComponent(q)}`);
  return <>
    <PageTitle lead="Every sign-in, change and payment. Entries cannot be edited or deleted.">Audit log</PageTitle>
    <Card>
      <form className="flex items-end gap-3 p-4" onSubmit={(e) => { e.preventDefault(); setPage(1); setQ(String(new FormData(e.currentTarget).get('q'))); }}>
        <div className="min-w-0 flex-1"><Input label="Search" name="q" type="search" placeholder="User, action or target" /></div><Button type="submit">Search</Button>
      </form>
      <ErrorText error={error} />
      {!data ? !error && <Loading /> : data.items.length ? <Table head={['When', 'Who', 'Action', 'Target', 'Details', 'From']}>
        {data.items.map((a: any) => <tr key={a.id}><td className="whitespace-nowrap">{when(a.at)}</td><td className="max-w-40 truncate" title={a.actor}>{a.actor}</td><td className="font-medium whitespace-nowrap">{a.action}</td><td className="max-w-56 break-all">{a.target}</td>
          <td className="max-w-96 break-all text-soft">{Object.keys(a.detail).length ? JSON.stringify(a.detail) : ''}</td><td className="whitespace-nowrap text-soft">{a.ip}</td></tr>)}
      </Table> : <Empty title="Nothing matches" />}
      {data && <Pager page={page} more={data.more} go={setPage} />}
    </Card>
  </>;
}
