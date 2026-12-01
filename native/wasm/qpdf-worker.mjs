// Web Worker wrapper around the WebAssembly module. The page talks to it with
// postMessage; PDF bytes are transferred, not copied, in both directions, and
// all PDF work runs off the page's main thread.
//
//   const worker = new Worker(new URL("./qpdf-worker.mjs", import.meta.url), { type: "module" });
//   worker.postMessage({ requestId: 1, type: "open", bytes }, [bytes.buffer]);
//   // -> { requestId: 1, ok: true, documentId, pageCount }
//   worker.postMessage({ requestId: 2, type: "assemble", parts: [{ documentId, pages: "3,1,2" }] });
//   // -> { requestId: 2, ok: true, bytes: Uint8Array }   (transferred)
//   worker.postMessage({ requestId: 3, type: "close", documentId });
//   // -> { requestId: 3, ok: true }
//
// Failures reply { requestId, ok: false, code: "INVALID_ARGUMENT" | "OPERATION_FAILED",
// message, field?, partIndex?, path?, page?, pageCount? }.
//
// qpdf-core.mjs and qpdf-core.wasm are the build outputs (see README.md) and
// must sit next to this file.
import createQpdfCore from "./qpdf-core.mjs";

const ready = createQpdfCore();

self.onmessage = async (event) => {
  const { requestId, type } = event.data;
  try {
    const core = await ready;
    if (type === "open") {
      const { id, pageCount } = core.open(event.data.bytes, event.data.password);
      self.postMessage({ requestId, ok: true, documentId: id, pageCount });
    } else if (type === "assemble") {
      const parts = event.data.parts.map(({ documentId, pages }) => ({ id: documentId, pages }));
      const bytes = core.assemble(parts);
      self.postMessage({ requestId, ok: true, bytes }, [bytes.buffer]);
    } else if (type === "close") {
      core.close(event.data.documentId);
      self.postMessage({ requestId, ok: true });
    } else {
      const error = new Error(`unknown request type. type=${String(type)}`);
      error.code = "INVALID_ARGUMENT";
      throw error;
    }
  } catch (error) {
    self.postMessage({
      requestId,
      ok: false,
      code: error.code ?? "OPERATION_FAILED",
      message: error.message,
      field: error.field,
      partIndex: error.partIndex,
      path: error.path,
      page: error.page,
      pageCount: error.pageCount,
    });
  }
};
