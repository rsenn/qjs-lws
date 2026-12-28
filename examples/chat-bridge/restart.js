/**
 * restart: replaces the running process by a fresh one of the same command line, so that newly installed code runs
 * under the same PID and pipes. Linux only (/proc/self), quickjs only. See doc/DESIGN.md, "Restart on SIGUSR1".
 */
import { readlink, signal } from 'os';
import { open } from 'std';
import { exec } from 'misc';

/** `argv` with the port of --listen set to `port`, added if there is none */
export function withListen(argv, port) {
  const i = argv.lastIndexOf('--listen');

  return i < 0 ? [...argv, '--listen', String(port)] : argv.map((a, k) => (k == i + 1 ? String(port) : a));
}

/** executes this process again, listening on `port`. returns only by throwing */
export function restart(port) {
  /* std.loadFile() reads nothing from /proc, its files have size 0 */
  const f = open('/proc/self/cmdline', 'r');
  const argv = f.readAsString().split('\0').slice(0, -1);
  f.close();

  /* a binary replaced by an install reads as "path (deleted)" */
  const exe = readlink('/proc/self/exe')[0].replace(/ \(deleted\)$/, '');
  /* a profiling build's timer (SIGPROF, 27) outlives the exec and kills the new process before it has its
     handler: ignored (undefined) stays ignored across exec */
  signal(27, undefined);
  exec(exe, withListen(argv, port));
  throw new Error(`cannot execute ${exe}`);
}
