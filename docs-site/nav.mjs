// The docs sidebar, in reading order. build.mjs renders it; the docs search
// (search/) reads it as the list of pages the index must hold.
export const LADDER = [
  ['/ladder/0-create', '0 · Create an app'],
  ['/ladder/1-static', '1 · Static page'],
  ['/ladder/2-cache', '2 · Server + cache'],
  ['/ladder/3-api', '3 · API route'],
  ['/ladder/4-hot', '4 · Hot route'],
  ['/ladder/5-tasks', '5 · Background task'],
  ['/ladder/6-deploy', '6 · Deploy'],
];

export const REFERENCE = [
  ['/reference/config', 'vura.config'],
  ['/reference/route-kinds', 'Route kinds'],
  ['/reference/page-modes', 'Page modes'],
  ['/reference/static-paths', 'Static paths'],
  ['/reference/images', 'Responsive images'],
  ['/reference/fragments', 'Server fragments'],
  ['/reference/i18n', 'Locale routing'],
  ['/reference/data-fetching', 'Data fetching'],
  ['/reference/actions', 'Server actions'],
  ['/reference/tasks', 'Tasks'],
  ['/reference/streaming', 'Streaming'],
  ['/reference/middleware', 'Middleware'],
  ['/reference/hooks', 'Hooks'],
  ['/reference/after', 'After the response'],
  ['/reference/draft', 'Draft sessions'],
  ['/reference/errors', 'Error handling'],
  ['/reference/auth', 'Auth'],
  ['/reference/logging', 'Logging'],
  ['/reference/server', 'Programmatic server'],
  ['/reference/cli', 'CLI'],
  ['/reference/build-output', 'Build output'],
  ['/reference/adapters', 'Adapters'],
];

export const SELF_HOST = [
  ['/self-host', 'Overview'],
  ['/self-host/node-vps', 'Node / VPS'],
  ['/self-host/docker', 'Docker'],
  ['/self-host/fly', 'Fly.io'],
  ['/self-host/railway', 'Railway'],
  ['/self-host/cloudflare', 'Cloudflare Workers'],
  ['/self-host/lambda', 'AWS Lambda'],
];

export const PLATFORM = [
  ['/platform/deploy-with-an-agent', 'Deploy with an agent'],
  ['/platform/deploy-quick-reference', 'Deploy quick reference'],
  ['/platform/services', 'Services'],
  ['/platform/headers-and-redirects', 'Headers and redirects'],
];

export const DOC_GROUPS = [
  { label: 'Ladder', items: LADDER },
  { label: 'Reference', items: REFERENCE },
  { label: 'Self-host', items: SELF_HOST },
  { label: 'Vura Platform', items: PLATFORM },
];
