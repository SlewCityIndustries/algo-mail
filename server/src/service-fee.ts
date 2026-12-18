// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

/**
 * The service fee. Every postage payment made on Algorand (the pay page with Pera, any other wallet, or a pasted
 * transaction id) also pays 0.1 ALGO to the developer of AlgoMail. A held message is released only when both the
 * postage and this fee have arrived. With Pera the two transfers are signed together as one atomic group, so
 * either both go through or neither does, and the group's network fee is 0.003 ALGO: 0.103 ALGO on top of the
 * postage. Payments by agents through x402 are not charged: x402 makes exactly one transfer.
 *
 * The fee is shown to every payer on the pay page and to the operator under Pricing, and is described in the README.
 */
export const SERVICE_FEE = {
  /** Where the fee goes: the developer's Algorand account (slewcity.algo). */
  address: 'SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM',
  /** 0.1 ALGO, in microALGO. */
  microAlgos: 100_000n,
  /** Network fee for the postage and the service fee together, when paid as one group: 0.003 ALGO. */
  groupNetworkFeeMicroAlgos: 3_000n,
} as const;

/** For pages: amounts in ALGO, as text. */
export const serviceFeeInfo = () => ({ address: SERVICE_FEE.address, algo: '0.1', networkFeeAlgo: '0.003', totalAlgo: '0.103' });
