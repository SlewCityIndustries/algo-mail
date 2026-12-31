// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type FormEvent, type ReactNode } from 'react';
import { api, when } from '../lib/api';
import { Badge, Button, Check, cx, Dialog, Input, Select, Table, useAction, useToast, type Tone } from '../lib/ui';

export interface Message {
  id: string; source: string; status: string; hold_reason: string | null; release_reason: string | null; rcpt_addr: string;
  from_addr: string; from_name: string; subject: string; size: number; auth_ok: boolean; spam_score: string; price_usd: string | null;
  autoreply: string | null; received_at: string; released_at: string | null; expires_at: string | null; read_at: string | null; delivery: string | null;
  [key: string]: any;
}
const STATUS: Record<string, [string, Tone]> = {
  held: ['Held', 'due'], settling: ['Payment settling', 'warn'], released: ['Delivered', 'ok'], blocked: ['Blocked', 'neutral'], expired: ['Expired', 'neutral'], deleted: ['Deleted', 'neutral'],
};
const RELEASED: Record<string, string> = { paid: 'Paid', whitelist: 'Whitelisted', exempt: 'No payment needed', free: 'Free', manual: 'Released by hand' };
export function StatusBadges({ m }: { m: Message }) {
  const [label, tone] = STATUS[m.status] ?? [m.status, 'neutral'];
  return (
    <span className="flex flex-wrap gap-1.5">
      {m.status === 'released' ? <Badge tone={m.release_reason === 'paid' ? 'post' : 'ok'}>{RELEASED[m.release_reason ?? ''] ?? label}</Badge> : <Badge tone={tone}>{label}</Badge>}
      {m.status === 'released' && m.delivery === 'queued' && <Badge tone="warn">On its way</Badge>}
      {m.status === 'released' && m.delivery === 'sent' && <Badge tone="ok">Delivered</Badge>}
      {m.status === 'released' && (m.delivery === 'failed' || m.delivery === 'bounced') && <Badge tone="due">Delivery {m.delivery}</Badge>}
    </span>
  );
}
export const Sender = ({ m }: { m: Message }) => (
  <span className="block min-w-0"><span className="block truncate font-semibold">{m.from_name || m.from_addr || '(no sender)'}</span>{m.from_name && <span className="block truncate text-sm text-soft">{m.from_addr}</span>}</span>
);

/** Whether a message can still be delivered by hand or deleted. Only these can be selected. */
export const isWaiting = (m: Message): boolean => ['held', 'blocked', 'expired'].includes(m.status);

/** Which messages of the list are ticked. A message that is gone or no longer waiting drops out by itself. */
export function useSelection(items: Message[] | undefined) {
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const waiting = (items ?? []).filter(isWaiting);
  const selected = waiting.filter((m) => ticked.has(m.id));
  return {
    waiting, selected, has: (m: Message) => selected.includes(m), clear: () => setTicked(new Set()),
    toggle: (m: Message) => setTicked((old) => { const next = new Set(old); if (!next.delete(m.id)) next.add(m.id); return next; }),
    toggleAll: () => setTicked(new Set(selected.length === waiting.length ? [] : waiting.map((m) => m.id))),
  };
}
export type Selection = ReturnType<typeof useSelection>;

const box = 'size-4 shrink-0 cursor-pointer accent-(--post)';
export const SelectBox = ({ m, selection }: { m: Message; selection: Selection }) =>
  <input type="checkbox" className={box} checked={selection.has(m)} onChange={() => selection.toggle(m)} aria-label={`Select ${m.subject || '(no subject)'} from ${m.from_addr || 'unknown sender'}`} />;

const BULK_DONE: Record<string, (n: number) => string> = {
  release: (n) => (n === 1 ? '1 email was delivered without payment.' : `${n} emails were delivered without payment.`),
  delete: (n) => (n === 1 ? '1 message was deleted.' : `${n} messages were deleted.`),
  whitelist: (n) => (n === 1 ? '1 sender is whitelisted.' : `${n} senders are whitelisted.`),
};
/** Select all, and what can be done with the selected messages. The buttons are always there, so the list never jumps. */
export function BulkBar({ selection, path, whitelist, reload }: { selection: Selection; path: string; whitelist?: boolean; reload: () => void }) {
  const [busy, run] = useAction();
  const toast = useToast();
  const { waiting, selected } = selection;
  if (!waiting.length) return null;
  const act = (action: string) => {
    if (action === 'delete' && !confirm(selected.length === 1 ? 'Delete this message for good?' : `Delete these ${selected.length} messages for good?`)) return;
    void run(async () => {
      const r = await api(path, { action, ids: selected.map((m) => m.id) });
      toast(r.changed ? `${BULK_DONE[action]!(r.changed)}${r.released ? ` ${r.released} held ${r.released === 1 ? 'email was' : 'emails were'} delivered.` : ''}`
        : action === 'whitelist' ? 'These senders were whitelisted already.' : 'Nothing was changed. These messages are no longer waiting.');
      selection.clear(); reload();
    });
  };
  const off = busy || !selected.length;
  return (
    <div className={cx('flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line bg-card px-4 py-2.5', selected.length > 0 && 'sticky top-0 z-10 shadow-sm')} role="toolbar" aria-label="Actions for the selected messages">
      <label className="flex min-w-28 cursor-pointer items-center gap-3 text-sm font-semibold">
        <input type="checkbox" className={box} checked={selected.length === waiting.length} onChange={selection.toggleAll}
          ref={(el) => { if (el) el.indeterminate = selected.length > 0 && selected.length < waiting.length; }} />
        {selected.length ? `${selected.length} selected` : 'Select all'}
      </label>
      <div className="flex flex-wrap gap-2">
        <Button small disabled={off} onClick={() => act('release')}>Deliver without payment</Button>
        {whitelist && <Button small disabled={off} onClick={() => act('whitelist')}>Whitelist senders</Button>}
        <Button small kind="danger" disabled={off} onClick={() => act('delete')}>Delete</Button>
      </div>
    </div>
  );
}

const SOURCE: Record<string, string> = { smtp: 'Email', web: 'Web form', x402: 'Agent (x402)', internal: 'This server' };
/** Why a message is where it is. Used by the portal and by the admin list. */
export function Facts({ m }: { m: Message }) {
  const a = m.auth ?? {};
  const facts: [string, ReactNode][] = [
    ['Came through', SOURCE[m.source]], ['To', m.rcpt_addr], ['Received', when(m.received_at)],
    ['Reason', m.hold_reason && m.status !== 'released' ? m.hold_reason : null],
    ['Sender check', m.source === 'smtp' ? `${m.auth_ok ? 'Verified' : 'Not verified'} (SPF ${a.spf ?? 'none'}, DKIM ${a.dkim ?? 'none'}, DMARC ${a.dmarc ?? 'none'})` : m.source === 'internal' ? 'Verified: sent by a user of this server' : 'The sender typed this address; it is not verified'],
    ['Payment link', m.source === 'smtp' && m.status === 'held' ? (m.autoreply === 'sent' ? 'Sent to the sender' : `Not sent: ${m.autoreply ?? 'unknown'}`) : null],
    ['Spam score', `${m.spam_score}${m.spam_reasons?.length ? `: ${m.spam_reasons.join('; ')}` : ''}`],
    ['Sender server', m.client_ip], ['Delivered', when(m.released_at)], ['Deleted unless paid', m.status === 'held' ? when(m.expires_at) : null],
    ['Delivery error', m.delivery_error], ['Message id', <span className="break-all">{m.id}</span>],
  ];
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
      {facts.filter(([, v]) => v).map(([k, v]) => <div key={k} className="contents"><dt className="text-soft">{k}</dt><dd className="break-words">{v}</dd></div>)}
    </dl>
  );
}

export function WhitelistForm({ post, extra, reload }: { post: (body: object) => Promise<any>; extra?: ReactNode; reload: () => void }) {
  const [busy, run] = useAction();
  const toast = useToast();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    void run(async () => {
      const { entry, released } = await post({ pattern: f.get('pattern'), note: f.get('note'), userId: f.get('userId') || null, subdomains: f.has('subdomains'), allowUnauthenticated: f.has('unauth') });
      toast(`${entry.value} is whitelisted.${released ? ` ${released} held ${released === 1 ? 'email was' : 'emails were'} delivered.` : ''}`);
      form.reset(); reload();
    });
  };
  return (
    <form onSubmit={submit} className="grid gap-4 p-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label="Email address or domain" name="pattern" required placeholder="alice@example.com or example.com" autoCapitalize="none" spellCheck={false} />
        {extra ?? <Input label="Note" name="note" maxLength={200} placeholder="Optional" />}
      </div>
      <details className="text-sm"><summary className="cursor-pointer font-semibold text-soft">More options</summary>
        <div className="mt-3 grid gap-3">
          {extra && <Input label="Note" name="note" maxLength={200} placeholder="Optional" />}
          <Check name="subdomains" label="Include subdomains" hint="For a domain: also accept mail.example.com and so on." />
          <Check name="unauth" label="Accept without sender verification" hint="Only for senders without working SPF or DKIM. Anybody who forges this address then writes for free." />
        </div>
      </details>
      <Button type="submit" kind="primary" busy={busy} className="justify-self-start">Add to whitelist</Button>
    </form>
  );
}
export function WhitelistTable({ items, remove, scope }: { items: any[]; remove?: (id: string) => Promise<unknown>; scope?: (w: any) => ReactNode }) {
  const [busy, run] = useAction();
  return (
    <Table head={['Sender', ...(scope ? ['Applies to'] : []), 'Note', ...(remove ? [''] : [])]}>
      {items.map((w) => (
        <tr key={w.id}>
          <td className="font-medium break-all">{w.include_subdomains ? `*.${w.value} and ${w.value}` : w.kind === 'domain' ? `Everyone at ${w.value}` : w.value}{w.allow_unauthenticated && <> <Badge tone="warn">Unverified allowed</Badge></>}</td>
          {scope && <td>{scope(w)}</td>}
          <td className="text-soft">{w.note}</td>
          {remove && <td className="text-right"><Button small kind="danger" disabled={busy} onClick={() => void run(() => remove(w.id), `${w.value} was removed.`)}>Remove</Button></td>}
        </tr>
      ))}
    </Table>
  );
}

export function PaymentTable({ items, admin }: { items: any[]; admin?: boolean }) {
  const [open, setOpen] = useState<any>(null);
  return <>
    <Table head={['When', 'Amount', 'For', 'Through', 'Status', '']}>
      {items.map((p) => (
        <tr key={p.id}>
          <td className="whitespace-nowrap">{when(p.at)}</td>
          <td className="font-semibold whitespace-nowrap">{p.display}</td>
          <td className="max-w-72"><span className="block truncate">{p.subject ?? '(message deleted)'}</span><span className="block truncate text-soft">{p.fromAddr}{admin && ` to ${p.rcptAddr}`}</span></td>
          <td>{p.method === 'x402' ? 'x402' : 'On chain'}</td>
          <td><Badge tone={p.status === 'confirmed' ? 'ok' : p.status === 'failed' ? 'due' : 'warn'}>{p.status}</Badge></td>
          <td className="text-right"><Button small onClick={() => setOpen(p)}>Details</Button></td>
        </tr>
      ))}
    </Table>
    {open && <Dialog title="Payment" onClose={() => setOpen(null)}>
      <dl className="grid gap-3 text-sm">
        {([['Amount', open.display], ['Status', open.error ? `${open.status}: ${open.error}` : open.status], ['Paid by', open.payer], ['Paid to', open.payTo], ['Network', open.network],
          ['Transaction', open.url ? <a className="text-post underline" href={open.url} target="_blank" rel="noreferrer">{open.txid}</a> : open.txid],
          ['Seen on chain by this server', open.round ? `Round ${open.round}` : open.network.startsWith('algorand:') ? 'Not yet' : 'Not checked for this network'], ['Message id', open.messageId]] as [string, ReactNode][])
          .filter(([, v]) => v).map(([k, v]) => <div key={k}><dt className="text-soft">{k}</dt><dd className="font-medium break-all">{v}</dd></div>)}
        {open.receipt && <div><dt className="text-soft">Receipt</dt><dd><pre className="mt-1 overflow-x-auto rounded-lg bg-sunk p-3 text-xs">{JSON.stringify(open.receipt, null, 2)}</pre></dd></div>}
      </dl>
    </Dialog>}
  </>;
}
export const FilterBar = ({ status, setStatus, q, setQ, options }: { status: string; setStatus: (s: string) => void; q: string; setQ: (s: string) => void; options: [string, string][] }) => (
  <form className="flex flex-wrap items-end gap-3 p-4" onSubmit={(e) => { e.preventDefault(); setQ(String(new FormData(e.currentTarget).get('q') ?? '')); }}>
    <div className="w-44"><Select label="Show" value={status} onChange={(e) => setStatus(e.target.value)}>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></div>
    <div className="min-w-0 flex-1 basis-52"><Input label="Search" name="q" type="search" defaultValue={q} placeholder="Sender or subject" /></div>
    <Button type="submit">Search</Button>
  </form>
);
