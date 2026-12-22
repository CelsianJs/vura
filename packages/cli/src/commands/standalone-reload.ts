import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, sep } from 'node:path';
import { isMissingPath } from './shared.js';

const CLIENT_PATH = '/__vura/dev/reload.js';
const EVENTS_PATH = '/__vura/dev/events';

/** Private to the standalone development server; never included in builds. */
export function createStandaloneReload() {
  const epoch = randomUUID();
  let revision = 0;
  let closed = false;
  const clients = new Set<ServerResponse>();
  const generation = () => `${epoch}:${revision}`;
  const send = (res: ServerResponse) => {
    // A slow/background tab must not grow an unbounded writable queue.
    if (!res.write(`event: generation\ndata: ${JSON.stringify({ generation: generation() })}\n\n`)) res.destroy();
  };
  const heartbeat = setInterval(() => {
    for (const res of clients) {
      if (!res.write(': keepalive\n\n')) res.destroy();
    }
  }, 15_000);
  heartbeat.unref();

  return {
    scriptPath: () => `${CLIENT_PATH}?generation=${encodeURIComponent(generation())}`,
    publish() {
      if (closed) return;
      revision++;
      for (const res of clients) send(res);
    },
    handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
      if (url.pathname !== CLIENT_PATH && url.pathname !== EVENTS_PATH) return false;
      // Handle BEFORE application CORS/middleware. In particular, an app's
      // permissive CORS setting must never expose this control channel.
      const origin = req.headers.origin;
      const site = req.headers['sec-fetch-site'];
      if ((origin !== undefined && origin !== url.origin) ||
          (site !== undefined && site !== 'same-origin' && site !== 'none')) {
        res.writeHead(403);
        res.end('Forbidden');
        return true;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.method !== 'GET') {
        res.writeHead(405, { Allow: 'GET' });
        res.end();
        return true;
      }
      if (url.pathname === CLIENT_PATH) {
        const loaded = url.searchParams.get('generation') ?? '';
        // The HTML embeds its generation in the script URL, not the current
        // script-response generation: a save between HTML and connect must
        // still trigger a reload. Reconnects receive the latest generation too.
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(`(() => {
  const loaded = ${JSON.stringify(loaded)};
  const source = new EventSource(${JSON.stringify(EVENTS_PATH)} + '?generation=' + encodeURIComponent(loaded));
  let reloading = false;
  source.addEventListener('generation', (event) => {
    let next;
    try { next = JSON.parse(event.data).generation; } catch { return; }
    if (typeof next !== 'string' || next === loaded || reloading) return;
    reloading = true;
    source.close();
    location.reload();
  });
  addEventListener('pagehide', () => source.close(), { once: true });
})();`);
        return true;
      }
      if (closed || clients.size >= 64) {
        res.writeHead(503, { 'Retry-After': '5' });
        res.end();
        return true;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
      });
      clients.add(res);
      res.on('close', () => clients.delete(res));
      send(res);
      return true;
    },
    close() {
      closed = true;
      clearInterval(heartbeat);
      for (const res of clients) res.end();
      clients.clear();
    },
  };
}

export interface SourceSnapshot {
  /** Content, not fs event count: unchanged saves must not reset browser state. */
  fingerprint: string;
  /** A content hash of each watched file, by its path relative to the project root. */
  files: Map<string, string>;
}

export async function sourceSnapshot(
  root: string,
  hooksFiles: readonly string[],
  sourceRoots: readonly string[] = ['src'],
): Promise<SourceSnapshot> {
  const hash = createHash('sha256');
  const files = new Map<string, string>();
  async function addFile(path: string) {
    try {
      const contents = await readFile(join(root, path));
      hash.update(path).update('\0').update(contents).update('\0');
      files.set(path, createHash('sha256').update(contents).digest('hex'));
    } catch (err) {
      if (!isMissingPath(err)) throw err;
    }
  }
  async function visit(path: string) {
    let entries;
    try { entries = await readdir(join(root, path), { withFileTypes: true }); }
    catch (err) { if (isMissingPath(err)) return; throw err; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const next = `${path}/${entry.name}`;
      if (entry.isDirectory()) await visit(next);
      else if (entry.isFile()) await addFile(next);
    }
  }
  for (const dir of sourceRoots) await visit(dir);
  // Hooks under a source root are already in the walk.
  for (const file of hooksFiles) if (!files.has(file)) await addFile(file);
  return { fingerprint: hash.digest('hex'), files };
}

const EMPTY = createHash('sha256').digest('hex');

/** Files that had content in `before` and are empty in `after`. */
export function emptiedFiles(before: SourceSnapshot, after: SourceSnapshot): string[] {
  const emptied: string[] = [];
  for (const [path, contentHash] of after.files) {
    const old = before.files.get(path);
    if (contentHash === EMPTY && old !== undefined && old !== EMPTY) emptied.push(path);
  }
  return emptied;
}

/** Paths added, removed or edited between two snapshots. */
export function changedFiles(before: SourceSnapshot, after: SourceSnapshot): Set<string> {
  const changed = new Set<string>();
  for (const [path, contentHash] of after.files) {
    if (before.files.get(path) !== contentHash) changed.add(path);
  }
  for (const path of before.files.keys()) {
    if (!after.files.has(path)) changed.add(path);
  }
  return changed;
}

/**
 * One watcher per directory under `dir`, symlinks not followed. Outside macOS
 * and Windows, Node 20 and 22 emulate recursive fs.watch with one watcher per
 * file, and that watcher stays on the old file when an editor's atomic save
 * renames a new one over it: later saves of the file report nothing. A
 * directory watcher reports its entries by name, so a replaced file stays seen.
 */
function watchDirectories(dir: string, changed: () => void): { close(): void } {
  const watchers = new Map<string, FSWatcher>();
  const unwatch = (path: string) => {
    for (const [watched, watcher] of watchers) {
      if (watched === path || watched.startsWith(path + sep)) { watcher.close(); watchers.delete(watched); }
    }
  };
  const add = (path: string) => {
    if (watchers.has(path)) return;
    try {
      watchers.set(path, watch(path, (event, name) => {
        if (event === 'rename' && name) {
          // An entry appeared or went away: watch a new folder, drop a gone one.
          const entry = join(path, name.toString());
          let folder = false;
          try { folder = lstatSync(entry).isDirectory(); } catch { /* removed */ }
          if (folder) add(entry);
          else if (watchers.has(entry)) unwatch(entry);
        }
        changed();
      }).on('error', () => unwatch(path)));
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (entry.isDirectory()) add(join(path, entry.name));
      }
    } catch { /* removed while being watched; its parent reports that */ }
  };
  add(dir);
  return { close: () => unwatch(dir) };
}

// macOS fallback. Only the regular rescan reads and validates file contents.
export function watchMissedSaves(
  root: string, hooks: readonly string[], roots: readonly string[], reconcile: () => void, interval = 750,
): () => void {
  let previous: string | null | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const paths = [...roots, ...hooks.filter(f => !roots.some(dir => f === dir || f.startsWith(dir + '/')))];
  async function inspect(): Promise<void> {
    const start = performance.now();
    const stack = [...paths];
    const stamps: string[] = [];
    try {
      while (!stopped && stack.length) {
        const checks = await Promise.allSettled(stack.splice(-32).map(async file => {
          const path = join(root, file);
          try {
            const st = await lstat(path, { bigint: true });
            if (stopped) return;
            if (st.isDirectory()) {
              stamps.push('dir:' + file);
              for (const name of await readdir(path)) stack.push(file + '/' + name);
            } else if (st.isFile()) {
              stamps.push(`file:${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}:${file}`);
            }
          } catch (err) { if (!isMissingPath(err)) throw err; }
        }));
        for (const check of checks) if (check.status === 'rejected') throw check.reason;
      }
      if (stopped) return;
      const stamp = stamps.sort().join('\0');
      // Recheck on startup too: this walk can race an edit.
      if (stamp !== previous) reconcile();
      previous = stamp;
    } catch {
      if (previous !== null && !stopped) reconcile();
      previous = null; // Retry on recovery, not on each failed poll.
    } finally {
      const delay = Math.max(interval, Math.ceil((performance.now() - start) * 10));
      if (!stopped) timer = setTimeout(inspect, delay).unref();
    }
  }
  void inspect();
  return () => { stopped = true; clearTimeout(timer); };
}

/** Watch source trees and reattach when their root directories are replaced. */
export function watchStandaloneSource(
  root: string,
  hooksFiles: readonly string[],
  changed: () => void,
  sourceRoots: readonly string[] = ['src'],
): () => void {
  const watchers = new Map<string, { close(): void }>();
  const watchSource = (dir: string) => {
    watchers.get(dir)?.close();
    watchers.delete(dir);
    const source = join(root, dir);
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      watchers.set(dir, watchDirectories(source, changed));
      return;
    }
    try { watchers.set(dir, watch(source, { recursive: true }, changed)); }
    catch { /* the directory can be added later */ }
  };
  for (const dir of sourceRoots) watchSource(dir);
  const rootWatcher = watch(root, (_event, filename) => {
    const file = filename?.toString();
    if (!file) return;
    if (sourceRoots.includes(file)) { watchSource(file); changed(); }
    else if (hooksFiles.includes(file)) changed();
  });
  return () => {
    for (const watcher of watchers.values()) watcher.close();
    rootWatcher.close();
  };
}
