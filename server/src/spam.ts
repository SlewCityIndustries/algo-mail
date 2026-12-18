// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { AuthResult, ParsedMail } from './mime.js';
import { config } from './config.js';

export interface SpamResult { score: number; reasons: string[] }

const DANGEROUS = /\.(exe|scr|pif|com|bat|cmd|vbs?|jse?|wsf|hta|msi|jar|lnk|iso|img|ps1|chm|reg)$/i;
const PHRASES = /\b(viagra|cialis|casino bonus|lottery winner|you have won|wire transfer|claim your prize|act now|100% free|crypto giveaway|seed phrase|recovery phrase|verify your wallet|increase your (traffic|ranking))\b/gi;

/** Small, explainable rules. Each adds points; the reasons are shown to users and admins. */
export function scoreMail(
  m: Pick<ParsedMail, 'subject' | 'text' | 'html' | 'fromAddr' | 'fromName' | 'replyTo' | 'attachments'>,
  auth?: Pick<AuthResult, 'ok' | 'spf' | 'dmarc'>,
): SpamResult {
  const reasons: string[] = [];
  let score = 0;
  const add = (points: number, reason: string) => { score += points; reasons.push(`${reason} (+${points})`); };

  if (auth) {
    if (auth.dmarc === 'fail') add(4, 'Sender failed DMARC');
    else if (!auth.ok) add(1.5, 'Sender is not authenticated');
    if (auth.spf === 'fail') add(1.5, 'SPF fail');
    if (!auth.ok && m.fromAddr.endsWith(`@${config.domain}`)) add(6, 'Pretends to come from our own domain');
  }
  if (!m.fromAddr) add(2, 'No single valid From address');
  if (m.attachments.some((a) => DANGEROUS.test(a.name))) add(8, 'Executable attachment');
  if (m.subject && m.subject === m.subject.toUpperCase() && /[A-Z]{8,}/.test(m.subject.replace(/\s/g, ''))) add(1, 'Subject in capitals');
  if (!m.subject) add(0.5, 'No subject');
  if (/[\w.+-]+@[\w-]+\.\w+/.test(m.fromName) && !m.fromName.toLowerCase().includes(m.fromAddr)) add(2, 'Sender name shows another address');
  if (m.replyTo && m.fromAddr && m.replyTo.split('@')[1] !== m.fromAddr.split('@')[1]) add(1, 'Replies go to another domain');

  const body = `${m.subject}\n${m.text}\n${m.html}`.slice(0, 500_000);
  const phrases = new Set((body.match(PHRASES) ?? []).map((p) => p.toLowerCase()));
  if (phrases.size) add(Math.min(phrases.size * 1.5, 4.5), `Spam phrases: ${[...phrases].slice(0, 3).join(', ')}`);
  const links = body.match(/https?:\/\//gi)?.length ?? 0;
  if (links > 40) add(1.5, 'Very many links');
  if (/https?:\/\/\d{1,3}(\.\d{1,3}){3}/.test(body)) add(2, 'Link to a bare IP address');
  if (m.html && !m.text.trim()) add(0.5, 'HTML without text');
  return { score: Math.round(score * 10) / 10, reasons };
}
