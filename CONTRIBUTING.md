# Contributing

Thanks for your interest in Offlane.

Outside contributions will require signing the Offlane Contributor License Agreement. Until it is published, external pull requests are welcome for discussion but will not be merged.

- Individuals: [CLA.md](CLA.md)
- Contributors whose employer owns their work: [CLA-corporate.md](CLA-corporate.md)

Offlane is licensed under the [GNU General Public License v3.0 or later](LICENSE). Offlane stays available under the GPL-3.0-or-later whatever else is added.

## Before you open a pull request

- `npm install` also turns on a pre-commit check that stops commits containing secrets. It uses [gitleaks](https://github.com/gitleaks/gitleaks#installing), and fetches a pinned, checked copy when it isn't installed.
- Run `npm run typecheck`, `npm run lint` and `npm test`, and make sure they pass.

<!-- REUSE-IgnoreStart -->

- Start new source files with `// SPDX-License-Identifier: GPL-3.0-or-later`.

<!-- REUSE-IgnoreEnd -->

- Don't add toolkit binaries, models or signing keys. Toolkits are built and published from [offlane-toolkits](https://github.com/vkhq/offlane-toolkits).
