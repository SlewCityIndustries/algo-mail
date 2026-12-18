// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router';
import QRCode from 'qrcode';
import { api, useLoad, when } from '../lib/api';
import { Badge, Button, Card, Copy, cx, ErrorText, Input, Loading, Notice } from '../lib/ui';
import { forgetPera, isCancel, signWithPera } from '../lib/pera';

interface Option { id: string; symbol: string; assetId: string; amount: string; display: string; payTo: string }
interface PayInfo {
  status: 'held' | 'settling' | 'released' | 'expired' | 'unavailable'; delivery: string | null; to: string; from: string; subject: string;
  receivedAt: string; expiresAt: string | null; network: string; note: string; options: Option[]; postagePaid: boolean;
  serviceFee: { address: string; algo: string; networkFeeAlgo: string; totalAlgo: string; note: string; paid: boolean };
  payments: { txid: string | null; status: string; display: string; at: string; url: string | null }[];
}

export default function Pay() {
  const { token } = useParams();
  const [done, setDone] = useState(false);
  const { data, error, reload } = useLoad<PayInfo>(`/public/pay/${token}`, done ? undefined : 4000);
  const released = data?.status === 'released';
  useEffect(() => { setDone(released && data?.delivery !== 'queued'); }, [released, data?.delivery]);
  if (!data) return error ? <div className="mx-auto max-w-xl"><ErrorText error={error} /></div> : <Loading />;
  return (
    <div className="mx-auto max-w-3xl">
      <div className={cx('rounded-2xl p-2', released ? 'bg-ok/25' : 'airmail')}>
        <Card className="rounded-xl border-0 p-5 md:p-7">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <h1 className="text-2xl font-bold tracking-tight">{HEADLINE[data.status]}</h1>
              <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
                <dt className="text-soft">To</dt><dd className="font-medium break-words">{data.to}</dd>
                <dt className="text-soft">From</dt><dd className="break-words">{data.from}</dd>
                <dt className="text-soft">Subject</dt><dd className="break-words">{data.subject || '(no subject)'}</dd>
                <dt className="text-soft">Received</dt><dd>{when(data.receivedAt)}</dd>
              </dl>
            </div>
            {released && <div className="stamp-in -rotate-6 rounded border-2 border-ok px-4 py-2 font-bold text-ok">Delivered</div>}
          </div>
          <div className="mt-5">
            {released && <p>{data.delivery === 'queued' ? 'Your payment arrived and the email is being handed over.' : data.delivery === 'bounced' || data.delivery === 'failed'
              ? 'Your payment arrived, but the recipient’s mail server refused the email. They can still read it in their mailbox.' : 'Your email has been delivered. You can close this page.'}</p>}
            {data.status === 'settling' && <Notice tone="warn">The payment is being confirmed. Please do not pay again.</Notice>}
            {data.status === 'expired' && <Notice tone="due">Nobody paid in time, so this email was not delivered. Please send it again.</Notice>}
            {data.status === 'unavailable' && <Notice tone="due">This email can no longer be delivered. Please do not pay for it.</Notice>}
            {data.status === 'held' && (data.options.length
              ? <PayForm token={token!} info={data} reload={reload} />
              : <Notice tone="warn">No payment option is available right now. Your email is kept until {when(data.expiresAt)}, so please try again later.</Notice>)}
          </div>
        </Card>
      </div>
      {data.payments.length > 0 && (
        <Card className="mt-5 p-5">
          <h2 className="font-bold">Payments received</h2>
          <ul className="mt-2 grid gap-2 text-sm">
            {data.payments.map((p, i) => (
              <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-semibold">{p.display}</span><Badge tone={p.status === 'confirmed' ? 'ok' : p.status === 'failed' ? 'due' : 'warn'}>{p.status}</Badge>
                <span className="text-soft">{when(p.at)}</span>
                {p.url && <a href={p.url} target="_blank" rel="noreferrer" className="text-post underline">View the receipt on chain</a>}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
const HEADLINE = {
  held: 'Postage due', settling: 'Confirming your payment', released: 'Your email is through', expired: 'This email expired', unavailable: 'Not payable',
};

function PayForm({ token, info, reload }: { token: string; info: PayInfo; reload: () => void }) {
  const [symbol, setSymbol] = useState(info.options[0]!.symbol);
  const option = info.options.find((o) => o.symbol === symbol) ?? info.options[0]!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const fee = info.serviceFee;
  // ARC-26. "xnote" is a note that the wallet must not let the payer change: it ties the payment to this email.
  const uri = `algorand://${option.payTo}?amount=${option.amount}${option.assetId === '0' ? '' : `&asset=${option.assetId}`}&xnote=${encodeURIComponent(info.note)}`;
  const feeUri = `algorand://${fee.address}?amount=100000&xnote=${encodeURIComponent(fee.note)}`;
  const peraLabel = info.postagePaid ? `Pay the ${fee.algo} ALGO service fee with Pera`
    : fee.paid ? `Pay ${option.display} ${option.symbol} with Pera` : `Pay ${option.display} ${option.symbol} + ${fee.algo} ALGO with Pera`;

  const attempt = async (job: () => Promise<{ outcome: string }>) => {
    setBusy(true); setError(null); setNote(null);
    try {
      const { outcome } = await job();
      if (outcome === 'pending') setNote('The payment was sent and is not confirmed yet. This page updates by itself. Please do not pay again.');
      if (outcome === 'partial') setNote('That payment arrived, but it does not cover the full price yet.');
      if (outcome === 'fee-due') setNote(`Your postage arrived. The ${fee.algo} ALGO service fee is still missing: pay it below and the email is released.`);
      if (outcome === 'postage-due') setNote('The service fee arrived. The postage is still due.');
      if (outcome === 'not-found') setError('That transaction is not visible yet. Check the id, or wait a moment and try again.');
      if (outcome === 'unmatched') setError('That transaction is not a payment for this email. The receiver, the asset and the note must all match.');
      reload();
    } catch (e) { if (!isCancel(e)) setError((e as Error).message); } finally { setBusy(false); }
  };
  const payWithPera = () => attempt(async () => {
    const signed = await signWithPera((sender) => api(`/public/pay/${token}/build`, { optionId: option.id, sender }));
    return api(`/public/pay/${token}/submit`, { optionId: option.id, signed });
  });

  return (
    <div className="grid gap-6">
      {info.network === 'testnet' && <Notice tone="warn">This server uses the Algorand TestNet. Pay with test tokens only.</Notice>}
      {(info.postagePaid || fee.paid) && <Notice tone="warn">{info.postagePaid
        ? `The postage is paid. The ${fee.algo} ALGO service fee is still missing; the email is released as soon as it arrives.`
        : 'The service fee is paid. The postage is still due.'}</Notice>}
      {!info.postagePaid && <fieldset>
        <legend className="mb-2 text-sm font-semibold">Pay with</legend>
        <div className="flex flex-wrap gap-2">
          {info.options.map((o) => (
            <label key={o.id} className={cx('cursor-pointer rounded-lg border px-4 py-2.5 has-focus-visible:outline-2 has-focus-visible:outline-post', o.symbol === option.symbol ? 'border-post bg-post/10' : 'border-line hover:bg-sunk')}>
              <input type="radio" name="asset" className="sr-only" checked={o.symbol === option.symbol} onChange={() => setSymbol(o.symbol)} />
              <span className="text-lg font-bold">{o.display}</span> <span className="text-soft">{o.symbol}</span>
            </label>
          ))}
        </div>
      </fieldset>}
      <FeeSummary fee={fee} option={info.postagePaid ? null : option} />
      <div>
        <Button kind="primary" busy={busy} onClick={() => void payWithPera()}>{peraLabel}</Button>
        <Button kind="quiet" small className="ml-2" onClick={() => void forgetPera().then(() => setNote('Pera is disconnected. The next payment asks which account to use.'))}>Use another account</Button>
      </div>
      {note && <Notice tone="warn">{note}</Notice>}
      <ErrorText error={error} />
      <details className="rounded-lg border border-line">
        <summary className="cursor-pointer px-4 py-3 font-semibold">Pay from another wallet</summary>
        <p className="border-t border-line px-4 pt-4 text-sm">From another wallet these are two separate transfers{info.postagePaid || fee.paid ? ', and one of them is already done' : ''}. Scan each code, or copy the details exactly. Without the note a payment cannot be matched to your email. The email is released by itself about 20 seconds after both have confirmed.</p>
        {!info.postagePaid && <div className="grid gap-5 p-4 sm:grid-cols-[auto_minmax(0,1fr)]">
          <Qr value={uri} />
          <div className="grid content-start gap-3 text-sm">
            <p className="font-semibold">1. Postage, to the owner of this server</p>
            <Detail label="Amount" value={option.display} shown={`${option.display} ${option.symbol}${option.assetId === '0' ? '' : ` (asset ${option.assetId})`}`} />
            <Detail label="Receiver" value={option.payTo} />
            <Detail label="Note" value={info.note} />
          </div>
        </div>}
        {!fee.paid && <div className="grid gap-5 border-t border-line p-4 sm:grid-cols-[auto_minmax(0,1fr)]">
          <Qr value={feeUri} />
          <div className="grid content-start gap-3 text-sm">
            <p className="font-semibold">{info.postagePaid ? '' : '2. '}Service fee, to the developer of AlgoMail</p>
            <Detail label="Amount" value={fee.algo} shown={`${fee.algo} ALGO`} />
            <Detail label="Receiver" value={fee.address} />
            <Detail label="Note" value={fee.note} />
          </div>
        </div>}
        <form className="flex flex-wrap items-end gap-2 border-t border-line p-4" onSubmit={(e) => {
          e.preventDefault();
          const txid = String(new FormData(e.currentTarget).get('txid')).trim();
          void attempt(() => api(`/public/pay/${token}/check`, { txid }));
        }}>
          <div className="min-w-0 flex-1 basis-64"><Input label="Already paid? Transaction id" name="txid" required autoComplete="off" spellCheck={false} /></div>
          <Button type="submit" busy={busy}>Check payment</Button>
        </form>
      </details>
      <p className="text-sm text-soft">Unpaid email is deleted on {when(info.expiresAt)}. The postage goes directly to the owner of this server. The {fee.algo} ALGO service fee goes to the developer of the AlgoMail software ({fee.address.slice(0, 6)}…{fee.address.slice(-4)}), not to the owner of this server. Payments on Algorand are final and cannot be reversed.</p>
    </div>
  );
}
/** What the payer is charged, in full, before they sign. */
function FeeSummary({ fee, option }: { fee: PayInfo['serviceFee']; option: Option | null }) {
  const rows: [string, string][] = [
    ...(option ? [['Postage, to the owner of this server', `${option.display} ${option.symbol}`] as [string, string]] : []),
    ...(fee.paid ? [] : [[`Service fee, to the developer of AlgoMail`, `${fee.algo} ALGO`] as [string, string]]),
    ['Algorand network fee (with Pera)', `${option && !fee.paid ? fee.networkFeeAlgo : '0.001'} ALGO`],
  ];
  return (
    <dl className="grid max-w-md grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 rounded-lg bg-sunk p-3 text-sm">
      {rows.map(([k, v]) => <div key={k} className="contents"><dt className="text-soft">{k}</dt><dd className="text-right font-medium">{v}</dd></div>)}
      <dd className="col-span-2 mt-1 text-xs text-soft">Rekeyed accounts pay 3× the network fee per transfer.</dd>
    </dl>
  );
}
const Detail = ({ label, value, shown }: { label: string; value: string; shown?: string }) => (
  <div className="flex items-start justify-between gap-3"><div className="min-w-0"><p className="text-soft">{label}</p><p className="font-medium break-all">{shown ?? value}</p></div><Copy value={value} /></div>
);
function Qr({ value }: { value: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => { if (ref.current) void QRCode.toCanvas(ref.current, value, { width: 200, margin: 2, errorCorrectionLevel: 'M' }); }, [value]);
  return <canvas ref={ref} role="img" aria-label="Payment QR code" className="size-[200px]! rounded-lg" />;
}
