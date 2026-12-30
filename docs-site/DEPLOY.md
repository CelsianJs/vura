# Docs site deployment

vura.io runs on Vura.

| Field | Value |
|---|---|
| Project | `vura-io` (`d962062c-6e1c-42ff-9087-1169e79e0844`), the only one in the team Vura Docs |
| Domain | `vura.io`, and https://vura-io-21f26cd2.vura.app |
| Deploys | `.github/workflows/deploy-docs-site.yml`, on every merge to `main` that touches the docs or Vura's version |

Until the DNS of vura.io changes, the Vercel project `zvn-dev/vura` also builds
every merge, from the root `vercel.json`, and serves the domain.

## How a deploy works

1. **Build** installs `docs-site`, builds it (`node build.mjs` writes
   `docs-site/dist`) and updates the search index. It runs in the GitHub
   environment `docs-search`, which holds the search keys.
2. **Deploy** takes those files and uploads them with
   `scripts/deploy-docs-site.mjs`. It runs in the environment `vura-sites`, which
   holds the deploy token `VURA_TOKEN`. A deploy token reaches every project of
   its team, so this project has a team of its own.

Both environments admit `main` only.

The redirects are in `docs-site/vercel.json` and, the same, in the root
`vercel.json`: `pnpm docs:snapshot` writes them and
`scripts/check-version-redirects.mjs` checks them. The deploy script copies them
to `docs-site/vura.json`, which is not checked in, and adds two headers. Vura
takes 50 redirects, so it leaves out each one that only repeats another.

## By hand

```sh
npm --prefix docs-site ci && npm --prefix docs-site run build
node scripts/deploy-docs-site.mjs
```

This needs `VURA_TOKEN` or a signed-in `vura-platform`. Build with
`VURA_DOCS_SEARCH_KEY` (see below), or the search box asks its own small index
instead of Headband.

## Going back

```sh
npx vura-platform deployments d962062c-6e1c-42ff-9087-1169e79e0844
npx vura-platform deployment promote <deployment-id>
```

Then revert the merge, or the next deploy brings the change back.

## CI gate

`.github/workflows/docs-site.yml` runs on every PR and push to main that
touches `docs-site/**` or `packages/core/package.json`. It:

1. Builds the site with `npm --prefix docs-site run build`
2. Checks for broken internal links with `linkinator` (external GitHub URLs
   are skipped — they 404 on feature branches before merge)
3. Asserts the version badge in `dist/index.html` matches
   `packages/core/package.json`
4. Uploads `docs-site/dist` as a build artifact

The `Docs site / build` check must be green before tagging a release
(see RELEASING.md — the v0.5 gate). It deploys nothing.

## Docs search on Headband

The nav's search box (`search.js`) searches a Headband index of the docs:
titles, headings, text and code. It falls back to a title filter when Headband
does not answer: no key in the build, an error, a timeout (3.5 s, one retry)
or zero hits.

| What | Value |
|---|---|
| Headband project | `Vura docs` (`6CgjRH8Qq_Ix`) in zvndev's org, branch `main` |
| Index | `vura-docs` |
| `VURA_DOCS_SEARCH_KEY` | Branch search key, a variable of the GitHub environment `docs-search`. Inlined into `/search.js`: a search key is public by design |
| `VURA_DOCS_ADMIN_KEY` | Branch admin key, a secret of the same environment. Used only by the build's sync |
| `DOCS_SEARCH_SYNC` | `1`, a variable of the same environment. Without it a build leaves the index alone |

`node build.mjs` builds the records from the pages it just wrote
(`search/records.mjs`) and writes `/search.js`. With `DOCS_SEARCH_SYNC=1` and
the admin key it then syncs the index (`search/sync.mjs`): create the
index if missing, apply settings, write, wait, delete ids the docs no longer
have. Each record carries the commit time, so an older build does not
overwrite a newer one. Two syncs that overlap exactly can still leave the older
docs; the next deploy corrects that. Records that do not look whole are refused. A failed sync warns
in the build log (`[docs-search] warning: ...`) and never fails the build.
Pull requests and local builds skip it.

To sync by hand, start the workflow by hand. Without it, make a branch admin key
on the project for the run, then delete it (GitHub's copy cannot be read back):

```sh
VURA_DOCS_ADMIN_KEY=<branch admin key> DOCS_SEARCH_SYNC=1 node build.mjs
```
