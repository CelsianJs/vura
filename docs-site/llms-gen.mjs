// Generates llmstxt.org-compliant llms.txt and llms-full.txt for latest and
// archived Vura documentation versions. Shared by docs-site/build.mjs and
// scripts/docs-snapshot.mjs so checked-in and built outputs never drift.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SITE_ORIGIN = 'https://vura.io';

export const PAGE_DESCRIPTIONS = {
  '/ladder/0-create': 'scaffold a project, the files it writes, `vura dev` and `vura build`',
  '/ladder/1-static': 'a page rendered at build time that ships no JavaScript',
  '/ladder/2-cache': 'per-request rendering, `revalidate` and cache tags',
  '/ladder/3-api': 'a backend endpoint in `src/api/`, with dynamic segments',
  '/ladder/4-hot': 'WebSockets and in-memory state on dedicated compute',
  '/ladder/5-tasks': 'task routes, cron schedules and retries',
  '/ladder/6-deploy': 'getting a build to production',
  '/reference/page-modes': 'static, server, client and hybrid, and when to use each',
  '/reference/static-paths': 'prerendering concrete routes with getStaticPaths',
  '/reference/images': 'responsive local images, build-time variants and fallbacks',
  '/reference/fragments': 'loading deferred content into a page and caching explicitly public results',
  '/reference/i18n': 'locale negotiation, path helpers and translation dictionaries',
  '/reference/after': 'request-scoped after and waitUntil callbacks',
  '/reference/draft': 'signed preview sessions and private rendering',
  '/reference/data-fetching': '`loader` and `useLoaderData` on the server, What\'s data hooks in the browser',
  '/reference/actions': 'functions in `src/actions/` called from pages, their security model',
  '/reference/route-kinds': 'API route exports, `kind` and compute classes',
  '/reference/middleware': '`src/middleware.ts`, its matcher, what it runs before',
  '/reference/hooks': 'code around every API request in `src/api/_hooks.ts`',
  '/reference/errors': '`HttpError` helpers and the JSON error response',
  '/reference/auth': 'signed cookie sessions, `readSession`, JWT helpers and constant-time token verification',
  '/reference/tasks': 'typed task inputs, retries, enqueueing and cron',
  '/reference/streaming': 'streamed API responses and Server-Sent Events',
  '/reference/logging': 'the structured request logger',
  '/reference/config': 'every config key and its default',
  '/reference/cli': 'every `vura` and `create-vura` command and flag',
  '/reference/build-output': 'what `vura build` writes to `dist/`, incremental build cache and separate server bundles',
  '/reference/server': 'embedding the Vura server in another Node process',
  '/reference/adapters': 'Cloudflare, Lambda and Vura Platform build targets',
  '/self-host': 'what runs where without the Vura Platform',
  '/self-host/node-vps': 'systemd and Caddy on a Linux server',
  '/self-host/docker': 'the generated Dockerfile',
  '/self-host/fly': 'persistent machines for hot routes',
  '/self-host/railway': 'deploying the `dist/` directory',
  '/self-host/cloudflare': 'the Cloudflare adapter',
  '/self-host/lambda': 'the Lambda adapter with AWS SAM',
  '/platform/deploy-with-an-agent': 'deploying Next.js, Vura, Celsian and What apps and monorepos to the Vura Platform from an agent or a script',
  '/platform/deploy-quick-reference': 'the deploy commands, auth, what runs today and the error codes on one page',
  '/platform/services': 'long-running processes, proxy trust and operational posture on the Vura Platform',
  '/platform/headers-and-redirects': 'static headers, redirects, 404 pages and build paths on the Vura Platform',
};

const PAGE_LABELS = {
  '/ladder/0-create': 'Create an app',
  '/ladder/1-static': 'Static page',
  '/ladder/2-cache': 'Server page and cache',
  '/ladder/3-api': 'API route',
  '/ladder/4-hot': 'Hot route',
  '/ladder/5-tasks': 'Background task',
  '/ladder/6-deploy': 'Deploy',
  '/reference/hooks': 'Lifecycle hooks',
  '/self-host': 'Self-host overview',
  '/platform/services': 'Vura Platform services',
};

const SECTION_ORDER = [
  { heading: 'Build an app', groups: ['Ladder'] },
  { heading: 'Reference', groups: ['Reference'] },
  { heading: 'Optional', groups: ['Self-host', 'Vura Platform'] },
];

export function resolveMarkdownSource(pagesDir, route) {
  const rel = route.replace(/^\//, '');
  const candidates = [
    join(pagesDir, `${rel}.md`),
    join(pagesDir, rel, 'index.md'),
  ];
  return candidates.find((file) => existsSync(file)) ?? null;
}

function fallbackDescription(pagesDir, route) {
  const source = resolveMarkdownSource(pagesDir, route);
  if (!source) return 'documentation page';
  const lines = readFileSync(source, 'utf8').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('>') || line.startsWith('```') || line.startsWith('|')) continue;
    return line.replace(/\s+/g, ' ').slice(0, 140);
  }
  return 'documentation page';
}

function labelFor(route, navLabel) {
  if (PAGE_LABELS[route]) return PAGE_LABELS[route];
  return navLabel.replace(/^\d+\s*·\s*/, '');
}

function orderedGroups(docGroups) {
  const byLabel = new Map(docGroups.map((g) => [g.label, g]));
  const sections = [];
  const used = new Set();
  for (const spec of SECTION_ORDER) {
    const items = [];
    for (const name of spec.groups) {
      const group = byLabel.get(name);
      if (!group) continue;
      used.add(name);
      items.push(...group.items);
    }
    if (items.length > 0) sections.push({ heading: spec.heading, items });
  }
  for (const group of docGroups) {
    if (!used.has(group.label) && group.items.length > 0) {
      sections.push({ heading: group.label, items: group.items });
    }
  }
  return sections;
}

/**
 * Generate llmstxt.org-compliant llms.txt text for one version.
 *
 * @param {{
 *   version: { id: string, exact: string, tag: string, status: string, released: string },
 *   versions: Array<{ id: string, exact: string, tag: string, status: string, released: string }>,
 *   docGroups: Array<{ label: string, items: [string, string][] }>,
 *   pagesDir: string,
 *   routePrefix?: string,
 * }} opts
 */
export function generateLlmsTxt(opts) {
  const { version, versions, docGroups, pagesDir, routePrefix = '' } = opts;
  const prefix = routePrefix.replace(/\/+$/, '');
  const isArchived = version.status === 'archived';
  const latest = versions.find((v) => v.status === 'latest') ?? version;

  const lines = [
    '# Vura',
    '',
    '> Vura is a full-stack TypeScript framework: file-routed What Framework pages that render at build time, per request, in the browser or both, file-based API routes on Celsian, server actions and background tasks. `vura build` turns a project into one Node server, or into output for Cloudflare Workers, AWS Lambda or the Vura Platform.',
    '',
  ];

  if (isArchived) {
    lines.push(
      `Archived documentation for Vura v${version.exact} (minor line ${version.id}, released ${version.released}). For the latest release (v${latest.exact}), read ${SITE_ORIGIN}/llms.txt. The links below are the Markdown sources of the v${version.id} docs at ${SITE_ORIGIN}${prefix}/.`
    );
  } else {
    lines.push(
      `Current release: Vura v${version.exact} (minor line ${version.id}, released ${version.released}). Start a project with \`npm create vura@latest my-app\`. It writes an AGENTS.md with the project's commands, layout and rules. Pages live in \`src/pages/\` and set \`export const page = { mode }\` (static, server, client or hybrid), API routes live in \`src/api/\`, and server actions in \`src/actions/\`. In a production build every page, layout, API route and action file is its own bundle, so module-level state is not shared between them. The links below are the Markdown sources of the docs at ${SITE_ORIGIN}${prefix || ''}.`
    );
  }

  for (const section of orderedGroups(docGroups)) {
    lines.push('', `## ${section.heading}`, '');
    for (const [route, navLabel] of section.items) {
      const url = `${SITE_ORIGIN}${prefix}${route}.md`;
      const desc = PAGE_DESCRIPTIONS[route] ?? fallbackDescription(pagesDir, route);
      lines.push(`- [${labelFor(route, navLabel)}](${url}): ${desc}`);
    }
  }

  lines.push('', '## Versions', '');
  if (!prefix) {
    lines.push(
      `- [Full latest documentation (v${version.exact})](${SITE_ORIGIN}/llms-full.txt): complete concatenated Markdown for every v${version.exact} docs page`
    );
    for (const v of versions) {
      const statusText = v.status === 'latest'
        ? `version-prefixed Markdown index for latest v${v.exact} (released ${v.released})`
        : `archived Markdown index for v${v.exact} (released ${v.released})`;
      const label = v.status === 'latest' ? `v${v.id} (Latest, v${v.exact})` : `v${v.id} (Archived, v${v.exact})`;
      lines.push(`- [${label}](${SITE_ORIGIN}/v/${v.id}/llms.txt): ${statusText}`);
    }
  } else {
    lines.push(
      `- [Full v${version.id} documentation (v${version.exact})](${SITE_ORIGIN}${prefix}/llms-full.txt): complete concatenated Markdown for every v${version.exact} docs page`
    );
    lines.push(
      `- [Latest release (v${latest.exact})](${SITE_ORIGIN}/llms.txt): canonical latest documentation index`
    );
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Generate concatenated llms-full.txt containing every sidebar Markdown page.
 */
export function generateLlmsFullTxt(opts) {
  const { version, docGroups, pagesDir, routePrefix = '' } = opts;
  const prefix = routePrefix.replace(/\/+$/, '');
  const statusLabel = version.status === 'archived' ? 'archived' : 'latest';
  const chunks = [
    [
      `# Vura v${version.exact} Full Documentation`,
      '',
      `Release: v${version.exact} (minor line ${version.id}, status: ${statusLabel}, released ${version.released})`,
      `Index: ${SITE_ORIGIN}${prefix}/llms.txt`,
    ].join('\n'),
  ];

  for (const section of orderedGroups(docGroups)) {
    for (const [route] of section.items) {
      const source = resolveMarkdownSource(pagesDir, route);
      if (!source) continue;
      const md = readFileSync(source, 'utf8').trimEnd();
      chunks.push(`<!-- Source: ${SITE_ORIGIN}${prefix}${route}.md -->\n\n${md}`);
    }
  }

  return `${chunks.join('\n\n---\n\n')}\n`;
}
