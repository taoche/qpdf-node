# Development

## Building from source

Developed and verified on macOS arm64 (Apple Clang 21, CMake 3.29.5, Node 24.14). Linux and Windows
builds are done by the release workflow (see [Releasing](#releasing)).

Requirements: Node.js 20 or newer, [pnpm](https://pnpm.io) 10, [CMake](https://cmake.org) 3.20 or
newer, a C++20 compiler, and network access at configure time
(CMake fetches the pinned sources below; for offline builds pass
`-DFETCHCONTENT_SOURCE_DIR_QPDF=<dir>` and `-DFETCHCONTENT_SOURCE_DIR_ZLIB=<dir>` pointing at
checkouts of the pinned commits; libjpeg-turbo is fetched by a nested build and has no such override).

```sh
pnpm install
pnpm build          # native addon (cmake-js, Release) + TypeScript -> packages/node/dist
pnpm test           # Node tests against the built addon
pnpm check          # prettier --check, tsc --noEmit
pnpm format         # prettier --write
```

`pnpm --filter qpdf-node build:native:debug` builds an unoptimized addon. The addon is written to
`packages/node/build/Release/qpdf_node.node`; the first build compiles qpdf and takes a few minutes.
It only links the system C++ runtime and libc.

### Pinned dependencies

All are fetched by CMake (`cmake/ThirdParty.cmake`) at a full commit hash, so a moved tag cannot
change a build:

| Dependency    | Version | Commit                                     |
| ------------- | ------- | ------------------------------------------ |
| qpdf          | 12.4.2  | `4eba95899886e851cc41d76886483b347612f2a8` |
| zlib          | 1.3.1   | `51b7f2abdade71cd9bb0e7a373ef2610ec6f9daf` |
| libjpeg-turbo | 3.1.4.1 | `9217719d3a58633923b096af4c1d50d304768a64` |

qpdf is built with its own crypto code (no OpenSSL or GnuTLS) and with zlib and libjpeg-turbo built
from the sources above rather than found on the system, so native and WebAssembly builds link the
same versions. To bump qpdf, change the commit and version comment in `cmake/ThirdParty.cmake`, then
rebuild, rerun the tests, and regenerate the notices (`node scripts/generate-third-party-notices.mjs`).

The WebAssembly build is described in [webassembly.md](webassembly.md).

## Tests

The tests build their small PDFs in memory; when a `qpdf` executable is on `PATH`, tests also
run `qpdf --check` on outputs (not required). Not covered by tests: encrypted inputs and passwords
(needs an encrypted fixture), and very large files.

## Repository layout

```
CMakeLists.txt             Root build: pinned dependencies, core, and the addon / WebAssembly targets
cmake/ThirdParty.cmake     Pinned qpdf, zlib, libjpeg-turbo
native/core/               Shared C++ core (no Node or Emscripten dependency)
  pdf_core.hh              Public core API: Document, Part, assemble, PageRange, Error (with field and part)
  document.cc              qpdf-backed open (bytes or file) and assemble (bytes or atomic file), exception boundary
  page_range.cc            Page range parser and resolver
native/node/               N-API addon (node-addon-api): addon.cc, CMakeLists.txt
native/wasm/               Emscripten module: wasm_bindings.cc, qpdf-worker.mjs, smoke-test.mjs
packages/node/             The "qpdf-node" TypeScript wrapper (assemble.ts is the public interface, compat.ts the
                           deprecated pre-0.3 functions; src/native-loader.ts finds the addon) and tests
scripts/                   generate-third-party-notices.mjs; release scripts (release-lib, stage-addon,
                           package-platform, package-root, smoke-test-packages, verify-release,
                           publish-packages)
.github/workflows/         release.yml: build the five addons, stage, test and publish six packages
```

## Addon loading order

At load time the addon is looked up in this order:

1. `build/Release/qpdf_node.node` inside the package directory: a source checkout after
   `pnpm run build:native`. Published packages do not contain it.
2. The platform package for the running Node.js (`qpdf-node-<platform>-<arch>[-abi]`).

A file that exists but fails to load is reported as is, and an unsupported platform gets an error
that lists the supported packages.

## Releasing

A release is six packages at one version: the root `qpdf-node` (JavaScript only) and five platform
packages that each hold one addon, `qpdf-node-darwin-arm64`, `qpdf-node-darwin-x64`,
`qpdf-node-linux-x64-gnu`, `qpdf-node-linux-arm64-gnu` and `@taoche/qpdf-node-win32-x64-msvc`. The
Windows package is scoped because npm rejects the unscoped name (HTTP 403, "Package name triggered
spam detection").

1. Bump `version` in `packages/node/package.json` **and** `project(... VERSION ...)` in
   `CMakeLists.txt`; `pnpm verify:release` checks that they agree with the platform table, the tag and
   the workflow.
2. Run the workflow by hand on the branch (`gh workflow run release.yml --ref <branch>`). It builds
   and smoke-tests every platform and ends with `npm publish --dry-run`, which does not skip a version
   that is already on the registry, so it fails on a package that was published by hand.
3. Merge, then push the tag `vX.Y.Z`. `release.yml` builds, tests, publishes the platform packages,
   then `qpdf-node`, and finally creates the GitHub release from `scripts/release-notes.mjs`: the
   install line, the published packages and the commits since the previous tag. A version with a
   prerelease suffix (`0.4.0-rc.1`) is published under the `next` dist-tag and marked as a
   prerelease.

Never move or re-push a tag that has run: if a release fails before anything is published, fix it and
cut the next patch version. If a publish fails part-way, re-run only the failed job
(`gh run rerun <run-id> --failed`); versions already on the registry are skipped. The registry can take
a few minutes to list a new version, so `npm view` may answer 404 right after a green run.

Packages publish through npm trusted publishing (owner `taoche`, repository `qpdf-node`, workflow
`release.yml`, no environment); no token is stored. A package without a trusted publisher fails with
`ENEEDAUTH` while the others in the same run publish. A trusted publisher can only be added to a
package that exists, so the first version of any new package name is published by hand
(`gh run download <dry-run-id> -n npm-packages`, then `npm publish <dir> --access public`), and the
trusted publisher is added before CI publishes it again.

The `test-artifacts` matrix in `release.yml` names each platform package's staged directory
(`package:`); a platform whose package is not called `qpdf-node-<target>` needs its entry there as well
as in `scripts/release-lib.mjs`.
