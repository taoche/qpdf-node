import { QpdfError, toQpdfError, type QpdfErrorField } from "./errors";
import { native } from "./native";
import type { NativeDocument, NativePart } from "./native-binding";
import { describe, invalidArgument } from "./options";

/** A PDF read from a file (lazily, so large files stay out of memory) or from bytes. */
export type PdfInput =
  Uint8Array | { bytes: Uint8Array; password?: string } | { path: string; password?: string };

/**
 * Where a part's pages come from: bytes, a file, or a PDF opened with
 * {@link openPdf}, which is reused without parsing it again.
 */
export type PdfSource = PdfInput | Pdf;

/** The pages of one source. */
export interface Part {
  source: PdfSource;
  /**
   * Page range selecting pages of this source, in output order: `"1-3"`,
   * `"4-z"`, `"r1"`, `"7-3,1"`. Pages are 1-based, `z` is the last page, `rN` is
   * the Nth page from the end (`r1` is the last), `7-3` runs backwards, and
   * commas combine parts in the order written. A page may be listed more than
   * once. Bad syntax rejects with `INVALID_ARGUMENT`; a page beyond the document
   * rejects with `OPERATION_FAILED` and is never clamped. Omit to take every page.
   */
  pages?: string;
}

export interface AssembleOptions {
  /** Output order. A bare source is shorthand for all of its pages. At least one. */
  parts: readonly (PdfSource | Part)[];
  /**
   * Write the PDF here (a temporary file beside it, then a rename, so readers
   * never see a partial file). An existing file is replaced; the directory must
   * already exist; it must not be a file a part was opened from. Omit to get
   * the bytes instead.
   */
  output?: string;
}

/**
 * A PDF opened with {@link openPdf}. Call {@link Pdf.close} in a `finally`
 * block. The legacy name `OpenedPdf` is an alias.
 */
export interface Pdf {
  /** Number of pages, counted by walking the page tree (not by trusting `/Count`). */
  readonly pageCount: number;

  /**
   * Returns a new unencrypted PDF holding the given pages, in the given order.
   * `pages` is a range string (see {@link Part.pages}) or an array of distinct
   * 1-based page numbers. Prefer `assemble({ parts: [{ source: pdf, pages }] })`.
   */
  extract(pages: string | readonly number[]): Promise<Uint8Array>;

  /**
   * Releases the parsed document. Idempotent. Assemblies already started still
   * complete; later use rejects with `INVALID_ARGUMENT`.
   */
  close(): Promise<void>;
}

/** @deprecated Use {@link Pdf}. */
export type OpenedPdf = Pdf;

class NativePdf implements Pdf {
  readonly pageCount: number;
  closed = false;

  constructor(readonly document: NativeDocument) {
    this.pageCount = document.pageCount;
  }

  extract(pages: string | readonly number[]): Promise<Uint8Array> {
    if (this.closed) {
      return Promise.reject(invalidArgument("extract called on a closed OpenedPdf"));
    }
    let range: string;
    try {
      range = typeof pages === "string" ? pages : this.validatedRange(pages);
    } catch (error) {
      return Promise.reject(error);
    }
    return assemble({ parts: [{ source: this, pages: range }] });
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.document.close();
    }
    return Promise.resolve();
  }

  private validatedRange(pages: unknown): string {
    if (!Array.isArray(pages)) {
      throw invalidArgument(`extract pages must be an array. received=${describe(pages)}`);
    }
    if (pages.length === 0) {
      throw invalidArgument("extract pages must not be empty. pages=[]");
    }
    const seen = new Set<number>();
    pages.forEach((page, index) => {
      if (!Number.isInteger(page) || page < 1 || page > this.pageCount) {
        throw invalidArgument(
          `extract pages[${index}] must be an integer between 1 and ${this.pageCount}. received=${String(page)}`,
        );
      }
      if (seen.has(page)) {
        throw invalidArgument(
          `extract pages must not repeat a page. pages[${index}]=${page}, pageCount=${this.pageCount}`,
        );
      }
      seen.add(page);
    });
    return pages.join(",");
  }
}

function isUint8Array(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface OpenRequest {
  source: string | Uint8Array;
  password: string | undefined;
  /** Identity for sharing one parse between parts: the same bytes object, or the same path and password. */
  identity: object | string;
}

/** Interprets a PDF source that is not an opened Pdf; returns a message when it is not one. */
function openRequestFor(input: unknown): OpenRequest | string {
  if (isUint8Array(input)) {
    return input.length === 0
      ? "must not be empty. byteLength=0"
      : { source: input, password: undefined, identity: input };
  }
  if (isRecord(input)) {
    const password = input.password;
    if (password !== undefined && typeof password !== "string") {
      return `password must be a string when provided. received=${describe(password)}`;
    }
    if (typeof input.path === "string") {
      return input.path === ""
        ? "path must not be empty"
        : { source: input.path, password, identity: `${input.path}\0${password ?? ""}` };
    }
    if (isUint8Array(input.bytes)) {
      return input.bytes.length === 0
        ? "bytes must not be empty. byteLength=0"
        : { source: input.bytes, password, identity: input.bytes };
    }
  }
  return `must be a Uint8Array, { bytes }, { path } or an opened Pdf. received=${describe(input)}`;
}

/**
 * Opens a PDF so that pages can be taken from it any number of times.
 *
 * The document is parsed once, on the libuv thread pool, and stays in memory
 * inside the returned handle. A `{ path }` input is read lazily and must not
 * change until the handle is closed; bytes are copied, so changing them
 * afterwards has no effect. Nothing is written to disk.
 *
 * Always call {@link Pdf.close} in a `finally` block. If you forget, the memory
 * is released when the handle is garbage collected, which may be late.
 *
 * A damaged PDF is repaired when qpdf can (warnings are discarded); otherwise
 * opening rejects with `OPERATION_FAILED`. Rejects with `INVALID_ARGUMENT` when
 * `input` is not a non-empty `Uint8Array` (a `Buffer` is one), `{ bytes }` or
 * `{ path }`.
 */
export async function openPdf(input: PdfInput): Promise<Pdf> {
  const request = openRequestFor(input);
  if (typeof request === "string") {
    throw invalidArgument(
      isUint8Array(input)
        ? `openPdf input ${request}`
        : `openPdf input must be a Uint8Array or Buffer. received=${describe(input)} ({ bytes } and { path } are accepted too)`,
      "source",
    );
  }
  let document: NativeDocument;
  try {
    document = await native.open(request.source, request.password);
  } catch (error) {
    const cause = toQpdfError(error);
    const where =
      typeof request.source === "string"
        ? `the file. path=${request.source}`
        : `the input bytes. byteLength=${request.source.length}`;
    throw new QpdfError(cause.code, `openPdf could not read ${where}: ${cause.message}`, {
      cause: error,
      field: "source",
      ...(typeof request.source === "string" ? { path: request.source } : {}),
    });
  }
  return new NativePdf(document);
}

function partOf(entry: unknown): Part {
  if (isRecord(entry) && !isUint8Array(entry) && "source" in entry) {
    return entry as unknown as Part;
  }
  return { source: entry as PdfSource };
}

function fail(
  code: "INVALID_ARGUMENT" | "OPERATION_FAILED",
  message: string,
  field: QpdfErrorField,
  partIndex?: number,
): QpdfError {
  return new QpdfError(code, message, { field, ...(partIndex === undefined ? {} : { partIndex }) });
}

/**
 * Builds one unencrypted PDF from the pages of one or more sources, in the
 * order given, and returns its bytes, or writes it to `output`.
 *
 * Every operation on PDFs is this: extracting pages, merging, merging with page
 * selections, reordering and duplicating pages, and splitting (see
 * {@link split}). A source given twice in one call is parsed once; a {@link Pdf}
 * is not parsed again at all. Streams are copied as they are (no decoding, no
 * recompression), resources a page inherits from the page tree are copied onto
 * the page, and the output is deterministic: the same parts give the same bytes.
 *
 * Assemblies that use one {@link Pdf} run one after another; different
 * documents run in parallel on the libuv thread pool. A part that selects no
 * pages (a PDF with none) is skipped; if no part contributes a page the call
 * rejects. Rejects with {@link QpdfError}, whose `field` and `partIndex` say
 * which part is at fault.
 */
export async function assemble(options: AssembleOptions & { output: string }): Promise<void>;
export async function assemble(
  options: AssembleOptions & { output?: undefined },
): Promise<Uint8Array>;
export async function assemble(options: AssembleOptions): Promise<Uint8Array | void> {
  if (!isRecord(options)) {
    throw invalidArgument(
      `assemble options must be an object. received=${describe(options)}`,
      "parts",
    );
  }
  const { parts, output } = options;
  if (!Array.isArray(parts)) {
    throw invalidArgument(
      `assemble options.parts must be an array. received=${describe(parts)}`,
      "parts",
    );
  }
  if (parts.length === 0) {
    throw invalidArgument("assemble requires at least one part. parts=[]", "parts");
  }
  if (output !== undefined && (typeof output !== "string" || output === "")) {
    throw invalidArgument(
      typeof output === "string"
        ? "assemble options.output must not be empty"
        : `assemble options.output must be a string when provided. received=${describe(output)}`,
      "output",
    );
  }

  const inlineDocuments = new Map<object | string, NativeDocument>();
  const nativeParts: NativePart[] = [];
  try {
    for (const [index, entry] of parts.entries()) {
      const part = partOf(entry);
      const label = `parts[${index}]`;
      if (part.pages !== undefined && typeof part.pages !== "string") {
        throw fail(
          "INVALID_ARGUMENT",
          `${label}.pages must be a string when provided. received=${describe(part.pages)}`,
          "pages",
          index,
        );
      }

      let document: NativeDocument;
      if (part.source instanceof NativePdf) {
        if (part.source.closed) {
          throw fail("INVALID_ARGUMENT", `${label} is a closed Pdf`, "source", index);
        }
        document = part.source.document;
      } else {
        const request = openRequestFor(part.source);
        if (typeof request === "string") {
          throw fail("INVALID_ARGUMENT", `${label}.source ${request}`, "source", index);
        }
        const shared = inlineDocuments.get(request.identity);
        if (shared !== undefined) {
          document = shared;
        } else {
          try {
            document = await native.open(request.source, request.password);
          } catch (error) {
            const cause = toQpdfError(error);
            throw new QpdfError(cause.code, `${label} could not be read: ${cause.message}`, {
              cause: error,
              field: "source",
              partIndex: index,
              ...(typeof request.source === "string" ? { path: request.source } : {}),
            });
          }
          inlineDocuments.set(request.identity, document);
        }
      }
      nativeParts.push(part.pages === undefined ? { document } : { document, pages: part.pages });
    }

    try {
      return await native.assemble(nativeParts, output);
    } catch (error) {
      throw toQpdfError(error);
    }
  } finally {
    for (const document of inlineDocuments.values()) {
      document.close();
    }
  }
}

/** One piece of a split PDF. */
export interface Chunk {
  /** 1-based number of this piece. */
  index: number;
  /** First and last original page it holds. */
  first: number;
  last: number;
  /**
   * Zero-padded text for file names, so pieces sort in page order: with one page
   * per piece, the original page number padded to the width of the last page
   * number; otherwise the piece number padded to the width of the piece count.
   */
  label: string;
  bytes: Uint8Array;
}

export interface SplitOptions {
  /** Consecutive pages per piece, an integer from 1 to 4294967295. Default 1. */
  pagesPerFile?: number;
}

export interface SplitPiece {
  index: number;
  first: number;
  last: number;
  label: string;
}

/** Where a PDF of `pageCount` pages is cut. Pure; shared by {@link split} and `splitPages`. */
export function planSplit(pageCount: number, pagesPerFile: number): SplitPiece[] {
  const pieceCount = Math.ceil(pageCount / pagesPerFile);
  const width = String(pagesPerFile === 1 ? pageCount : pieceCount).length;
  const pieces: SplitPiece[] = [];
  for (let index = 1; index <= pieceCount; index++) {
    const first = (index - 1) * pagesPerFile + 1;
    const last = Math.min(first + pagesPerFile - 1, pageCount);
    const number = pagesPerFile === 1 ? first : index;
    pieces.push({ index, first, last, label: String(number).padStart(width, "0") });
  }
  return pieces;
}

export const MAX_UINT32 = 4_294_967_295;

export function requirePagesPerFile(value: unknown, label: string): number {
  if (value === undefined) {
    return 1;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_UINT32) {
    throw invalidArgument(
      `${label} must be an integer between 1 and ${MAX_UINT32} when provided. received=${String(value)}`,
    );
  }
  return value;
}

/**
 * Cuts a PDF into one piece per page, or per `pagesPerFile` pages, and returns
 * the pieces in memory. The source is parsed once. To write files instead, loop
 * over {@link planSplit} with {@link assemble}'s `output`.
 */
export async function split(source: PdfSource, options?: SplitOptions): Promise<Chunk[]> {
  const pagesPerFile = requirePagesPerFile(options?.pagesPerFile, "split options.pagesPerFile");
  const opened = source instanceof NativePdf ? undefined : await openPdf(source as PdfInput);
  const pdf = (source instanceof NativePdf ? source : opened) as NativePdf;
  try {
    const chunks: Chunk[] = [];
    for (const piece of planSplit(pdf.pageCount, pagesPerFile)) {
      const bytes = await assemble({
        parts: [
          {
            source: pdf,
            pages: piece.first === piece.last ? `${piece.first}` : `${piece.first}-${piece.last}`,
          },
        ],
      });
      chunks.push({ ...piece, bytes });
    }
    return chunks;
  } finally {
    await opened?.close();
  }
}
