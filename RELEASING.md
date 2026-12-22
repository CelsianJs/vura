# Releasing Vura

Tag pushes verify the candidate; they do **not** publish. After verification,
dispatch `release.yml` from `main` with the exact tag and full commit ID:

```sh
gh workflow run release.yml --repo CelsianJs/vura --ref main \
  -f release_tag=vX.Y.Z -f release_commit=FULL_IMMUTABLE_COMMIT
```

## Trusted publication

Configure each of the nine existing npm packages for GitHub Actions,
organization `CelsianJs`, repository `vura`, workflow `release.yml`, environment
`npm-vura`. Allow publishing only, not independent dist-tag management. Limit
that GitHub environment to the `main` branch, not tags or PR branches. See
[npm's trusted publishing guide](https://docs.npmjs.com/trusted-publishers/).
Never print or copy a personal npm credential into the workflow.

Only the protected publish job has `id-token: write`. Tests, builds, the clean
release gate and the packing step run without this permission. The publisher
installs no project dependencies. It checks the tag, ancestry, allowed
tooling-only differences, nine names, versions, repository metadata and
checksums from the packing job before uploading. It checks npm's OIDC exchange
for each package, discards each response and lets the npm CLI obtain its own
short-lived authorization for publication with provenance. An exchange does
not prove direct-publish permission: verify the package settings separately.
A missing or denied exchange stops the batch. Registry uploads are not atomic.

The local `--dry-run` and `pnpm release:check` never publish. The account-based
publisher, if used separately outside CI, still checks `npm whoami` and
package-specific collaborator rights before upload. These account checks
cannot establish trusted-publisher permissions. A first publication requires
separate review and is not supported by the nine-package workflow.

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

- [ ] Push `vX.Y.Z`, verify the tag, dispatch `release.yml` on main and confirm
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

Do not move the immutable tag. If **none** of the nine packages have been
uploaded, review and merge the tooling fix. Rehearse without publishing:

```sh
gh workflow run publish-recovery.yml --repo CelsianJs/vura --ref main \
  -f release_tag=vX.Y.Z -f release_commit=FULL_IMMUTABLE_COMMIT
```

Publish with the same `release.yml` dispatch described above. The payload
checker allows only the enumerated release tooling, tests and documentation
to differ from the tag; changing a package, lockfile or publish list blocks
recovery. Record the tag, payload commit and tooling commit. If some versions
already exist, stop and inventory the registry. Do not overwrite a version
or run a competing publisher.

### Publishing under `next`, then moving `latest`

Dispatch `release.yml` from main with `-f dist_tag=next` to publish under the
`next` tag. Without an input, the job uses the `NPM_DIST_TAG` repository
variable or defaults to `latest`. Confirm the tags for each package. Do not
change the default for a single release.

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
