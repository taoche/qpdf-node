/** Shape of the C++ N-API addon (native/node/addon.cc). Not public API. */

export interface NativeDocument {
  readonly pageCount: number;
  /** Drops this handle's reference. Assemblies already started still finish. */
  close(): void;
}

export interface NativePart {
  document: NativeDocument;
  /** Page range text; the core parses and resolves it. Omitted: every page. */
  pages?: string;
}

export interface NativeBinding {
  /** A string is a file path (read lazily); bytes are copied before this returns. */
  open(source: string | Uint8Array, password?: string): Promise<NativeDocument>;
  /** Resolves with the bytes when `output` is omitted, otherwise writes the file and resolves with nothing. */
  assemble(parts: NativePart[], output?: string): Promise<Uint8Array | undefined>;
  qpdfVersion(): string;
}
