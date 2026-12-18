// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { buildApp } from './http/app.js';
import { config } from './config.js';
import { migrate, pool, waitForDb } from './db.js';

await waitForDb();
await migrate();
const app = await buildApp();
await app.listen({ port: config.httpPort, host: '0.0.0.0' });
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void app.close().then(() => pool.end()).then(() => process.exit(0)));
}
