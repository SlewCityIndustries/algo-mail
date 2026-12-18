// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import algosdk from 'algosdk';
import { algodUrl, algorandCaip2, indexerUrl, NETWORKS, type Settings } from './settings.js';

/** The parts of a transfer that matter for a payment, whichever node or format it came from. */
export interface Transfer {
  txid: string; round: number; payer: string; receiver: string; assetId: string; amount: bigint; note: string;
}

export const NOTE_PREFIX = 'algomail:';
export const invoiceNote = (messageId: string): string => `${NOTE_PREFIX}${messageId}`;
export function messageIdFromNote(note: string): string | null {
  return /^algomail:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(note)?.[1] ?? null;
}

/** Some services write the genesis hash in full, others cut it to CAIP-2's 32 characters. Both mean the same. */
export function sameNetwork(a: string, b: string): boolean {
  const norm = (n: string) => (n.startsWith('algorand:') ? n.slice(0, 41) : n);
  return norm(a) === norm(b);
}

// algosdk replaces the URL's port with this argument, so pass the URL's own (empty means the scheme's default).
export const algod = (s: Settings): algosdk.Algodv2 => new algosdk.Algodv2('', algodUrl(s), new URL(algodUrl(s)).port);

async function indexerGet(base: string, path: string): Promise<any | null> {
  const res = await fetch(base.replace(/\/+$/, '') + path, { signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Indexer answered HTTP ${res.status}`);
  return res.json();
}
/** An indexer for a network. A custom URL in the settings belongs to the active network only. */
export function indexerFor(s: Settings, network: string): string | null {
  if (sameNetwork(network, algorandCaip2(s))) return indexerUrl(s);
  return Object.values(NETWORKS).find((n) => sameNetwork(n.caip2, network))?.indexer ?? null;
}

function fromIndexer(t: any): Transfer | null {
  const pay = t['payment-transaction'];
  const axfer = t['asset-transfer-transaction'];
  if (!t['confirmed-round'] || (!pay && !axfer)) return null;
  return {
    txid: t.id, round: t['confirmed-round'], payer: t.sender,
    receiver: (pay ?? axfer).receiver,
    assetId: pay ? '0' : String(axfer['asset-id']),
    amount: BigInt((pay ?? axfer).amount),
    note: t.note ? Buffer.from(t.note, 'base64').toString('utf8') : '',
  };
}
export async function lookupTransfer(indexer: string, txid: string): Promise<{ transfer: Transfer | null; round: number }> {
  const found = await indexerGet(indexer, `/v2/transactions/${encodeURIComponent(txid)}`);
  if (found?.transaction) return { transfer: fromIndexer(found.transaction), round: Number(found['current-round'] ?? 0) };
  return { transfer: null, round: Number((await indexerGet(indexer, '/health'))?.round ?? 0) };
}

/** All transfers to `address` that carry our note, from `minRound` on. */
export async function findInvoiceTransfers(
  indexer: string, address: string, minRound: number | null,
): Promise<{ transfers: Transfer[]; round: number }> {
  const transfers: Transfer[] = [];
  // The first look starts about an hour back. Payments cannot be older than the quote that named this address.
  const from = minRound ?? Math.max(0, Number((await indexerGet(indexer, '/health'))?.round ?? 0) - 1300);
  let round = from;
  let next = '';
  do {
    const page = await indexerGet(indexer,
      `/v2/accounts/${address}/transactions?limit=500&min-round=${from}` +
      `&note-prefix=${encodeURIComponent(Buffer.from(NOTE_PREFIX).toString('base64'))}${next}`);
    if (!page) break;
    for (const t of page.transactions ?? []) {
      const transfer = fromIndexer(t);
      if (transfer?.receiver === address) transfers.push(transfer);
    }
    round = Math.max(round, Number(page['current-round'] ?? 0));
    next = page['next-token'] ? `&next=${encodeURIComponent(page['next-token'])}` : '';
  } while (next);
  return { transfers, round };
}

/** An unsigned payment for the browser wallet, plus the key that has to sign it. */
export async function buildPayment(
  s: Settings, p: { sender: string; receiver: string; assetId: string; amount: bigint; note: string },
): Promise<{ txn: string; authAddr: string | null }> {
  const client = algod(s);
  const [suggestedParams, account] = await Promise.all([
    client.getTransactionParams().do(), client.accountInformation(p.sender).exclude('all').do(),
  ]);
  const authAddr = account.authAddr?.toString() ?? null;   // set when the account was rekeyed
  if (authAddr) {
    // A post-quantum signature needs 3× the minimum fee. Pera raises it for a post-quantum sender, but not when
    // the post-quantum key signs for a rekeyed account, so pay it up front. Which key type signs is not on chain.
    suggestedParams.flatFee = true;
    suggestedParams.fee = BigInt(suggestedParams.minFee) * 3n;
  }
  const common = { sender: p.sender, receiver: p.receiver, amount: p.amount, note: new TextEncoder().encode(p.note), suggestedParams };
  const txn = p.assetId === '0'
    ? algosdk.makePaymentTxnWithSuggestedParamsFromObject(common)
    : algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ ...common, assetIndex: BigInt(p.assetId) });
  return { txn: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64'), authAddr };
}

/** Reads a signed transfer. The txid comes from these bytes: wallets may change the fee, and with it the id. */
export function decodeSigned(blob: Uint8Array): Transfer & { network: string; lastValid: number } {
  const { txn } = algosdk.decodeSignedTransaction(blob);
  const pay = txn.payment;
  const axfer = txn.assetTransfer;
  if (!pay && !axfer) throw new Error('Not a payment or asset transfer');
  if (axfer?.assetSender) throw new Error('Clawback transfers are not payments');
  return {
    txid: txn.txID(), round: 0, payer: txn.sender.toString(),
    receiver: (pay ?? axfer)!.receiver.toString(),
    assetId: pay ? '0' : String(axfer!.assetIndex),
    amount: (pay ?? axfer)!.amount,
    note: Buffer.from(txn.note).toString('utf8'),
    network: `algorand:${Buffer.from(txn.genesisHash ?? []).toString('base64url').slice(0, 32)}`,
    lastValid: Number(txn.lastValid),
  };
}

/** Sends a signed transaction and waits until it is in a block. */
export async function broadcast(s: Settings, blob: Uint8Array, txid: string): Promise<number> {
  const client = algod(s);
  await client.sendRawTransaction(blob).do();
  const result = await algosdk.waitForConfirmation(client, txid, 10);
  return Number(result.confirmedRound);
}

export interface Readiness { symbol: string; assetId: string; ready: boolean; problem: string | null }
/** Checks that the receiving account can take each asset; an ASA needs an opt-in first. */
export async function checkReceiver(s: Settings, assets: { symbol: string; asset_id: string }[], address = s.payToAlgorand): Promise<Readiness[]> {
  if (!address) return [];
  const info = await algod(s).accountInformation(address).do();
  const held = new Set((info.assets ?? []).map((a) => String(a.assetId)));
  return assets.map((a) => {
    const ready = a.asset_id === '0' ? info.amount >= 100_000n : held.has(a.asset_id);
    return {
      symbol: a.symbol, assetId: a.asset_id, ready,
      problem: ready ? null : a.asset_id === '0' ? 'The account holds less than 0.1 ALGO' : `The account has not opted in to asset ${a.asset_id}`,
    };
  });
}
