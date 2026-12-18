// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { parseArgs } from 'node:util';
import { audit, migrate, one, pool, tx, waitForDb } from './db.js';
import { createInvite, ensureRoleAliases } from './accounts.js';
import { config } from './config.js';
import { parseAddress, RESERVED, USER_NAME } from './address.js';

const { positionals, values } = parseArgs({ allowPositionals: true, options: { forward: { type: 'string' } } });
const [command, nameArg] = positionals;
const name = (nameArg ?? '').toLowerCase().replace(`@${config.domain}`, '');

if (command !== 'create-admin' || !USER_NAME.test(name) || RESERVED.has(name) || name === 'postmaster' || name === 'abuse') {
  console.error('Usage: create-admin <name> [--forward you@elsewhere.com]\n\nCreates the administrator <name>, or makes an existing user one, and prints a link to set the password.');
  process.exit(2);
}
const forward = values.forward ? parseAddress(values.forward) : null;
if (values.forward && (!forward || forward.domain === config.domain)) {
  console.error('--forward needs an address outside this domain.');
  process.exit(2);
}
await waitForDb();
await migrate();
const link = await tx(async (c) => {
  const user = (await one(c,
    `INSERT INTO users (local_part, role, delivery_mode, forward_to) VALUES ($1, 'admin', $2, $3)
     ON CONFLICT (local_part) DO UPDATE SET role = 'admin', active = true RETURNING id`,
    [name, forward ? 'forward' : 'local', forward?.address ?? null]))!;
  await ensureRoleAliases(c, user.id);
  await audit(c, 'cli', 'admin.created', name);
  return createInvite(c, user.id);
});
console.log(`Administrator: ${name}@${config.domain}\nOpen this link within 3 days to set the password:\n\n  ${link}\n`);
await pool.end();
