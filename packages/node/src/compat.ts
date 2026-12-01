import { assemble, openPdf, planSplit, requirePagesPerFile, type PdfSource } from "./assemble";
import { QpdfError } from "./errors";
import {
  describe,
  invalidArgument,
  optionalString,
  requireNonEmptyString,
  requireObject,
} from "./options";

// The functions below are the pre-0.3 interface. They are thin wrappers over
// openPdf and assemble and will be removed in 0.4.

/** One merge input: a whole PDF, or the pages of it selected by `pages`. */
export interface MergeInputOptions {
  /** Path to the input PDF. Relative paths are relative to the process working directory. */
  path: string;
  /** Page range, as for {@link Part.pages}. Omit to take every page. */
  pages?: string;
}

export interface MergeOptions {
  /** Inputs in output order. A plain string is shorthand for `{ path }`. */
  inputs: ReadonlyArray<string | MergeInputOptions>;
  /** Where to write the merged PDF. Must not be one of the inputs. */
  output: string;
  /** Only for encrypted inputs that do not open with the empty user password. Used for every input. */
  password?: string;
}

/** One in-memory merge input: a whole PDF, or the pages of it selected by `pages`. */
export interface MergeBytesInputOptions {
  bytes: Uint8Array;
  pages?: string;
}

export interface MergeBytesOptions {
  /** Inputs in output order. A bare `Uint8Array` (or `Buffer`) is shorthand for `{ bytes }`. */
  inputs: ReadonlyArray<Uint8Array | MergeBytesInputOptions>;
}

export interface SplitPagesOptions {
  /** Path to the input PDF. */
  input: string;
  /** Output path template containing exactly one `%d`, e.g. `"out/page-%d.pdf"`. */
  outputPattern: string;
  /** Consecutive pages per output file. Defaults to 1. */
  pagesPerFile?: number;
  password?: string;
}

export interface PageCountOptions {
  input: string;
  password?: string;
}

// Errors from assemble speak of parts[i]; the legacy interface called them inputs[i].
function legacyWording(error: unknown, wrapperName: string): never {
  if (error instanceof QpdfError) {
    throw new QpdfError(error.code, error.message.replace(/parts\[(\d+)\]/g, "inputs[$1]"), {
      cause: error.cause,
      ...(error.field === undefined ? {} : { field: error.field }),
      ...(error.partIndex === undefined ? {} : { partIndex: error.partIndex }),
      ...(error.path === undefined ? {} : { path: error.path }),
      ...(error.page === undefined ? {} : { page: error.page }),
      ...(error.pageCount === undefined ? {} : { pageCount: error.pageCount }),
    });
  }
  throw error instanceof Error ? error : new Error(`${wrapperName} failed: ${String(error)}`);
}

/**
 * Concatenates PDF files into one unencrypted PDF file.
 * @deprecated Use {@link assemble} with `{ path }` sources and `output`.
 */
export async function merge(options: MergeOptions): Promise<void> {
  const fields = requireObject("merge options", options);
  const inputs = fields.inputs;
  if (!Array.isArray(inputs)) {
    throw invalidArgument(`merge options.inputs must be an array. received=${describe(inputs)}`);
  }
  if (inputs.length === 0) {
    throw invalidArgument("merge requires at least one input. inputs=[]");
  }
  const parts = inputs.map((input, index) => {
    const label = `merge options.inputs[${index}]`;
    if (typeof input === "string") {
      return { source: { path: requireNonEmptyString(label, input) } };
    }
    const entry = requireObject(label, input);
    return {
      source: { path: requireNonEmptyString(`${label}.path`, entry.path) },
      pages: optionalString(`${label}.pages`, entry.pages),
    };
  });
  const output = requireNonEmptyString("merge options.output", fields.output);
  const password = optionalString("merge options.password", fields.password);
  try {
    await assemble({
      parts: parts.map(({ source, pages }) => ({
        source: password === undefined ? source : { ...source, password },
        ...(pages === undefined ? {} : { pages }),
      })),
      output,
    });
  } catch (error) {
    legacyWording(error, "merge");
  }
}

/**
 * Concatenates PDFs held in memory into one unencrypted PDF and returns its bytes.
 * @deprecated Use {@link assemble}.
 */
export async function mergeBytes(options: MergeBytesOptions): Promise<Uint8Array> {
  const fields = requireObject("mergeBytes options", options);
  const inputs = fields.inputs;
  if (!Array.isArray(inputs)) {
    throw invalidArgument(
      `mergeBytes options.inputs must be an array. received=${describe(inputs)}`,
    );
  }
  try {
    return await assemble({
      parts: inputs.map((input, index) => {
        const label = `mergeBytes options.inputs[${index}]`;
        if (input instanceof Uint8Array) {
          return { source: input };
        }
        const entry = requireObject(label, input);
        if (!(entry.bytes instanceof Uint8Array)) {
          throw invalidArgument(
            `${label}.bytes must be a Uint8Array. received=${describe(entry.bytes)}`,
          );
        }
        const pages = optionalString(`${label}.pages`, entry.pages);
        return { source: entry.bytes, ...(pages === undefined ? {} : { pages }) };
      }),
    });
  } catch (error) {
    legacyWording(error, "mergeBytes");
  }
}

/**
 * Splits a PDF file into one file per page, or per chunk of `pagesPerFile`
 * pages. `%d` is the original page number (one page per file) or the 1-based
 * chunk number, zero-padded to the width of the last number.
 * @deprecated Loop over {@link planSplit} with {@link assemble}, or use {@link split}.
 */
export async function splitPages(options: SplitPagesOptions): Promise<void> {
  const fields = requireObject("splitPages options", options);
  const input = requireNonEmptyString("splitPages options.input", fields.input);
  const outputPattern = requireNonEmptyString(
    "splitPages options.outputPattern",
    fields.outputPattern,
  );
  const pagesPerFile = requirePagesPerFile(fields.pagesPerFile, "splitPages options.pagesPerFile");
  const password = optionalString("splitPages options.password", fields.password);
  const placeholders = outputPattern.split("%d").length - 1;
  if (placeholders !== 1) {
    throw invalidArgument(
      `splitPages outputPattern must contain exactly one "%d". placeholderCount=${placeholders}, outputPattern=${outputPattern}`,
      "output",
    );
  }

  const source: PdfSource = password === undefined ? { path: input } : { path: input, password };
  const pdf = await openPdf(source as { path: string });
  try {
    for (const piece of planSplit(pdf.pageCount, pagesPerFile)) {
      await assemble({
        parts: [
          {
            source: pdf,
            pages: piece.first === piece.last ? `${piece.first}` : `${piece.first}-${piece.last}`,
          },
        ],
        output: outputPattern.replace("%d", piece.label),
      });
    }
  } finally {
    await pdf.close();
  }
}

/**
 * Counts the pages of a PDF file by walking the page tree.
 * @deprecated Use `(await openPdf({ path })).pageCount`.
 */
export async function pageCount(options: PageCountOptions): Promise<number> {
  const fields = requireObject("pageCount options", options);
  const input = requireNonEmptyString("pageCount options.input", fields.input);
  const password = optionalString("pageCount options.password", fields.password);
  const pdf = await openPdf(password === undefined ? { path: input } : { path: input, password });
  try {
    return pdf.pageCount;
  } finally {
    await pdf.close();
  }
}
