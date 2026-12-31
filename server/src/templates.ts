// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { config } from './config.js';
import { formatAtomic } from './pricing.js';
import type { Quote } from './payments.js';

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

interface Mail { subject: string; text: string; html: string }

function page(heading: string, paragraphs: string[], button: { label: string; url: string }, footer: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;padding:24px 12px;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1c2230">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
<table role="presentation" width="100%" style="max-width:520px;background:#fff;border:1px solid #dfe2e8;border-radius:10px" cellspacing="0" cellpadding="0"><tr><td style="padding:28px">
<h1 style="font-size:20px;line-height:1.3;margin:0 0 16px">${esc(heading)}</h1>
${paragraphs.map((p) => `<p style="margin:0 0 16px">${p}</p>`).join('\n')}
<p style="margin:24px 0"><a href="${esc(button.url)}" style="display:inline-block;background:#1d3fbb;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px">${esc(button.label)}</a></p>
<p style="margin:0;font-size:13px;color:#5b6475">${footer}</p>
</td></tr></table></td></tr></table></body></html>`;
}

export function autoreplyMail(m: { rcptAddr: string; subject: string; quotes: Quote[]; holdDays: number; link: string }): Mail {
  const prices = m.quotes.map((q) => `${formatAtomic(q.amount, q.decimals)} ${q.symbol}`).join(' or ');
  const about = m.subject ? `"${m.subject}"` : 'without a subject';
  return {
    subject: `Your email to ${m.rcptAddr} is waiting`,
    text: `Your email ${about} to ${m.rcptAddr} has arrived, but it has not been delivered yet.

${m.rcptAddr} asks new senders for a small payment to keep spam out: ${prices}, paid on Algorand.

Pay and deliver your email:
${m.link}

Delivery is automatic once the payment confirms, usually within seconds. You do not need to send the email again. Unpaid mail is deleted after ${m.holdDays} days.

If you did not write to ${m.rcptAddr}, ignore this message.
`,
    html: page('Your email is waiting', [
      `Your email ${esc(about)} to <strong>${esc(m.rcptAddr)}</strong> has arrived, but it has not been delivered yet.`,
      `${esc(m.rcptAddr)} asks new senders for a small payment to keep spam out: <strong>${esc(prices)}</strong>, paid on Algorand.`,
      'Delivery is automatic once the payment confirms, usually within seconds. You do not need to send the email again.',
    ], { label: 'Pay and deliver my email', url: m.link },
    `Unpaid mail is deleted after ${m.holdDays} days. If you did not write to ${esc(m.rcptAddr)}, ignore this message.`),
  };
}

export function whitelistPromptMail(m: { fromAddr: string; rcptAddr: string; link: string }): Mail {
  return {
    subject: `Whitelist ${m.fromAddr}?`,
    text: `${m.fromAddr} paid to send an email to ${m.rcptAddr}.

Should their future email arrive without payment? Answer yes or no here:
${m.link}
`,
    html: page(`Whitelist ${m.fromAddr}?`, [
      `<strong>${esc(m.fromAddr)}</strong> paid to send an email to ${esc(m.rcptAddr)}.`,
      'Should their future email arrive without payment?',
    ], { label: 'Answer yes or no', url: m.link }, 'If you do nothing, this sender keeps paying for each email.'),
  };
}

export function heldReminderMail(m: {
  address: string; total: number; items: { subject: string; fromAddr: string }[]; holdDays: number; link: string; settingsLink: string;
}): Mail {
  const count = m.total === 1 ? '1 email' : `${m.total} emails`;
  // Strangers write these subjects, so they stay short and on one line.
  const line = (i: { subject: string; fromAddr: string }) => {
    const subject = i.subject.replace(/\s+/g, ' ').trim();
    return { subject: subject.length > 100 ? `${subject.slice(0, 99)}…` : subject || '(no subject)', from: i.fromAddr || 'unknown sender' };
  };
  const items = m.items.map(line);
  const more = m.total - items.length;
  const heading = `You have ${count} held waiting for payment`;
  return {
    subject: heading,
    text: `You have ${count} to ${m.address} held waiting for payment:

${items.map((i) => `- ${i.subject} (from ${i.from})`).join('\n')}${more > 0 ? `\n- and ${more} more` : ''}

Each one is delivered once its sender pays. You can also deliver it without payment, whitelist the sender, or delete it:
${m.link}

Held mail expires ${m.holdDays} days after it arrives. To change how often you get this reminder, or to turn it off, open ${m.settingsLink}
`,
    html: page(heading, [
      `Waiting for <strong>${esc(m.address)}</strong>:`,
      [...items.map((i) => `<strong>${esc(i.subject)}</strong><br><span style="font-size:13px;color:#5b6475">from ${esc(i.from)}</span>`),
        ...(more > 0 ? [`and ${more} more`] : [])].join('<br>'),
      'Each one is delivered once its sender pays. You can also deliver it without payment, whitelist the sender, or delete it.',
    ], { label: 'See held email', url: m.link },
    `Held mail expires ${m.holdDays} days after it arrives. <a href="${esc(m.settingsLink)}" style="color:#5b6475">Change how often you get this reminder, or turn it off</a>.`),
  };
}

export function invitationMail(d: Record<string, any>): Mail {
  const who = d.inviterName ? `${d.inviterName} (${d.inviterAddress})` : d.inviterAddress;
  const address = d.localPart ? `${d.localPart}@${config.domain}` : null;
  const offer = address ? `Your new address will be ${address}.` : `You choose your own address, such as yourname@${config.domain}.`;
  const what = `${config.siteName} is an email service with webmail and support for phone and computer mail apps. Strangers pay a small fee before their email reaches you, so spam stays out.`;
  const note = d.message ? `\n${who} wrote:\n${String(d.message).split('\n').map((l) => `> ${l}`).join('\n')}\n` : '';
  return {
    subject: `${d.inviterName || d.inviterAddress} invited you to ${config.siteName}`,
    text: `${who} invited you to open an email account at ${config.domain}.
${note}
${what}

${offer} Open your account here:
${d.link}

The link works once and expires in ${d.days} days. If you did not expect this, ignore it.
`,
    html: page(`You're invited to ${config.siteName}`, [
      `<strong>${esc(who)}</strong> invited you to open an email account at ${esc(config.domain)}.`,
      ...(d.message ? [`<span style="display:block;border-left:3px solid #dfe2e8;padding-left:12px;color:#3b4252">${esc(String(d.message)).replace(/\n/g, '<br>')}</span>`] : []),
      esc(what), esc(offer),
    ], { label: 'Open my account', url: d.link }, `The link works once and expires in ${d.days} days. If you did not expect this, ignore it.`),
  };
}

export function invitePage(data: Record<string, any>): Mail {
  const address = `${data.localPart}@${config.domain}`;
  return {
    subject: `Set your password for ${address}`,
    text: `Set the password for your ${config.siteName} account ${address}:
${data.link}

The link works once and expires in 3 days.
`,
    html: page(`Set your password for ${address}`, [`Choose a password to open your ${config.siteName} account.`],
      { label: 'Set password', url: data.link }, 'The link works once and expires in 3 days.'),
  };
}
