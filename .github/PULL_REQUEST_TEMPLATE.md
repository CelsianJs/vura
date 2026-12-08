## Summary

- What changed and why:

## Verification

List exact commands run and their results:

- [ ] `pnpm lint`
- [ ] `pnpm build`
- [ ] `pnpm test`
- [ ] `pnpm package:size` (required if package source or files changed)
- [ ] `pnpm test:selfhost-audit` (required if build output, runtime, or bundling changed)

## Checklist

- [ ] Changes follow [CONTRIBUTING.md](./CONTRIBUTING.md) and [GOVERNANCE.md](./GOVERNANCE.md) (no feature moved behind managed-only gating).
- [ ] New or changed behavior includes tests that fail without the change.
- [ ] CLI flags updated in command parser, `packages/cli/src/usage.ts`, and `docs-site/pages/reference/cli.md` (if applicable).
- [ ] Public claims or size/LOC ledgers updated with measured numbers (if applicable).
