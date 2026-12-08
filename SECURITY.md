# Security Policy

Please report security issues privately. Do not open public issues for vulnerabilities.

## Supported versions

| Version | Security fixes |
|---|---|
| The latest published minor release of each `@celsian/vura-*` package and `create-vura` | Yes |
| Earlier minor releases | No: upgrade to the latest |

Vura is before 1.0, so a fix ships as a new patch or minor release of the current line, not as a backport. The packages are versioned together: upgrade all of them at once, as the [changelog](CHANGELOG.md) describes.

Node.js: the versions in each package's `engines` field (`>=20`). CI tests Node 20, 22, 24 and 26. Node 20 is past its end of life upstream, so prefer an LTS line that still gets Node.js security releases.

## Reporting

Use GitHub Security Advisories for this repository:

https://github.com/CelsianJs/vura/security/advisories/new

Include:

- affected package and version,
- reproduction steps or proof of concept,
- expected impact,
- any known mitigations.

We aim to acknowledge new reports within 3 business days, provide an initial triage update within 7 business days, and coordinate fix and disclosure timing through the private advisory thread.
