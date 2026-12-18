// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { connect } from 'node:net';

/** Docker healthcheck: every port given on the command line must accept a connection. */
for (const port of process.argv.slice(2)) {
  await new Promise<void>((ok, fail) => {
    const socket = connect(Number(port), '127.0.0.1', () => { socket.end(); ok(); });
    socket.setTimeout(3000, () => fail(new Error(`Port ${port} timed out`)));
    socket.on('error', fail);
  });
}
process.exit(0);
