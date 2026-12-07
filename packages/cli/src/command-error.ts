// How a failed command reports itself. No imports, so `bin.ts` and the
// dispatcher can load it without loading any command.

/**
 * Print `{ "error": { "message" } }` on stdout, the one shape every failure
 * under `--json` uses, so a caller that parses stdout gets JSON either way.
 * `done` runs once the write is flushed, for callers that exit right after.
 */
export function printJsonError(message: string, done?: () => void): void {
  process.stdout.write(`${JSON.stringify({ error: { message } }, null, 2)}\n`, done);
}

/**
 * Fail the current command: each line on stderr, indented as the CLI prints
 * everything, and with `--json` the same text as a JSON error on stdout. Sets
 * the exit code to 1; the caller returns.
 */
export function commandError(lines: string | string[], json: boolean): void {
  const all = typeof lines === 'string' ? [lines] : lines;
  for (const line of all) console.error(`  ${line}`);
  if (json) printJsonError(all.map((line) => line.trim()).join('\n'));
  process.exitCode = 1;
}
