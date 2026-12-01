# Releasing

> **Status: 0.3.0 is the latest release.** All six packages are published by CI with npm trusted
> publishing and provenance. The Windows package is `@taoche/qpdf-node-win32-x64-msvc`, because npm
> rejects the unscoped name `qpdf-node-win32-x64-msvc` ("Package name triggered spam detection").

Six packages, all at the same version: the five platform packages of the
[table below](#platform-runners) and the root `qpdf-node`. The root lists every platform package in
`optionalDependencies` at that exact version; npm installs only the one whose `os`, `cpu` and `libc`
fields match the machine. The root contains no binary, and each platform package contains one
`qpdf_node.node`, `LICENSE` and `THIRD_PARTY_NOTICES.md` (qpdf's Apache-2.0 license and notices).

The workspace manifest `packages/node/package.json` is `private` and does not list the platform
packages (they are not on the registry before a release, so `pnpm install --frozen-lockfile` could not
resolve them). Published packages are instead staged by checked-in scripts into `build/npm/`:

| Command                                                     | What it does                                                                                                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm verify:release [--tag vX.Y.Z]`                        | Checks that package version, `CMakeLists.txt` version, the tag, the repository URL, the root scripts and the workflow's runner list agree.                                     |
| `pnpm stage:addon [--target T] [--addon F] [--out D]`       | Copies a built addon to `D/qpdf_node.<T>.node` (the CI artifact name; defaults: this machine, built addon, `build/addons`).                                                    |
| `pnpm package:platform --all --addons D [--out build/npm]`  | Stages all five `qpdf-node-<T>` packages from `D/qpdf_node.<T>.node`; fails if one is missing. `--target T [--addon F]` stages one.                                            |
| `pnpm --filter qpdf-node run build:ts && pnpm package:root` | Stages `qpdf-node` (compiled JS, declarations, license files, `optionalDependencies`). It contains no binary.                                                                  |
| `pnpm smoke:packages --root DIR --platform DIR`             | Packs the root and one platform package, installs both into an empty project with no `build/`, runs a PDF operation and checks the addon was loaded from the platform package. |
| `pnpm publish:packages [--dir build/npm] [--dry-run]`       | Publishes the five platform packages first and `qpdf-node` last; skips versions already on the registry.                                                                       |

To cut a release: bump `version` in `packages/node/package.json` **and** `project(... VERSION ...)` in
`CMakeLists.txt`, run the workflow by hand on the branch (a dry run, below), merge, then push the
tag `vX.Y.Z`. Never move or re-push a tag that has run: if the release fails before anything is
published, fix it and cut the next patch version. The workflow `release.yml` then:

1. `prepare`: `pnpm check` and `verify:release`.
2. `build-native` (one job per platform, in parallel): `pnpm build`, `pnpm test` against the built
   addon, then uploads the addon as `qpdf_node.<target>.node` (artifact `addon-<target>`).
3. `package`: downloads all five addons, builds the TypeScript and stages the five platform packages
   and the root package (artifact `npm-packages`).
4. `test-artifacts` (per platform, Node.js 20): downloads the packages, packs the root and that
   platform's package, installs both into an empty project and runs `smoke:packages`. This proves the
   package layout and the loader on each supported runner, not just the build.
5. `publish`: publishes the five platform packages, then `qpdf-node`. A failure in any earlier job
   stops the release before anything is published. If a publish fails part-way, fix the cause and
   re-run only the failed job (`gh run rerun <run-id> --failed`): versions already published are
   skipped. Versions with a prerelease suffix (`0.3.0-rc.1`) are published under the `next`
   dist-tag. The registry can take a few minutes to list a new version, so `npm view` may answer
   404 right after a green run.
6. `wasm-build` runs independently (see [webassembly.md](webassembly.md)); it is not part of
   the npm packages.

Running the workflow by hand (Actions, "Run workflow" or `gh workflow run release.yml --ref <branch>`)
does steps 1-4 and `npm publish --dry-run` of all six packages. It publishes nothing and needs no
npm credentials. Its dry run does not skip versions already on the registry, so it fails on a package
whose version was published by hand (see below); that failure is expected and comes after every
build and smoke test has passed.

The `test-artifacts` matrix carries the staged directory of each platform package (`package:`). The
Windows package lives under `build/npm/@taoche/`, so a new platform whose package name is not
`qpdf-node-<target>` needs its entry there as well as in `scripts/release-lib.mjs`.

The staged `repository`, `homepage` and `bugs` fields point at `taoche/qpdf-node`
(`QPDF_NODE_REPOSITORY_URL` or `GITHUB_REPOSITORY` overrides `repository`). npm provenance requires the
published `repository` to match the repository that runs the workflow.

## Platform runners

| Platform package                   | OS / CPU             | Built on GitHub runner | Notes                                       |
| ---------------------------------- | -------------------- | ---------------------- | ------------------------------------------- |
| `qpdf-node-darwin-arm64`           | macOS, Apple silicon | `macos-15`             | Locally built and tested. Minimum macOS 12. |
| `qpdf-node-darwin-x64`             | macOS, Intel         | `macos-15-intel`       | Minimum macOS 12.                           |
| `qpdf-node-linux-x64-gnu`          | Linux x64, glibc     | `ubuntu-22.04`         | glibc 2.35 or newer.                        |
| `qpdf-node-linux-arm64-gnu`        | Linux arm64, glibc   | `ubuntu-22.04-arm`     | glibc 2.35 or newer.                        |
| `@taoche/qpdf-node-win32-x64-msvc` | Windows x64          | `windows-2022`         | Needs the Microsoft VC++ runtime.           |

**Not supported:** musl Linux (Alpine), 32-bit systems, Windows arm64, FreeBSD. The loader reports
these as unsupported (musl is detected and is not mistaken for glibc); build from source there.
Every target is built, tested and smoke-tested on its own runner by each release run. On Windows,
paths with characters outside the system code page are untested (path handling in `native/core/document.cc` uses `std::filesystem` with
narrow strings).

## Package sizes

Measured on the darwin-arm64 package; the other four are expected to be similar since they are built
from the same sources, but have not been measured:

| Package                    | Compressed   | Unpacked     |
| -------------------------- | ------------ | ------------ |
| `qpdf-node` (root)         | about 31 kB  | about 94 kB  |
| one platform package       | about 1.0 MB | about 2.6 MB |
| what `npm install` fetches | about 1.0 MB | about 2.7 MB |

The exact sizes are printed by `npm pack` and by `pnpm smoke:packages`.

## What is validated where

Every release run (and every manual dry run) builds each addon on its platform runner, runs `pnpm test`
against it, then installs the staged root and platform tarballs into an empty project on that runner
and runs a PDF operation (`smoke:packages`). The `wasm-build` job builds the WebAssembly module and
runs its smoke test under Node.js.

**Not validated anywhere:** the WebAssembly module in a browser or Web Worker (`qpdf-worker.mjs` has
never been run), encrypted inputs and passwords (no encrypted fixture), and very large files.

Locally on macOS arm64 you can run the same steps: `pnpm install --frozen-lockfile`, `pnpm check`,
`pnpm build`, `pnpm test`, `verify:release`, `stage:addon`, `package:platform --all`, `package:root`,
`publish:packages --dry-run` and `smoke:packages`. Building other platforms locally was tried and
abandoned (cmake-js could not find a C++ compiler toolset in an `ubuntu:22.04` container with only
`g++-12`); CI is the way to build them.

## npm credentials

All six packages publish through **npm trusted publishing**: no token is stored. In each package's
settings on npmjs.com there is a GitHub Actions trusted publisher with owner `taoche`, repository
`qpdf-node`, workflow file `release.yml` and no environment. The publish job has `id-token: write`
and runs Node.js 24 (npm 11.5.1 or newer, as trusted publishing requires); the scripts pass
`--provenance` on tag pushes. A package whose trusted publisher is missing or misspelled fails with
`ENEEDAUTH`, even though the other packages in the same run published. Check each package's settings
before blaming the workflow.

**A new package name cannot be published by CI.** A trusted publisher can only be added to a package
that already exists, so the first version of any new package name is published by hand:

```sh
npm login
gh run download <dry-run-id> --repo taoche/qpdf-node -n npm-packages -D /tmp/qpdf-stage
npm publish "/tmp/qpdf-stage/<package directory>" --access public
```

Then add the trusted publisher, and let CI publish every later version. Scoped names need
`--access public`. Wait for `npm view <name>@<version>` to answer before tagging, because the publish
script skips a version only once the registry lists it.

npm may refuse a new unscoped name outright (HTTP 403, "Package name triggered spam detection", or a
bare 404 on the `PUT`). That is a property of the name, not of the version or the account: the hand publishes of
`qpdf-node-win32-x64-msvc` 0.2.1 and 0.2.3 were both refused, while the same package under the
account's scope (`@taoche/...`) published normally.

The workflow does not create a GitHub release and uses no other secrets. `NPM_TOKEN` is not used.

## Release history notes

- **`qpdf-node@0.2.0`** was published as one self-contained package that bundled all five addons
  (roughly 17 MB unpacked and 6-7 MB compressed, an estimate from five addons of about 3 MB each) and had no `optionalDependencies`. It stays on npm
  unchanged: npm versions are immutable.
- **`qpdf-node@0.2.1` and later** use the layout above: a JavaScript-only root package plus one small
  platform package per system. Installing is smaller and faster. `0.2.1` lists
  `qpdf-node-win32-x64-msvc`, which never existed, so npm skips it: Windows had no addon before 0.2.4.
- **0.2.2 and 0.2.3 are incomplete.** 0.2.2 exists only for the four darwin and linux platform
  packages, and 0.2.3 only for `@taoche/qpdf-node-win32-x64-msvc` (published by hand). Neither has a
  root package. **0.2.4** is the first version where all six packages exist.
- **0.3.0** replaces the operation-per-function interface with `assemble` (see the README). `merge`,
  `mergeBytes`, `splitPages`, `pageCount` and `pdf.extract([...])` remain as deprecated wrappers and
  are removed in 0.4.

## Changes from pdq-node

- The package is now `qpdf-node` and the error class `QpdfError` (codes unchanged). The Rust
  workspace, napi-rs, and the pdq crate are gone; the Artistic-2.0 license text went with pdq.
- `openPdf` no longer uses temporary files: it keeps one parsed in-memory qpdf document. Repeated
  pages in the array form of `extract` are still rejected (the earlier limitation); `assemble`
  allows them.
- `merge` page ranges are the same syntax, now parsed by this package (`native/core/page_range.cc`);
  `z` and `r1` both mean the last page. A page may now be repeated in a `merge` range.
- Streams are no longer re-encoded differently from the source; output bytes differ from pdq's.
- Damaged-file repair is qpdf's, and its warnings are silent instead of printed to stderr.
- `splitPages` is sequential and per-file atomic.
- Output `merge` of an input with no pages is skipped; if nothing remains it rejects with
  `OPERATION_FAILED`.
