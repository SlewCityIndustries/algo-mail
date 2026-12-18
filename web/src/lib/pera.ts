// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { PeraWalletConnect } from '@perawallet/connect';
import algosdk from 'algosdk';

const pera = new PeraWalletConnect();
export type Build = (sender: string) => Promise<{ txn: string; authAddr: string | null }>;

/** Connects Pera if needed, lets it sign the payment built by the server, and returns the signed bytes. */
export async function signWithPera(build: Build): Promise<string> {
  let accounts = await pera.reconnectSession().catch(() => [] as string[]);
  if (!accounts.length) accounts = await pera.connect();
  const sender = accounts[0]!;
  const { txn: encoded, authAddr } = await build(sender);
  const txn = algosdk.decodeUnsignedTransaction(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  if (authAddr && !accounts.includes(authAddr)) {
    throw new Error(`This account is rekeyed. Connect ${authAddr.slice(0, 8)}… in Pera as well, then try again.`);
  }
  // For a rekeyed account Pera 8 needs the signing key's address in both fields; any other form is refused.
  const request = authAddr ? { txn, signers: [authAddr], authAddr } : { txn, signers: [sender] };
  const [signed] = await pera.signTransaction([[request]]);
  if (!signed) throw new Error('Pera returned no signature.');
  return btoa(String.fromCharCode(...signed));
}
export const forgetPera = (): Promise<unknown> => pera.disconnect().catch(() => {});

/** People closing the wallet dialog is not an error worth showing. */
export const isCancel = (e: unknown): boolean =>
  /closed by user|cancel|rejected/i.test(String((e as Error)?.message ?? e)) || /MODAL_CLOSED|CANCELLED/.test(String((e as any)?.data?.type ?? ''));
