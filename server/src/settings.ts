// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { z } from 'zod';
import algosdk from 'algosdk';
import { one, type Queryable } from './db.js';

export const NETWORKS = {
  mainnet: {
    caip2: 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k',
    algod: 'https://mainnet-api.algonode.cloud',
    indexer: 'https://mainnet-idx.algonode.cloud',
    explorer: 'https://lora.algokit.io/mainnet/transaction/',
  },
  testnet: {
    caip2: 'algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe',
    algod: 'https://testnet-api.algonode.cloud',
    indexer: 'https://testnet-idx.algonode.cloud',
    explorer: 'https://lora.algokit.io/testnet/transaction/',
  },
} as const;

/** Where Algorand postage goes when no receiving address has been set (slewcity.algo). */
export const DEFAULT_PAY_TO_ALGORAND = 'SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM';

const url = z.string().url().refine((u) => /^https?:/.test(u), 'must be an http(s) URL').or(z.literal(''));

export const settingsSchema = z.object({
  algorandNetwork: z.enum(['mainnet', 'testnet']).default('mainnet'),
  // Left empty, postage goes to the default account instead of not being offered.
  payToAlgorand: z.string().trim().refine((a) => a === '' || algosdk.isValidAddress(a), 'is not a valid Algorand address')
    .default('').transform((a) => a || DEFAULT_PAY_TO_ALGORAND),
  payToEvm: z.string().trim().regex(/^(0x[0-9a-fA-F]{40})?$/, 'is not a valid EVM address').default(''),
  facilitatorUrl: url.default('https://facilitator.goplausible.xyz'),
  algodUrl: url.default(''),      // empty: the network's public endpoint
  indexerUrl: url.default(''),

  priceUsd: z.number().min(0).max(1000).default(0.05),
  dynamicPricing: z.boolean().default(false),
  perMbUsd: z.number().min(0).max(100).default(0.01),
  spamSurchargeScore: z.number().min(0).max(100).default(3),
  spamMultiplier: z.number().min(1).max(100).default(3),

  autoreplyEnabled: z.boolean().default(true),
  autoreplyPerSenderPerDay: z.number().int().min(1).max(100).default(10),
  whitelistPrompt: z.boolean().default(true),

  sendPerUserPerDay: z.number().int().min(1).max(100000).default(500),
  whitelistRecipients: z.boolean().default(true),

  // Users choosing their own price and receiving account.
  userPayments: z.boolean().default(true),
  userPriceMinUsd: z.number().min(0).max(1000).default(0.01),
  userPriceMaxUsd: z.number().min(0).max(1000).default(10),

  spamBlockScore: z.number().min(1).max(100).default(8),
  smtpPerIpPerHour: z.number().int().min(1).max(100000).default(200),
  smtpPerSenderPerHour: z.number().int().min(1).max(100000).default(60),

  holdDays: z.number().int().min(1).max(90).default(14),
  forwardedRetentionDays: z.number().int().min(1).max(3650).default(30),
});
export type Settings = z.infer<typeof settingsSchema>;

export async function getSettings(q: Queryable): Promise<Settings> {
  const row = await one(q, `SELECT value FROM settings WHERE key = 'app'`);
  return settingsSchema.parse(row?.value ?? {});
}
export async function saveSettings(q: Queryable, value: Settings): Promise<void> {
  await q.query(
    `INSERT INTO settings (key, value) VALUES ('app', $1)
     ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [JSON.stringify(value)]);
}

export const algodUrl = (s: Settings): string => s.algodUrl || NETWORKS[s.algorandNetwork].algod;
export const indexerUrl = (s: Settings): string => s.indexerUrl || NETWORKS[s.algorandNetwork].indexer;
export const algorandCaip2 = (s: Settings): string => NETWORKS[s.algorandNetwork].caip2;
