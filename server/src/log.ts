// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { pino } from 'pino';
import { config } from './config.js';

export const log = pino({
  level: config.logLevel,
  // Library errors can carry whole connection objects. Only these fields are useful, and safe to keep.
  serializers: {
    err: (e: Error & { code?: string; responseCode?: number }) => ({
      type: e?.name, message: e?.message, code: e?.code ?? e?.responseCode, cause: (e?.cause as Error | undefined)?.message, stack: e?.stack,
    }),
  },
  redact: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["payment-signature"]'],
});
