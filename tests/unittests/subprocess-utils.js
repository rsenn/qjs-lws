/**
 * Helpers for tests/unittests/test-server.js and test-client.js: each test
 * there exercises one half (server or client) of a connection by spawning
 * the *other* half as a separate `qjsm` subprocess, so the two sides run in
 * genuinely independent event loops - the same shape a real client and a
 * real server would have.
 */
import * as os from 'os';
import * as std from 'std';

let portSeq = 0;

/* local ports of all TCP sockets, TIME_WAIT ones too; empty without /proc */
function portsInUse() {
  const ports = new Set();

  for(const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const f = std.open(file, 'r');

    if(!f) continue;

    for(const [, port] of f.readAsString().matchAll(/^\s*\d+: [0-9A-F]+:([0-9A-F]{4}) /gm)) ports.add(parseInt(port, 16));

    f.close();
  }

  return ports;
}

/**
 * A port nothing uses now. Each process has a block of 50 by its pid
 * (19000..23999, below the reentrant tests and the ephemeral range), so
 * tests running at the same time rarely pick the same one: pids 100 apart
 * share a block.
 */
export function freePort() {
  const base = 19000 + (os.getpid() % 100) * 50,
    used = portsInUse();
  let port,
    tries = 0;

  do port = base + (portSeq++ % 50);
  while(used.has(port) && ++tries < 50);

  return port;
}
