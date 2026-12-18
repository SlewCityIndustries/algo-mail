// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { Link } from 'react-router';
import { useLoad, usd } from '../lib/api';

export function Landing() {
  const { data } = useLoad('/public/info');
  const domain = data?.domain ?? 'your domain';
  return (
    <div className="grid gap-16 py-6 md:py-14">
      <section className="grid items-center gap-10 md:grid-cols-[1.1fr_1fr]">
        <div>
          <h1 className="text-4xl leading-[1.05] font-extrabold tracking-tight md:text-6xl">An inbox with a price on cold email.</h1>
          <p className="mt-5 max-w-[46ch] text-lg text-soft">
            People we know write to {domain} for free. Everyone else pays postage, and the email goes straight through.
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link to="/send" className="rounded-lg bg-post px-5 py-3 font-semibold text-post-ink hover:opacity-90">Send a message</Link>
            <Link to="/agents" className="rounded-lg border border-line bg-card px-5 py-3 font-semibold hover:bg-sunk">Connect an agent</Link>
          </div>
        </div>
        <Envelope price={data ? usd(data.priceUsd) : ''} domain={domain} />
      </section>
      <section className="grid gap-8 border-t border-line pt-10 md:grid-cols-3">
        <Way title="Write from your own email">
          Send to anyone at {domain} as usual. If you are new, a reply brings you a payment link. Pay, and your original email is delivered. No need to send it again.
        </Way>
        <Way title="Use the web form">Write the message here and pay with Pera or any other Algorand wallet. You can watch it being delivered. Payments on Algorand add a {data?.serviceFee?.algo ?? '0.1'} ALGO service fee for the developer of AlgoMail.</Way>
        <Way title="Send from software">Agents call one HTTP endpoint, get a 402 with the price, pay with USDC on Algorand, and the email is accepted.</Way>
      </section>
    </div>
  );
}
const Way = ({ title, children }: { title: string; children: React.ReactNode }) =>
  <div><h2 className="text-lg font-bold">{title}</h2><p className="mt-2 text-soft">{children}</p></div>;

const Envelope = ({ price, domain }: { price: string; domain: string }) => (
  <div aria-hidden className="airmail rotate-1 rounded-2xl p-2.5 shadow-xl">
    <div className="relative flex aspect-[1.65] flex-col justify-between rounded-lg bg-card p-5 md:p-7">
      <div className="text-sm leading-relaxed text-soft">From<br /><span className="font-semibold text-ink">someone.new@example.com</span></div>
      <div className="stamp-in absolute top-5 right-5 grid size-24 rotate-3 place-content-center rounded border-2 border-dashed border-due text-center text-due md:size-28">
        <span className="text-2xl font-extrabold md:text-3xl">{price}</span><span className="text-xs font-semibold">postage due</span>
      </div>
      <div className="self-end text-right text-sm text-soft">To<br /><span className="text-xl font-bold text-ink md:text-2xl">you@{domain}</span></div>
    </div>
  </div>
);
