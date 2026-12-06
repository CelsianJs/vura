import type { ChildProcess } from 'node:child_process';

/**
 * The port a spawned `dist/server/entry.js` bound, read from the
 * `[vura] listening on port N` line it prints once it is listening.
 *
 * Start the child with `PORT=0` so the OS assigns a free port at bind time.
 * A port picked by the test beforehand (at random, or by binding and releasing
 * port 0) can be taken by another test file before the child binds it; the
 * child then exits with EADDRINUSE, or a client reaches another test's server.
 *
 * There is no timer here on purpose. The test's own timeout bounds the wait, so
 * a slow start on a loaded machine is not a failure, and a child that exits
 * before listening rejects at once with everything it printed.
 */
export function listeningPort(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let output = '';
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
      const port = output.match(/\[vura\] listening on port (\d+)/)?.[1];
      if (port) {
        child.off('exit', onExit);
        resolve(Number(port));
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      reject(new Error(`server exited (${signal ?? code}) before listening:\n${output}`));
    };
    child.stdout!.on('data', collect);
    child.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', onExit);
  });
}
