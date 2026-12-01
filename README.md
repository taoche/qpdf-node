# qpdf-node

Extract, merge and split PDF pages from Node.js, on top of [qpdf](https://github.com/qpdf/qpdf)
(C++, Apache-2.0). A C++ [N-API](https://nodejs.org/api/n-api.html) addon does the work on the libuv
thread pool: no `qpdf` executable is spawned. An experimental WebAssembly build for the browser
exists too (see [WebAssembly](#webassembly)).

## Install

```sh
npm install qpdf-node
```

That is the only package you install. `qpdf-node` lists one platform package per supported system in
`optionalDependencies`, each marked with `os`, `cpu` and (on Linux) `libc`, so npm, pnpm and yarn
download only the one that matches your machine. The platform packages hold the native addon and have
no API, so do not depend on them directly. There are no install scripts and no download at install
time.

Install without optional dependencies (`--omit=optional`, `--no-optional`) or copy `node_modules`
between platforms, and the platform package is missing: the loader then fails with an error that
names the missing package. Reinstall on the target machine. Requires Node.js 20 or newer.

## Supported platforms

| OS / CPU             | Platform package                   | Notes                                                                  |
| -------------------- | ---------------------------------- | ---------------------------------------------------------------------- |
| macOS, Apple silicon | `qpdf-node-darwin-arm64`           | macOS 12 or newer.                                                     |
| macOS, Intel         | `qpdf-node-darwin-x64`             | macOS 12 or newer.                                                     |
| Linux x64, glibc     | `qpdf-node-linux-x64-gnu`          | glibc 2.35 or newer.                                                   |
| Linux arm64, glibc   | `qpdf-node-linux-arm64-gnu`        | glibc 2.35 or newer.                                                   |
| Windows x64          | `@taoche/qpdf-node-win32-x64-msvc` | Needs the Microsoft VC++ runtime. Published under the `@taoche` scope. |

On Windows, paths with characters outside the system code page are untested.

Not supported: musl Linux (Alpine), 32-bit systems, Windows arm64, FreeBSD. The loader reports these
as unsupported; build from source there.

## Quick start

```ts
import { assemble, openPdf, split, qpdfVersion, QpdfError } from "qpdf-node";

// Every operation is "pages from sources, in order": extract, merge, reorder, repeat.
const subset = await assemble({ parts: [{ source: pdfBytes, pages: "3,1,4-z" }] });
const book = await assemble({ parts: [coverBytes, { source: bodyBytes, pages: "2-z" }] });

// Big files by path: read lazily, written atomically.
await assemble({
  parts: [{ source: { path: "cover.pdf" } }, { source: { path: "body.pdf" }, pages: "2-z" }],
  output: "out/book.pdf",
});

// Parse once, take pages many times, and mix the document into other assemblies.
const pdf = await openPdf(bytes);
try {
  console.log(pdf.pageCount);
  const first = await assemble({ parts: [{ source: pdf, pages: "1" }] });
  const mixed = await assemble({ parts: [{ source: pdf, pages: "2-3" }, otherBytes] });
} finally {
  await pdf.close();
}

// One piece per page (or per N pages), with zero-padded labels for file names.
for (const chunk of await split(pdfBytes, { pagesPerFile: 10 })) {
  // chunk.label, chunk.first, chunk.last, chunk.bytes
}

try {
  await assemble({ parts: [aBytes, { source: bBytes, pages: "99" }] });
} catch (error) {
  if (error instanceof QpdfError) {
    // error.code, error.field ("pages"), error.partIndex (1), error.page (99), error.pageCount
  }
}
qpdfVersion(); // "12.4.2"
```

Every function returns a promise and runs its PDF work off the event loop. Paths are strings inside
`{ path }`; relative paths are relative to the process working directory. Output directories must
already exist.

## API

### `assemble(options): Promise<Uint8Array | void>`

Builds one unencrypted PDF from the pages of one or more sources, in the order given. It returns the
bytes, or writes them to `output` and resolves with nothing.

| Option   | Type                    | Description                                                                                                                                                      |
| -------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parts`  | `Array<Source \| Part>` | Output order. At least one. A bare source means all of its pages; `{ source, pages? }` selects pages.                                                            |
| `output` | `string?`               | Write the PDF here: a temporary file beside it, then a rename, so readers never see a partial file. An existing file is replaced. Omit to get the bytes instead. |

A **source** is `Uint8Array` (a `Buffer` is one), `{ bytes, password? }`, `{ path, password? }`
(read lazily by qpdf, so large files stay out of memory), or a `Pdf` from `openPdf` (reused without
parsing it again). Bytes are copied before the call returns. A source given twice in one call
(the same `Uint8Array`, or the same path) is parsed once.

`pages` selects pages of one source, in output order:

| Expression | Selects                               |
| ---------- | ------------------------------------- |
| `5`        | page 5                                |
| `1-3`      | pages 1, 2, 3                         |
| `4-z`      | page 4 through the last page          |
| `z`, `r1`  | the last page                         |
| `r10-r1`   | the last ten pages, in document order |
| `7-3,1,r1` | pages 7 down to 3, then 1, then last  |

Pages are 1-based, `z` is the last page, `rN` is the Nth page from the end, `A-B` with `B` before `A`
runs backwards, and commas join parts in the order written. Whitespace is not allowed. A page may be
listed more than once (the second use is a shallow copy). Bad syntax rejects with `INVALID_ARGUMENT`;
a page beyond the document rejects with `OPERATION_FAILED` and is never clamped. A source that
contributes no pages (a PDF with none) is skipped; if nothing contributes a page the call rejects.

`output` must not be a file a part was opened from, including through an opened `Pdf`
(`INVALID_ARGUMENT`, `field: "output"`). A failed assembly writes nothing and leaves no temporary file.

What it copies: the selected pages with everything they reference (content, fonts, images,
annotations), resources and sizes a page inherits from the page tree pushed onto the page, and the
highest PDF version among the sources. Streams are copied exactly as stored (no decoding, no
recompression). Links that point at pages that were not selected are left dangling (null), they do
not drag those pages in. Interactive form fields, outlines and named destinations are not
restructured; a digital signature survives as data but is no longer valid on a subset. The output is
deterministic: the same parts give the same bytes.

Assemblies that use one `Pdf` run one after another: qpdf's objects are not thread-safe, and copied
streams are read lazily from the source while the output is written. Different documents run in
parallel.

### `openPdf(input): Promise<Pdf>`

`input` is a non-empty `Uint8Array`, `{ bytes, password? }` or `{ path, password? }`. The document is
parsed **once** and stays in memory inside the handle. Nothing is written to disk. Changing bytes
after `openPdf` resolves has no effect; a `{ path }` file must not change until the handle is closed.

| Member           | Description                                                                                                                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pageCount`      | Number of pages, counted by walking the page tree (not by trusting `/Count`).                                                                                                                                                                        |
| `extract(pages)` | Shorthand for `assemble({ parts: [{ source: pdf, pages }] })`. `pages` is a range string, or an array of **distinct** integers from 1 to `pageCount` (the array form keeps its pre-0.3 strictness).                                                  |
| `close()`        | Idempotent. Assemblies already started still complete; later use rejects with `INVALID_ARGUMENT`. Releases the parsed document. A handle that is garbage collected without `close()` is released too, but possibly late, so close it in a `finally`. |

Encrypted inputs open with `password`; inputs that open with the empty user password need none. The
output is always unencrypted. A damaged PDF is repaired when qpdf can, silently; otherwise `openPdf`
rejects with `OPERATION_FAILED`.

### `split(source, options?): Promise<Chunk[]>`

Cuts a PDF into one piece per page, or per `pagesPerFile` pages (an integer from 1 to 4294967295,
default 1), and returns them in memory. `source` is any `assemble` source; the document is parsed
once. A `Chunk` is `{ index, first, last, label, bytes }`: `first` and `last` are the original page
numbers it holds, and `label` is zero-padded text for file names so pieces sort in page order. With
one page per piece it is the original page number padded to the width of the last page number
(`07` in a 12-page file); otherwise the piece number padded to the width of the piece count. To write
files instead of holding every piece in memory, loop over `planSplit(pageCount, pagesPerFile)` and
call `assemble` with `output`.

### Deprecated functions

`merge`, `mergeBytes`, `splitPages` and `pageCount` still work, as thin wrappers over `assemble` and
`openPdf`, and will be removed in 0.4.

| Instead of                                           | Use                                                                                 |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `merge({ inputs, output, password })`                | `assemble({ parts, output })`, with `{ path, password }` sources                    |
| `mergeBytes({ inputs })`                             | `assemble({ parts })`                                                               |
| `splitPages({ input, outputPattern, pagesPerFile })` | `split(...)`, or `planSplit` plus `assemble({ output })` to write files             |
| `pageCount({ input, password })`                     | `(await openPdf({ path: input, password })).pageCount`, then `close()`              |
| `pdf.extract([3, 1, 2])`                             | `assemble({ parts: [{ source: pdf, pages: "3,1,2" }] })`; repeats are allowed there |

### Errors

Every promise rejects with `QpdfError`, which has a `code` and, for native failures, a `cause`:

- `INVALID_ARGUMENT`: the request was rejected before any output was written (wrong type, empty
  input, no parts, bad page range syntax or page 0, `output` equal to an input, use after `close()`).
- `OPERATION_FAILED`: qpdf could not do the work (missing or unreadable input, not a PDF, page out of
  bounds, wrong password, unwritable output directory). Messages name the operation and the paths
  involved; passwords are never put in messages.

When a failure has a place, the error says where without parsing the message:

| Property    | Meaning                                                                                |
| ----------- | -------------------------------------------------------------------------------------- |
| `field`     | `"parts"`, `"source"`, `"pages"` or `"output"`: which part of the request is at fault. |
| `partIndex` | Index into `parts` that the failure is about.                                          |
| `path`      | A file involved: the source that could not be read, or the output.                     |
| `page`      | For an out-of-bounds page: the page that was asked for.                                |
| `pageCount` | For an out-of-bounds page: how many pages the document has.                            |

Option objects are validated at run time, so untyped JavaScript gets the same errors. No C++
exception ever reaches JavaScript: the core converts everything qpdf throws into one error type at
its boundary, and the bindings turn that into a rejected promise (Node) or a JavaScript `Error`
with the same properties (WebAssembly).

## Behavior and limitations

- Outputs are always unencrypted, even when the input was encrypted (qpdf decrypts on load).
- No linearization and no output encryption.
- Output is deterministic (qpdf's deterministic `/ID`), written with streams preserved and a newline
  before `endstream`.
- qpdf repairs damaged cross-reference data when it can. Its warnings are discarded.
- Inputs are read lazily from disk by qpdf (not memory-mapped by this package): do not modify an input
  file while an operation on it runs.
- Every output file is written atomically.
- One libuv thread-pool thread is used per call (`UV_THREADPOOL_SIZE`, default 4).
- Not covered by tests: encrypted inputs and passwords (needs an encrypted fixture), and very large
  files.

## WebAssembly

An experimental Emscripten/embind build of the same C++ core exists for use in a Web Worker. It is
**not published to npm** and has only been smoke-tested under Node.js, not in a browser. Its API is
synchronous and in memory (no file-system operations). See
[docs/webassembly.md](https://github.com/taoche/qpdf-node/blob/main/docs/webassembly.md).

## Contributing and maintainers

Building from source, tests, repository layout and how releases are cut are documented in
[docs/development.md](https://github.com/taoche/qpdf-node/blob/main/docs/development.md). Release
notes for each version are on the [GitHub releases](https://github.com/taoche/qpdf-node/releases) page.

## License

The source in this repository is under the [MIT License](LICENSE). The compiled addon and
WebAssembly module statically link [qpdf](https://github.com/qpdf/qpdf) (Apache License 2.0), zlib,
and libjpeg-turbo; their licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The
package is licensed `MIT AND Apache-2.0` as a whole. This project is not affiliated with the qpdf
authors.
