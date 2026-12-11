# Releasing Vura

Releases are tag-driven (`v*`) through `.github/workflows/release.yml`
(verify matrix → publish → registry smoke) on GitHub-hosted runners, like CI,
docs, security and self-host checks. Depot CI is no longer used: the two
publishers moved back from `.depot/workflows/` on 2026-10-25. The release
publisher explicitly enables npm provenance; `publish-recovery.yml` does not.
Dispatching `release.yml` against the release tag is the manual fallback. Do not
run two publishers concurrently. Use the repository's `NPM_TOKEN` secret and
verify its publish authority through the release tooling rather than assuming a
token type or expiry policy.

> **Token hygiene:** rotate the npm token if it has ever appeared in a
> chat transcript, browser session, or screenshot — even in a private
> context. A leaked publish token can authorize malicious new releases or
> other package changes within its permissions. Never print token values in
> release evidence, commands, or screenshots.

Before any upload, the publisher resolves the npm identity once and then runs
`npm access list collaborators <package> <username> --json` for every planned
package. The package-specific collaborator map must show that identity as
`read-write` for each package, including unscoped `create-vura`. Empty,
malformed, missing, or read-only access fails the whole preflight before packing
or publishing; an organization's package list and the account-wide
`npm access list packages <username>` inventory are not sufficient evidence.
This checks package-level account access, not all granular-token restrictions or
package 2FA requirements. The registry still enforces those at publish time.

`pnpm release:check` and publisher `--dry-run` deliberately stay credential-free:
they check artifacts and the version plan, not live account access. The real
publisher performs the authenticated preflight before **any** upload, so an ACL
rejection cannot itself leave a partially uploaded batch. Mocked CLI regressions
verify that ordering and failure handling; they do not verify a live credential.
Keep npm credentials out of pull-request verification jobs.

A new package with no access entry requires a separately reviewed first
publication that establishes its exact name, scope and ownership. The batch
publisher deliberately does not infer permission to create a package from its
absence. Do not bypass the check or grant broader access just to make CI green.

## Release evidence and acceptance

Agents own reproducible verification and may check its boxes in the release PR
after inspecting the evidence. Humans are not asked to open CI pages, rerun
commands, check links, or certify factual claims an agent can verify.

Copy the unchecked template below into each release PR. Record the verified
commit, evidence links, limitations, and verifier; an old checked list is not
evidence for a new release. Missing evidence stays an **agent-owned open item**,
not a human approval request. Neither agents nor humans may check an item that
has not actually passed.

A tag may be pushed only after the pre-release evidence and any applicable
human-only acceptance items are complete. Publication is a separate final step;
do not check its box before publication succeeds. This policy does not grant
credentials, waive security findings, or authorize unrelated production changes.

### Agent-owned pre-release evidence

- [ ] `CI / verify (20)`, `CI / verify (22)`, `CI / verify (24)` and
      `CI / verify (26)`: lint, build, test, verify-publish (package size
      and audit run on the Node 22 job)
- [ ] `CI / selfhost-audit` — assertions A0–A12 (no-platform-gating)
- [ ] `Self-host guides / scaffold` + all six target jobs:
      `Self-host guides / node-vps`,
      `Self-host guides / docker`,
      `Self-host guides / fly`,
      `Self-host guides / railway`,
      `Self-host guides / cloudflare`,
      `Self-host guides / lambda`
- [ ] `Docs site / build` — docs build + link check + version badge matches;
      record exclusions rather than claiming untested external links passed
- [ ] `/smoke-audit` pass on the release candidate (scaffold from the packed
      tarballs, follow the docs as a new user, browser-check the docs site);
      report attached to the release PR, zero CRITICAL/HIGH findings open
- [ ] `CLAIMS.md` factually reviewed against the built docs and executable
      evidence; dated agent sign-off updated for this version with limitations
- [ ] vura.io deploy is live and serving the release version in the nav badge;
      verify the live response, not a cached search result
- [ ] Every package README's docs links resolve; check response status and
      destination content, and record missing anchors or misleading destinations
- [ ] `pnpm release:check` passes on a clean tree (will error if already
      published — that is the correct behavior; bump before tagging)
- [ ] `pnpm package:size` — no package over its limit in
      `scripts/package-size-limits.json`
- [ ] `CHANGELOG.md` entry matches the changes, dependencies, limitations, and
      upgrade requirements; agents verify this against source and tests

### Human-only acceptance — only where human judgment is needed

List concrete URLs, scenarios, and the decision needed, not a generic
"verify features work" gate. Agents still perform browser interaction, functional,
accessibility, and regression tests that they can execute. Human review covers
subjective visual/product fit, business acceptance of disclosed limitations, or
real-world scenarios requiring a person's unavailable access, hardware, or context.
If no such item applies, record that rationale instead of inventing a human gate.

- [ ] Applicable visual/product acceptance: describe the exact judgment here,
      or record why no human-only acceptance is needed for this release

Never check a human-only acceptance item on someone's behalf. A failed or missing
automated test is not a reason to transfer verification to the user.

### Agent-owned publication — after pre-release acceptance

- [ ] Tag `vX.Y.Z`, push, watch `release.yml`, and confirm
      `pnpm verify:registry` succeeds against all published packages;
      attach the workflow and registry evidence before checking this box

The registry smoke retries npm propagation lag itself, backing off up to 60s
between attempts for up to 15 minutes per install step
(`VURA_REGISTRY_INSTALL_DEADLINE_MS`).
If the publish job uploaded all packages but the post-publish registry smoke
still fails during npm propagation, do **not** rerun the publisher, move the tag, or
try to overwrite immutable npm packages. Wait for registry propagation, then
run the verification-only recovery workflow against the already-published
version:

```bash
gh workflow run verify-registry.yml --repo CelsianJs/vura --ref main -f version=X.Y.Z
```

The recovery workflow performs only registry consumer verification; it has
`contents: read`, no npm credentials, and no publish step.
Use a reviewed checker ref containing the workflow; older immutable release tags
may predate it. The version input pins the packages being tested independently
of the checker ref. Record both refs in the release evidence.

When the release commit changes, rerun affected checks and CI on the final commit.
Any reused evidence must identify its original commit and explain why the tested
inputs are unchanged. No silent carry-forward of checks from an older candidate.

### Repairing tooling after a tagged publisher fails before uploads

Do not move the immutable tag. When **none** of its package versions were
uploaded, reviewed publishing-tool fixes may use `publish-recovery.yml`.
It requires the existing stable tag and its exact commit, permits only a small
allowlist of tooling/documentation differences, verifies all package versions
match the tag, and runs the complete clean release gate before authenticated
publication. Package sources, manifests, lockfiles and the publish list cannot
change. Run only one publisher at a time.

```sh
gh workflow run publish-recovery.yml --repo CelsianJs/vura --ref main \
  -f release_tag=vX.Y.Z -f release_commit=FULL_IMMUTABLE_COMMIT
```

The dry-run gate rejects already-published versions, so this is not a partial-
upload or registry-propagation recovery path. Use verification-only recovery
after all uploads succeed. Record both the immutable payload commit and the
reviewed tooling/workflow commit in release evidence.

### Publishing under `next`, then moving `latest`

A release that `npm install` users must not get yet publishes under another
dist-tag, such as `next`, and moves `latest` later. Vura 0.12.0 does this: it
publishes under `next` before the Vura platform opens serverless to every
team, and moves to `latest` after.

Both publishers pass `NPM_DIST_TAG` to `scripts/publish-packages.mjs`. They
take it from the `dist_tag` input of a manual run, else the `NPM_DIST_TAG`
repository variable, else `latest`. A tag push has no inputs, so it reads the
repository variable.

1. Set the variable before pushing the tag:

   ```sh
   gh variable set NPM_DIST_TAG --repo CelsianJs/vura --body next
   ```

2. Push the tag. The publish plan in the job log names the dist-tag. A manual
   run of `release.yml` or `publish-recovery.yml` takes `-f dist_tag=next`
   instead.
3. Once the publish finishes, delete the variable, so the next release goes
   to `latest`:

   ```sh
   gh variable delete NPM_DIST_TAG --repo CelsianJs/vura
   ```

4. Confirm every package with `npm view <package> dist-tags`: `next` is the
   new version and `latest` the previous one.

This only works for packages already on npm. npm gives a package `latest` on
its first publication whatever the tag, and a first publication is a separate
reviewed step anyway (see above).

To move `latest` later, run `dist-tag.yml`:

```sh
gh workflow run dist-tag.yml --repo CelsianJs/vura --ref main -f version=X.Y.Z
```

It checks that every public package has the version, and moves nothing if
one does not. Then it runs `npm dist-tag add <package>@X.Y.Z latest` on each,
reads every package's dist-tags back, and fails naming any package whose tag
did not move. It never publishes, and a rerun skips packages already moved.
`-f tag=<tag>` moves another tag. `-f dry_run=true` prints the plan and the
current tags and changes nothing. The same dry run works locally without
credentials:

```sh
VURA_DIST_TAG_VERSION=X.Y.Z node scripts/move-dist-tag.mjs --dry-run
```

Record the workflow run and the final dist-tags in the release evidence.

---

## Docs site — vura.io

The framework docs live in `docs-site/` and deploy to **vura.io** via the
Vercel project `zvn-dev/vura`. The root `vercel.json` governs the build:

```json
{
  "buildCommand": "npm --prefix docs-site install && npm --prefix docs-site run build",
  "outputDirectory": "docs-site/dist",
  "trailingSlash": true
}
```

The `Docs site` CI workflow (`.github/workflows/docs-site.yml`) runs on every
PR and push that touches `docs-site/**` or `packages/core/package.json`. It
builds the site, checks for broken links (skipping external GitHub URLs whose
target paths only exist post-merge), and asserts that the version badge in
`dist/index.html` matches `packages/core/package.json`.

Preview deployments fire automatically on every PR via the Vercel GitHub
integration — the "Vercel" check in each PR links to the preview URL.

For more detail see `docs-site/DEPLOY.md`.
