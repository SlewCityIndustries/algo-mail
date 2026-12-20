// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { authenticate, dkimSign } from 'mailauth';
import { simpleParser } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer';
import { config } from './config.js';
import { parseAddress } from './address.js';

export const LOOP_HEADER = 'X-AlgoMail-Loop';

export interface Attachment { name: string; type: string; size: number }
export interface ParsedMail {
  fromAddr: string; fromName: string; replyTo: string; subject: string; messageId: string | null;
  text: string; html: string; attachments: Attachment[];
  header: (name: string) => string;
}

export async function parseMail(raw: Buffer): Promise<ParsedMail> {
  const m = await simpleParser(raw, { skipTextToHtml: true, skipImageLinks: true, maxHtmlLengthToParse: 2_000_000 });
  const from = m.from?.value ?? [];
  // Several From addresses cannot be tied to one sender, so such mail counts as having none.
  const only = from.length === 1 ? parseAddress(from[0]?.address ?? '') : null;
  return {
    fromAddr: only?.address ?? '',
    fromName: clean(from[0]?.name ?? '', 200),
    replyTo: parseAddress(m.replyTo?.value[0]?.address ?? '')?.address ?? '',
    subject: clean(m.subject ?? '', 500),
    messageId: m.messageId ? clean(m.messageId, 500) : null,
    text: m.text ?? '',
    html: m.html || '',
    attachments: m.attachments.map((a) => ({ name: clean(a.filename ?? '', 200), type: a.contentType, size: a.size })),
    header: (name) => {
      const line = m.headerLines.find((h) => h.key === name.toLowerCase())?.line ?? '';
      return line.slice(line.indexOf(':') + 1).trim();
    },
  };
}

/** One line of printable text: no control characters, no bidi overrides, and no NUL (PostgreSQL rejects it). */
export const clean = (s: string, max: number): string =>
  s.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim().slice(0, max);

export interface AuthResult {
  ok: boolean;           // the From domain is proven by DMARC, aligned DKIM or aligned SPF
  dkimAligned: boolean;  // proven by a signature, which survives forwarding; SPF does not
  policy: string;        // DMARC policy of the From domain, or 'none'
  spf: string; dkim: string; dmarc: string;
  tempError: boolean;
  headers: string;
}
export interface Dkim { key: string }

export async function checkAuth(
  raw: Buffer, env: { ip: string; helo: string; sender: string }, fromAddr: string, dkim: Dkim | null,
  resolver?: (name: string, rr: string) => Promise<any>,
): Promise<AuthResult> {
  const r = await authenticate(raw, {
    ip: env.ip, helo: env.helo, sender: env.sender, mta: config.mxHost,
    rejectRsaSha1: true, disableBimi: true,
    // The ARC seal tells the next server (Gmail) what we verified before we forwarded.
    ...(dkim ? { seal: { signingDomain: config.domain, selector: config.dkimSelector, privateKey: dkim.key } } : {}),
    ...(resolver ? { resolver } : {}),
  } as Parameters<typeof authenticate>[1]);
  const fromDomain = parseAddress(fromAddr)?.domain ?? '';
  const spf = (r.spf && r.spf.status.result) || 'none';
  const dmarc = (r.dmarc && r.dmarc.status.result) || 'none';
  const signatures = r.dkim?.results ?? [];
  // underSized: the l= tag leaves part of the body unsigned, so anyone could have appended text.
  const dkimAligned = !!fromDomain && signatures.some((d) => d.status.result === 'pass' && d.status.aligned && !d.status.underSized);
  const envDomain = parseAddress(env.sender)?.domain ?? '';
  const spfAligned = spf === 'pass' && !!fromDomain && !!envDomain &&
    (envDomain === fromDomain || envDomain.endsWith(`.${fromDomain}`) || fromDomain.endsWith(`.${envDomain}`));
  return {
    ok: !!fromDomain && (dmarc === 'pass' || dkimAligned || (dmarc === 'none' && spfAligned)),
    dkimAligned,
    policy: (r.dmarc && r.dmarc.policy) || 'none',
    spf, dmarc, dkim: signatures.map((d) => d.status.result).join(',') || 'none',
    tempError: [spf, dmarc, ...signatures.map((d) => d.status.result)].includes('temperror'),
    headers: r.headers ?? '',
  };
}

export async function signDkim(raw: Buffer, dkim: Dkim): Promise<Buffer> {
  const { signatures, errors } = await dkimSign(raw, {
    signatureData: [{ signingDomain: config.domain, selector: config.dkimSelector, privateKey: dkim.key }],
  });
  if (!signatures) throw new Error(`DKIM signing failed: ${errors.map((e) => e.err?.message).join('; ')}`);
  return Buffer.concat([Buffer.from(signatures), raw]);
}

export interface Compose {
  from: { name: string; address: string }; to: string; subject: string; text: string; html?: string | undefined;
  replyTo?: string | undefined; inReplyTo?: string | undefined; headers?: Record<string, string>;
}
export async function compose(m: Compose): Promise<Buffer> {
  return new Promise((ok, fail) => new MailComposer({
    from: m.from, to: m.to, subject: m.subject, text: m.text,
    ...(m.html ? { html: m.html } : {}),
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.inReplyTo ? { inReplyTo: m.inReplyTo, references: m.inReplyTo } : {}),
    headers: m.headers ?? {},
    messageId: `<${crypto.randomUUID()}@${config.domain}>`,
    newline: '\r\n',
    // Never let message content make the composer read local files or fetch URLs.
    disableFileAccess: true, disableUrlAccess: true,
  } as ConstructorParameters<typeof MailComposer>[0]).compile().build((err: Error | null, buf: Buffer) => (err ? fail(err) : ok(buf))));
}

/** RFC 2047 encoding of a display name. */
function encodeName(name: string): string {
  if (/^[\x20-\x7e]*$/.test(name)) return `"${name.replace(/[\\"]/g, '\\$&')}"`;
  const words: string[] = [];
  let chunk = '';
  for (const ch of name) {
    if (Buffer.byteLength(chunk + ch) > 45) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n ');
}

/**
 * Prepares a received message for its external address.
 *
 * Forwarding breaks SPF for the original domain. If the sender's own DKIM signature is intact, DMARC still
 * passes and the message goes out untouched. If the sender relies on SPF alone and publishes an enforcing
 * DMARC policy, Gmail would reject it, so From is rewritten to our domain with the sender in Reply-To.
 */
export async function buildForward(
  raw: Buffer,
  m: { source: string; status: string; rcptAddr: string; fromAddr: string; fromName: string; authHeaders: string;
       dkimAligned: boolean; policy: string },
  dkim: Dkim,
): Promise<Buffer> {
  const trace = `${LOOP_HEADER}: ${m.rcptAddr}\r\nX-AlgoMail-Status: ${m.status}\r\n`;
  if (m.source !== 'smtp') return Buffer.concat([Buffer.from(trace), await signDkim(raw, dkim)]);
  if (m.dkimAligned || m.policy === 'none') return Buffer.concat([Buffer.from(trace + m.authHeaders), raw]);

  const { fields, body } = splitMessage(raw);
  const has = (name: string) => fields.some((f) => fieldName(f) === name);
  const oldFrom = fields.find((f) => fieldName(f) === 'from');
  const kept = fields.filter((f) => !['from', 'dkim-signature'].includes(fieldName(f)));
  const label = clean(m.fromName ? `${m.fromName} (${m.fromAddr})` : m.fromAddr, 200);
  const head = [`From: ${encodeName(`${label} via ${config.siteName}`)} <relay@${config.domain}>`];
  if (oldFrom && !has('reply-to')) head.push(`Reply-To:${oldFrom.slice(oldFrom.indexOf(':') + 1)}`);
  const rewritten = Buffer.concat([
    Buffer.from([...head, ...kept].join('\r\n') + '\r\n\r\n', 'latin1'), body,
  ]);
  return Buffer.concat([Buffer.from(trace), await signDkim(rewritten, dkim)]);
}

/**
 * Cleans a user's own message before it is signed. Bcc would reveal hidden recipients, Received the user's home
 * address, and Sender another identity. Returns null unless there is exactly one From field.
 */
export function prepareOutgoing(raw: Buffer): Buffer | null {
  const { fields, body } = splitMessage(raw);
  const has = (name: string) => fields.some((f) => fieldName(f) === name);
  if (fields.filter((f) => fieldName(f) === 'from').length !== 1) return null;
  const kept = fields.filter((f) => !['bcc', 'received', 'sender', 'return-path', 'x-originating-ip'].includes(fieldName(f)));
  if (!has('message-id')) kept.push(`Message-ID: <${crypto.randomUUID()}@${config.domain}>`);
  if (!has('date')) kept.push(`Date: ${new Date().toUTCString().replace('GMT', '+0000')}`);
  return Buffer.concat([Buffer.from(kept.join('\r\n') + '\r\n\r\n', 'latin1'), body]);
}

/** The first field of that name in the header, unfolded. Fields added on the way are on top, so ours come first. */
export function firstHeader(raw: Buffer, name: string): string {
  const field = splitMessage(raw).fields.find((f) => fieldName(f) === name.toLowerCase());
  return field ? field.slice(field.indexOf(':') + 1).replace(/\r\n[ \t]+/g, ' ').trim() : '';
}

const fieldName = (f: string): string => f.slice(0, f.indexOf(':')).trim().toLowerCase();
/** latin1 keeps every byte as it was, whatever the charset. */
function splitMessage(raw: Buffer): { fields: string[]; body: Buffer } {
  const end = raw.indexOf('\r\n\r\n');
  const head = raw.subarray(0, end < 0 ? raw.length : end).toString('latin1');
  return { fields: head.split(/\r\n(?![ \t])/).filter((f) => f.includes(':')), body: end < 0 ? Buffer.alloc(0) : raw.subarray(end + 4) };
}
