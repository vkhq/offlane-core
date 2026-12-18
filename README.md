# Offlane Core

The background process behind [Offlane](https://github.com/vkhq/offlane-app): its tools, jobs and data, served to the app and other clients on this Mac. Licensed under the [GNU General Public License v3.0 or later](LICENSE).

The app uses it only as the `offlane-core` package, from the tarball attached to each release.

## Build from source

You need [Node.js](https://nodejs.org) 22 or later and npm. The pre-commit check uses [gitleaks](https://github.com/gitleaks/gitleaks#installing): when it isn't installed, the check fetches a pinned release into `~/.cache/gitleaks` and checks its hash first (Linux on x64 or arm64, and Macs with Apple silicon).

```sh
git clone https://github.com/vkhq/offlane-core.git
cd offlane-core
npm install
npm test
```

| Command                                | What it does                                                  |
| -------------------------------------- | ------------------------------------------------------------- |
| `npm run typecheck`                    | Checks the types                                              |
| `npm run lint`                         | Lints and checks the formatting (`npm run lint:fix` to fix)   |
| `npm test`                             | Runs the unit tests, under plain Node                         |
| `npm run build`                        | Bundles the core into `dist/`                                 |
| `npm run new-tool -- video loop-video` | Starts a tool: its manifest, options and handler              |
| `npm run catalog`                      | Lists the tools again after one is added, moved or removed    |
| `npm run secrets`                      | Looks for secrets in the files (`secrets:history` in history) |

## Layout

| Folder    | What it holds                                                                                  |
| --------- | ---------------------------------------------------------------------------------------------- |
| `shared/` | Types, the wire, scopes and errors, also loaded by the app's pages: no Electron, Node or React |
| `tools/`  | Each tool's manifest, options and handler; a tool imports only its own folder                  |
| `src/`    | The core; only `src/electron/` imports Electron, so the rest is tested under plain Node        |
| `native/` | The Mac's native parts, built by the release workflow on macOS                                 |
| `tests/`  | Unit tests                                                                                     |

## Releases

A tag such as `v1.4.0` runs the checks, builds the native parts on macOS for Apple silicon and Intel, builds `dist/`, and attaches `offlane-core-1.4.0.tgz` and its SHA-256 to the GitHub release. The tag must match the version in `package.json`. The native parts are unsigned; the app signs them when it is packaged.
