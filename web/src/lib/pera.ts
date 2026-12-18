// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { PeraWalletConnect } from '@perawallet/connect';
import algosdk from 'algosdk';

const pera = new PeraWalletConnect();
export type Build = (sender: string) => Promise<{ txns: string[]; authAddr: string | null }>;

/**
 * Connects Pera if needed, lets it sign the transactions built by the server (the postage and the service fee, as
 * one atomic group), and returns the signed bytes, in the same order.
 */
export async function signWithPera(build: Build): Promise<string[]> {
  let accounts = await pera.reconnectSession().catch(() => [] as string[]);
  if (!accounts.length) accounts = await pera.connect();
  const sender = accounts[0]!;
  const { txns: encoded, authAddr } = await build(sender);
  const txns = encoded.map((e) => algosdk.decodeUnsignedTransaction(Uint8Array.from(atob(e), (c) => c.charCodeAt(0))));
  if (authAddr && !accounts.includes(authAddr)) {
    throw new Error(`This account is rekeyed. Connect ${authAddr.slice(0, 8)}… in Pera as well, then try again.`);
  }
  // For a rekeyed account Pera 8 needs the signing key's address in both fields; any other form is refused.
  const requests = txns.map((txn) => (authAddr ? { txn, signers: [authAddr], authAddr } : { txn, signers: [sender] }));
  const signed = await pera.signTransaction([requests]);
  if (signed.length !== txns.length) throw new Error('Pera did not sign every transaction.');
  return signed.map((b) => btoa(String.fromCharCode(...b)));
}
export const forgetPera = (): Promise<unknown> => pera.disconnect().catch(() => {});

/** People closing the wallet dialog is not an error worth showing. */
export const isCancel = (e: unknown): boolean =>
  /closed by user|cancel|rejected/i.test(String((e as Error)?.message ?? e)) || /MODAL_CLOSED|CANCELLED/.test(String((e as any)?.data?.type ?? ''));
