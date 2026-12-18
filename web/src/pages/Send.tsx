// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api, useLoad, usd } from '../lib/api';
import { Button, Card, ErrorText, Input, PageTitle, TextArea } from '../lib/ui';

export function Send() {
  const { data } = useLoad('/public/info');
  const [params] = useSearchParams();
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const { token } = await api('/public/send', Object.fromEntries(new FormData(e.currentTarget)));
      await navigate(`/pay/${token}`);
    } catch (err) { setError(err as Error); setBusy(false); }
  }
  return (
    <div className="mx-auto max-w-2xl">
      <PageTitle lead={`Delivery costs ${data ? usd(data.priceUsd) : 'a small fee'}, paid on the next page with an Algorand wallet.`}>Send a message</PageTitle>
      <Card className="p-5 md:p-7">
        <form onSubmit={submit} className="grid gap-5">
          <Input label="To" name="to" type="email" required defaultValue={params.get('to') ?? ''} placeholder={`name@${data?.domain ?? 'your domain'}`} autoComplete="off" />
          <div className="grid gap-5 sm:grid-cols-2">
            <Input label="Your name" name="from_name" maxLength={100} autoComplete="name" />
            <Input label="Your email" name="reply_to" type="email" required autoComplete="email" hint="Replies go to this address." />
          </div>
          <Input label="Subject" name="subject" required maxLength={300} />
          <TextArea label="Message" name="text" required rows={10} maxLength={100000} />
          <div className="absolute -left-[9999px]" aria-hidden="true"><label>Website <input name="website" tabIndex={-1} autoComplete="off" /></label></div>
          <ErrorText error={error} />
          <Button type="submit" kind="primary" busy={busy} className="justify-self-start">Continue to payment</Button>
        </form>
      </Card>
    </div>
  );
}
