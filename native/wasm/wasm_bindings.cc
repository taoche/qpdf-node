// Emscripten (embind) binding for the qpdf-node core.
//
// Everything is synchronous and in memory: bytes in, bytes out. Run it inside a
// Web Worker so a large document does not block the page (see docs/webassembly.md).
// There are no file paths: sources are bytes, and assemble returns bytes.
//
// Only type conversion happens here; what a value means (page ranges, bounds,
// empty parts) is decided by the core, which is the same code the Node addon
// uses. Documents are referred to by integer ids.
//
// Errors: qpdf_node::Error is caught here, never thrown into JavaScript as a C++
// exception. Each failure is thrown as a JavaScript Error with `code` set to
// "INVALID_ARGUMENT" or "OPERATION_FAILED", plus `field`, `partIndex`, `path`,
// `page` and `pageCount` when the core knew them.
#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "pdf_core.hh"

namespace {

using emscripten::val;
using qpdf_node::Bytes;
using qpdf_node::Document;
using qpdf_node::Error;
using qpdf_node::ErrorKind;
using qpdf_node::Field;

std::map<std::uint32_t, std::shared_ptr<Document>> documents;
std::uint32_t nextDocumentId = 1;

const char* nameOf(Field field) {
  switch (field) {
    case Field::Parts: return "parts";
    case Field::Source: return "source";
    case Field::Pages: return "pages";
    case Field::Output: return "output";
    case Field::None: break;
  }
  return nullptr;
}

// Throws `failure` as a JavaScript Error. Callers invoke it only after their
// try/catch has finished, so no C++ exception is in flight while the JavaScript
// one unwinds.
[[noreturn]] void throwJavaScriptError(const Error& failure) {
  val error = val::global("Error").new_(std::string(failure.what()));
  error.set(
      "code", std::string(failure.kind() == ErrorKind::InvalidArgument ? "INVALID_ARGUMENT" : "OPERATION_FAILED"));
  const qpdf_node::ErrorDetail& detail = failure.detail();
  if (const char* field = nameOf(detail.field)) {
    error.set("field", std::string(field));
  }
  if (detail.part_index) error.set("partIndex", *detail.part_index);
  if (detail.path) error.set("path", *detail.path);
  if (detail.page) error.set("page", *detail.page);
  if (detail.page_count) error.set("pageCount", *detail.page_count);
  error.throw_();
  __builtin_unreachable();
}

// Runs `work`; a failure becomes a JavaScript Error.
template <typename Work>
auto runOrThrow(Work work) -> decltype(work()) {
  std::optional<Error> failure;
  std::optional<decltype(work())> result;
  try {
    result.emplace(work());
  } catch (const Error& error) {
    failure = error;
  } catch (...) {
    failure = Error(ErrorKind::OperationFailed, "unexpected failure inside the native core");
  }
  if (failure) {
    throwJavaScriptError(*failure);
  }
  return std::move(*result);
}

[[noreturn]] void invalidArgument(const std::string& message, Field field, std::optional<std::uint32_t> part_index = {}) {
  throw Error(ErrorKind::InvalidArgument, message, qpdf_node::ErrorDetail{field, part_index, {}, {}, {}});
}

val toUint8Array(const Bytes& bytes) {
  // new Uint8Array(view) copies out of WebAssembly memory, which may move when it grows.
  return val::global("Uint8Array").new_(val(emscripten::typed_memory_view(bytes.size(), bytes.data())));
}

Bytes readBytes(const val& input, const std::string& label) {
  if (!input.instanceof (val::global("Uint8Array"))) {
    invalidArgument(label + " must be a Uint8Array", Field::Source);
  }
  size_t size = input["length"].as<size_t>();
  if (size == 0) {
    invalidArgument(label + " must not be empty. byteLength=0", Field::Source);
  }
  Bytes bytes(size);
  val(emscripten::typed_memory_view(size, bytes.data())).call<void>("set", input);
  return bytes;
}

// open(bytes: Uint8Array, password?: string): { id: number, pageCount: number }
val open(const val& input, const val& password) {
  std::shared_ptr<Document> document = runOrThrow([&] {
    std::string secret;
    if (!password.isUndefined()) {
      if (password.typeOf().as<std::string>() != "string") {
        invalidArgument("open password must be a string", Field::Source);
      }
      secret = password.as<std::string>();
    }
    try {
      return Document::openMemory(readBytes(input, "open source"), secret);
    } catch (const Error& cause) {
      qpdf_node::ErrorDetail detail = cause.detail();
      detail.field = Field::Source;
      throw Error(cause.kind(), cause.what(), std::move(detail));
    }
  });
  std::uint32_t id = nextDocumentId++;
  documents[id] = document;
  val result = val::object();
  result.set("id", id);
  result.set("pageCount", document->pageCount());
  return result;
}

// close(id: number): void. Idempotent; an unknown id is ignored.
void close(std::uint32_t id) { documents.erase(id); }

// assemble(parts: { id: number, pages?: string }[]): Uint8Array
val assemble(const val& parts) {
  Bytes bytes = runOrThrow([&] {
    if (!parts.instanceof (val::global("Array"))) {
      invalidArgument("assemble parts must be an array", Field::Parts);
    }
    std::vector<qpdf_node::Part> native_parts;
    unsigned length = parts["length"].as<unsigned>();
    for (unsigned index = 0; index < length; ++index) {
      std::string label = "parts[" + std::to_string(index) + "]";
      val part = parts[index];
      if (part.typeOf().as<std::string>() != "object" || part.isNull()) {
        invalidArgument(label + " must be an object", Field::Parts, index);
      }
      val id = part["id"];
      if (id.typeOf().as<std::string>() != "number") {
        invalidArgument(label + ".id must be the id of an opened document", Field::Source, index);
      }
      auto found = documents.find(id.as<std::uint32_t>());
      if (found == documents.end()) {
        invalidArgument(label + " is a closed or unknown document", Field::Source, index);
      }
      qpdf_node::Part native_part{found->second, std::nullopt};
      val pages = part["pages"];
      if (!pages.isUndefined()) {
        if (pages.typeOf().as<std::string>() != "string") {
          invalidArgument(label + ".pages must be a string when provided", Field::Pages, index);
        }
        native_part.pages = pages.as<std::string>();
      }
      native_parts.push_back(std::move(native_part));
    }
    return *qpdf_node::assemble(native_parts, std::nullopt);
  });
  return toUint8Array(bytes);
}

std::string qpdfVersion() { return qpdf_node::qpdfVersion(); }

}  // namespace

EMSCRIPTEN_BINDINGS(qpdf_core) {
  emscripten::function("open", &open);
  emscripten::function("close", &close);
  emscripten::function("assemble", &assemble);
  emscripten::function("qpdfVersion", &qpdfVersion);
}
