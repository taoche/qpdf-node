export type QpdfErrorCode = "INVALID_ARGUMENT" | "OPERATION_FAILED";

/** Which part of the request a failure is about. */
export type QpdfErrorField = "parts" | "source" | "pages" | "output";

/** What a caller can learn about a failure without parsing its message. */
export interface QpdfErrorDetail {
  field?: QpdfErrorField;
  /** Index into the `parts` of {@link assemble} that the failure is about. */
  partIndex?: number;
  /** A file involved: the source that could not be read, or the output. */
  path?: string;
  /** For an out-of-bounds page: the page that was asked for (1-based, or from the end for `rN`). */
  page?: number;
  /** For an out-of-bounds page: how many pages the document has. */
  pageCount?: number;
}

/**
 * The only error type this package rejects with.
 *
 * - `INVALID_ARGUMENT`: the request was rejected before any output was written
 *   (wrong type, empty input, bad page range syntax, output equal to an input,
 *   use after `close()`).
 * - `OPERATION_FAILED`: qpdf could not read an input or write an output (missing
 *   file, not a PDF, page out of bounds, wrong password, unwritable directory).
 *
 * `field`, `partIndex`, `path`, `page` and `pageCount` say where, when the
 * failure has a place. Message text is for people, not for parsing.
 */
export class QpdfError extends Error {
  readonly code: QpdfErrorCode;
  readonly field?: QpdfErrorField;
  readonly partIndex?: number;
  readonly path?: string;
  readonly page?: number;
  readonly pageCount?: number;

  constructor(
    code: QpdfErrorCode,
    message: string,
    options?: { cause?: unknown } & QpdfErrorDetail,
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "QpdfError";
    this.code = code;
    if (options?.field !== undefined) this.field = options.field;
    if (options?.partIndex !== undefined) this.partIndex = options.partIndex;
    if (options?.path !== undefined) this.path = options.path;
    if (options?.page !== undefined) this.page = options.page;
    if (options?.pageCount !== undefined) this.pageCount = options.pageCount;
  }
}

const FIELDS: readonly string[] = ["parts", "source", "pages", "output"];

/** The native addon rejects with an Error whose `code` is already a {@link QpdfErrorCode}. */
export function toQpdfError(error: unknown, detail?: QpdfErrorDetail): QpdfError {
  if (error instanceof QpdfError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  const native = (error ?? {}) as Record<string, unknown>;
  const code: QpdfErrorCode =
    native.code === "INVALID_ARGUMENT" ? "INVALID_ARGUMENT" : "OPERATION_FAILED";
  const field = typeof native.field === "string" && FIELDS.includes(native.field);
  return new QpdfError(code, message, {
    cause: error,
    ...(field ? { field: native.field as QpdfErrorField } : {}),
    ...(typeof native.partIndex === "number" ? { partIndex: native.partIndex } : {}),
    ...(typeof native.path === "string" ? { path: native.path } : {}),
    ...(typeof native.page === "number" ? { page: native.page } : {}),
    ...(typeof native.pageCount === "number" ? { pageCount: native.pageCount } : {}),
    ...detail,
  });
}
