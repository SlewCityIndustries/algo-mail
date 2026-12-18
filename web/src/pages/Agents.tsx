// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { ReactNode } from 'react';
import { useLoad } from '../lib/api';
import { Card, Copy, PageTitle, Table } from '../lib/ui';

const Code = ({ children }: { children: string }) => (
  <div className="relative rounded-lg bg-sunk"><pre className="overflow-x-auto p-4 pr-20 text-sm leading-relaxed"><code>{children}</code></pre><div className="absolute top-2 right-2"><Copy value={children} /></div></div>
);
const Section = ({ title, children }: { title: string; children: ReactNode }) => <section className="grid gap-3"><h2 className="text-lg font-bold">{title}</h2>{children}</section>;

export function Agents() {
  const { data } = useLoad('/public/info');
  const origin = location.origin;
  const domain = data?.domain ?? 'your domain';
  return (
    <div className="mx-auto grid max-w-3xl gap-9">
      <PageTitle lead="One endpoint that speaks x402 version 2. No account and no API key: the payment is the credential.">Email for agents</PageTitle>
      <Section title="Ask for the price">
        <p className="text-soft">Post the email without a payment. The answer is HTTP 402, with the accepted payments in the PAYMENT-REQUIRED header and in the body.</p>
        <Code>{`curl -i ${origin}/api/x402/send \\
  -H 'Content-Type: application/json' \\
  -d '{"to":"name@${domain}","reply_to":"agent@example.com",
       "subject":"Hello","text":"Plain text body"}'`}</Code>
      </Section>
      <Section title="Pay and send">
        <p className="text-soft">An x402 client does both steps. The facilitator covers the Algorand network fee, so the paying account needs the asset but no extra ALGO for fees.</p>
        <Code>{`import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { toClientAvmSigner } from '@x402/avm';
import { ExactAvmScheme } from '@x402/avm/exact/client';

const client = new x402Client().register(
  'algorand:*', new ExactAvmScheme(toClientAvmSigner(process.env.AVM_PRIVATE_KEY)));
const pay = wrapFetchWithPayment(fetch, client);

const res = await pay('${origin}/api/x402/send', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    to: 'name@${domain}', reply_to: 'agent@example.com', from_name: 'My agent',
    subject: 'Hello', text: 'Plain text body', html: '<p>Optional HTML body</p>',
  }),
});
console.log(res.status, await res.json()); // 200 { status: 'accepted', id, status_url, transaction }`}</Code>
      </Section>
      <Section title="Answers">
        <Card><Table head={['Status', 'Meaning']}>
          {[['200', 'Paid and accepted. status_url shows the delivery.'], ['202', 'The payment outcome is not known yet. Do not pay again; check status_url.'],
            ['402', 'Payment needed, or the payment was refused. The reason is in "error".'], ['404', `No such mailbox. Only ${domain} addresses are served.`],
            ['409', 'This payment was already used for another email.'], ['422', 'Refused as spam before any payment.'], ['503', 'Payments are unavailable. Nothing was charged.']].map(([c, t]) =>
            <tr key={c}><td className="font-semibold">{c}</td><td>{t}</td></tr>)}
        </Table></Card>
        <p className="text-soft">Sending the same request with the same payment again is safe. It returns the first result and never charges twice.</p>
      </Section>
      {data?.options?.length > 0 && <Section title="Current prices">
        <Card><Table head={['Amount', 'Network', 'Asset', 'Through x402']}>
          {data.options.map((o: any) => <tr key={o.network + o.assetId}><td className="font-semibold">{o.amount} {o.symbol}</td><td className="break-all">{o.network}</td><td className="break-all">{o.assetId === '0' ? 'native' : o.assetId}</td><td>{o.x402 ? 'Yes' : 'Web form only'}</td></tr>)}
        </Table></Card>
        <p className="text-soft">Large or suspicious messages can cost more. The 402 answer always has the exact price.</p>
      </Section>}
    </div>
  );
}
