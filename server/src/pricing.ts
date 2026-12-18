// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { rows, type Queryable } from './db.js';
import { algorandCaip2, type Settings } from './settings.js';

export interface Asset {
  id: number; network: string; asset_id: string; symbol: string; decimals: number; enabled: boolean;
  price_mode: 'usd' | 'fixed'; rate_source: 'manual' | 'coinbase'; usd_rate: string | null; rate_at: Date | null;
  fixed_amount: string | null; extra: Record<string, unknown>;
}
export interface PriceOption {
  network: string; assetId: string; symbol: string; decimals: number;
  amount: bigint;            // atomic units
  amountUsd: number | null;  // null when the token has a fixed price and no known USD value
  payTo: string; floating: boolean; extra: Record<string, unknown>;
}

const MAX_RATE_AGE_MS = 24 * 3600_000;

/** Decimal string -> integer scaled by 10^places, rounding up. Avoids floats for money. */
export function toScaled(value: string | number, places: number): bigint {
  const text = typeof value === 'number' ? value.toFixed(12) : value;
  const m = /^(\d+)(?:\.(\d*))?$/.exec(text);
  if (!m) throw new Error(`Not a decimal amount: ${value}`);
  const frac = (m[2] ?? '').padEnd(places, '0');
  const base = BigInt(m[1]! + frac.slice(0, places));
  return /[1-9]/.test(frac.slice(places)) ? base + 1n : base;
}
export function formatAtomic(amount: bigint | string, decimals: number): string {
  const s = String(amount).padStart(decimals + 1, '0');
  if (decimals === 0) return s;
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, '');
}

/** The USD price of one email. A per-user price replaces the global base price. */
export function emailPriceUsd(
  s: Settings, user: { price_usd: string | null }, mail: { size: number; spamScore: number },
): number {
  let usd = user.price_usd !== null ? Number(user.price_usd) : s.priceUsd;
  if (usd > 0 && s.dynamicPricing) {
    usd += s.perMbUsd * Math.floor(mail.size / 1_048_576);
    if (mail.spamScore >= s.spamSurchargeScore) usd *= s.spamMultiplier;
  }
  return Math.max(0, Math.ceil(usd * 1e6 - 1e-6) / 1e6);
}

/** Amount of one asset for a USD price, or null when it cannot be priced right now. */
export function assetAmount(asset: Asset, usd: number, baseUsd: number, now = Date.now()): bigint | null {
  if (asset.price_mode === 'fixed') {
    if (!asset.fixed_amount) return null;
    // The fixed amount is for a normally priced email; per-user prices and surcharges scale it.
    const factor = baseUsd > 0 ? toScaled(usd / baseUsd, 6) : 1_000_000n;
    const amount = (toScaled(asset.fixed_amount, asset.decimals) * factor + 999_999n) / 1_000_000n;
    return amount > 0n ? amount : null;
  }
  if (!asset.usd_rate || Number(asset.usd_rate) <= 0) return null;
  // Never sell at an outdated rate: without a fresh one the asset is simply not offered.
  if (asset.rate_source === 'coinbase' && (!asset.rate_at || now - asset.rate_at.getTime() > MAX_RATE_AGE_MS)) return null;
  const rate = toScaled(asset.usd_rate, 12);
  const amount = (toScaled(usd, 12) * 10n ** BigInt(asset.decimals) + rate - 1n) / rate;
  return amount > 0n ? amount : null;
}

/** A user's own Algorand account, if they set one, the feature is on, and it can receive at least one asset. */
export interface OwnReceiver { pay_to_algorand: string | null; pay_assets: string[] }
export const ownReceiver = (s: Settings, u: OwnReceiver | null | undefined): OwnReceiver | null =>
  s.userPayments && u?.pay_to_algorand && u.pay_assets.length ? u : null;

/**
 * Every way to pay `usd`, for enabled assets on the active networks that have a receiving address. With `own`, the
 * money goes to the user's account instead: only assets it can receive are offered, and other chains are left out,
 * because the user gave no address there.
 */
export async function priceOptions(q: Queryable, s: Settings, usd: number, own: OwnReceiver | null = null): Promise<PriceOption[]> {
  const assets = await rows<Asset>(q,
    `SELECT * FROM payment_assets WHERE enabled AND (network = $1 OR network NOT LIKE 'algorand:%')
     ORDER BY network LIKE 'algorand:%' DESC, symbol = 'USDC' DESC, id`, [algorandCaip2(s)]);
  return assets.flatMap((a) => {
    const algorand = a.network.startsWith('algorand:');
    const payTo = own ? (algorand && own.pay_assets.includes(a.asset_id) ? own.pay_to_algorand! : '')
      : algorand ? s.payToAlgorand : a.network.startsWith('eip155:') ? s.payToEvm : '';
    const amount = payTo ? assetAmount(a, usd, s.priceUsd) : null;
    if (amount === null) return [];
    const known = a.price_mode === 'usd';
    return [{
      network: a.network, assetId: a.asset_id, symbol: a.symbol, decimals: a.decimals, amount,
      amountUsd: known ? usd : null, payTo, floating: known && a.rate_source === 'coinbase', extra: a.extra,
    }];
  });
}

/** Refreshes market rates from Coinbase's public spot price. The last good rate stays valid for 24 hours. */
export async function refreshRates(q: Queryable): Promise<void> {
  for (const { symbol } of await rows(q,
    `SELECT DISTINCT symbol FROM payment_assets WHERE rate_source = 'coinbase' AND price_mode = 'usd'`)) {
    const res = await fetch(`https://api.coinbase.com/v2/prices/${encodeURIComponent(symbol)}-USD/spot`,
      { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Coinbase has no ${symbol}-USD price (HTTP ${res.status})`);
    const amount = ((await res.json()) as { data?: { amount?: string } }).data?.amount;
    if (!amount || !(Number(amount) > 0)) throw new Error(`Coinbase sent no usable ${symbol}-USD price`);
    await q.query(`UPDATE payment_assets SET usd_rate = $2, rate_at = now() WHERE rate_source = 'coinbase' AND symbol = $1`,
      [symbol, amount]);
  }
}

/** The enabled assets of the active Algorand network, as checkReceiver wants them. */
export const algorandAssets = (q: Queryable, s: Settings) =>
  rows<{ symbol: string; asset_id: string }>(q, 'SELECT symbol, asset_id FROM payment_assets WHERE enabled AND network = $1 ORDER BY id', [algorandCaip2(s)]);
