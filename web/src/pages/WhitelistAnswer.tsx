// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState } from 'react';
import { useParams } from 'react-router';
import { api, useLoad } from '../lib/api';
import { Button, Card, ErrorText, Loading, Notice } from '../lib/ui';

export function WhitelistAnswer() {
  const { token } = useParams();
  const { data, error, reload } = useLoad(`/public/whitelist/${token}`);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  if (!data) return error ? <ErrorText error={error} /> : <Loading />;
  const answer = (value: 'yes' | 'no') => {
    setBusy(true);
    api(`/public/whitelist/${token}`, { answer: value }).then(reload, setFailed).finally(() => setBusy(false));
  };
  return (
    <Card className="mx-auto max-w-lg p-6">
      <h1 className="text-xl font-bold break-words">Whitelist {data.fromAddr}?</h1>
      <p className="mt-2 text-soft">They paid to email {data.mailbox}. On the whitelist, their email arrives without payment.</p>
      <div className="mt-5 grid gap-3">
        {data.answer === 'yes' && <Notice tone="ok">Done. {data.fromAddr} can now write for free.</Notice>}
        {data.answer === 'no' && <Notice>Fine. {data.fromAddr} keeps paying for each email.</Notice>}
        {!data.answer && <div className="flex gap-3"><Button kind="primary" busy={busy} onClick={() => answer('yes')}>Yes, whitelist</Button><Button busy={busy} onClick={() => answer('no')}>No, keep charging</Button></div>}
        <ErrorText error={failed} />
      </div>
    </Card>
  );
}
