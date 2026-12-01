// Node.js binding for the qpdf-node core, written against node-addon-api.
//
// Every operation returns a promise and does its PDF work on the libuv thread
// pool. Options are read and validated on the JavaScript thread first, so a bad
// call rejects without queueing any work. qpdf_node::Error is the only exception
// type that is thrown inside this file, and it is always caught in the same
// function that throws it: nothing propagates into N-API.
//
// Errors reject with an Error whose `code` is "INVALID_ARGUMENT" or
// "OPERATION_FAILED" (qpdf_node::ErrorKind).
#include <napi.h>

#include <cmath>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "pdf_core.hh"

namespace {

using qpdf_node::Bytes;
using qpdf_node::Document;
using qpdf_node::Error;
using qpdf_node::ErrorKind;

const char* codeFor(ErrorKind kind) {
  return kind == ErrorKind::InvalidArgument ? "INVALID_ARGUMENT" : "OPERATION_FAILED";
}

const char* nameOf(qpdf_node::Field field) {
  switch (field) {
    case qpdf_node::Field::Parts: return "parts";
    case qpdf_node::Field::Source: return "source";
    case qpdf_node::Field::Pages: return "pages";
    case qpdf_node::Field::Output: return "output";
    case qpdf_node::Field::None: break;
  }
  return nullptr;
}

// An Error whose `code` is "INVALID_ARGUMENT" or "OPERATION_FAILED", plus the
// structured detail (field, partIndex, path, page, pageCount) when the core
// knew it.
Napi::Value makeError(Napi::Env env, const Error& cause) {
  Napi::Error error = Napi::Error::New(env, cause.what());
  Napi::Object value = error.Value();
  value.Set("code", Napi::String::New(env, codeFor(cause.kind())));
  const qpdf_node::ErrorDetail& detail = cause.detail();
  if (const char* field = nameOf(detail.field)) {
    value.Set("field", Napi::String::New(env, field));
  }
  if (detail.part_index) value.Set("partIndex", Napi::Number::New(env, *detail.part_index));
  if (detail.path) value.Set("path", Napi::String::New(env, *detail.path));
  if (detail.page) value.Set("page", Napi::Number::New(env, *detail.page));
  if (detail.page_count) value.Set("pageCount", Napi::Number::New(env, *detail.page_count));
  return value;
}

Napi::Promise rejectedPromise(Napi::Env env, const Error& error) {
  auto deferred = Napi::Promise::Deferred::New(env);
  deferred.Reject(makeError(env, error));
  return deferred.Promise();
}

// Runs `work` on the thread pool and settles a promise with `convert(result)`
// back on the JavaScript thread.
template <typename Result>
class PromiseWorker : public Napi::AsyncWorker {
 public:
  static Napi::Promise Start(
      Napi::Env env,
      std::function<Result()> work,
      std::function<Napi::Value(Napi::Env, Result&&)> convert) {
    auto* worker = new PromiseWorker(env, std::move(work), std::move(convert));
    Napi::Promise promise = worker->deferred_.Promise();
    worker->Queue();
    return promise;
  }

  // Runs on a pool thread. The work only throws qpdf_node::Error; anything else
  // is a bug, reported as a failure rather than allowed to terminate the process.
  void Execute() override {
    try {
      result_.emplace(work_());
    } catch (const Error& error) {
      failure_.emplace(error);
      SetError(error.what());
    } catch (...) {
      failure_.emplace(ErrorKind::OperationFailed, "unexpected failure inside the native core");
      SetError("unexpected failure inside the native core");
    }
  }

  void OnOK() override { deferred_.Resolve(convert_(Env(), std::move(*result_))); }

  void OnError(const Napi::Error& error) override {
    deferred_.Reject(makeError(Env(), failure_ ? *failure_ : Error(ErrorKind::OperationFailed, error.Message())));
  }

 private:
  PromiseWorker(
      Napi::Env env,
      std::function<Result()> work,
      std::function<Napi::Value(Napi::Env, Result&&)> convert)
      : Napi::AsyncWorker(env),
        deferred_(Napi::Promise::Deferred::New(env)),
        work_(std::move(work)),
        convert_(std::move(convert)) {}

  Napi::Promise::Deferred deferred_;
  std::function<Result()> work_;
  std::function<Napi::Value(Napi::Env, Result&&)> convert_;
  std::optional<Result> result_;
  std::optional<Error> failure_;
};

Napi::Value toBuffer(Napi::Env env, Bytes&& bytes) {
  auto* owned = new Bytes(std::move(bytes));
  // The buffer owns `owned` until JavaScript garbage collects it. If the
  // runtime cannot hold external memory, NewOrCopy copies and frees at once.
  return Napi::Buffer<std::uint8_t>::NewOrCopy(
      env, owned->data(), owned->size(), [](Napi::Env, std::uint8_t*, Bytes* hint) { delete hint; }, owned);
}


// --- argument reading (throws Error(InvalidArgument) on bad input) ----------
//
// Only type conversion happens here. Everything about what a value means (page
// ranges, bounds, empty inputs, output collisions) is decided by the core.

[[noreturn]] void invalidArgument(const std::string& message, qpdf_node::Field field = qpdf_node::Field::None,
                                  std::optional<std::uint32_t> part_index = {}) {
  throw Error(ErrorKind::InvalidArgument, message, qpdf_node::ErrorDetail{field, part_index, {}, {}, {}});
}

std::string describe(const Napi::Value& value) {
  if (value.IsNull()) return "null";
  if (value.IsArray()) return "array";
  if (value.IsUndefined()) return "undefined";
  if (value.IsString()) return "string";
  if (value.IsNumber()) return "number";
  return "object";
}

std::string readString(const Napi::Value& value, const std::string& label, qpdf_node::Field field) {
  if (!value.IsString()) {
    invalidArgument(label + " must be a string. received=" + describe(value), field);
  }
  return value.As<Napi::String>().Utf8Value();
}

Bytes readBytes(const Napi::Value& value, const std::string& label) {
  if (!value.IsTypedArray() || value.As<Napi::TypedArray>().TypedArrayType() != napi_uint8_array) {
    invalidArgument(label + " must be a Uint8Array. received=" + describe(value), qpdf_node::Field::Source);
  }
  // The caller may reuse its buffer as soon as the call returns, so copy now.
  Napi::Uint8Array input = value.As<Napi::Uint8Array>();
  return Bytes(input.Data(), input.Data() + input.ByteLength());
}

// --- the opened document ------------------------------------------------------

using DocumentHandle = std::shared_ptr<Document>;

struct AddonState {
  Napi::FunctionReference documentConstructor;
};

// JavaScript view of a qpdf_node::Document. Created only by `open`.
class NativeDocument : public Napi::ObjectWrap<NativeDocument> {
 public:
  static Napi::Function Define(Napi::Env env) {
    return DefineClass(
        env,
        "NativeDocument",
        {InstanceAccessor<&NativeDocument::PageCount>("pageCount"),
         InstanceMethod<&NativeDocument::Close>("close")});
  }

  explicit NativeDocument(const Napi::CallbackInfo& info) : Napi::ObjectWrap<NativeDocument>(info) {
    if (info.Length() != 1 || !info[0].IsExternal()) {
      Napi::TypeError::New(info.Env(), "NativeDocument cannot be constructed from JavaScript")
          .ThrowAsJavaScriptException();
      return;
    }
    // Take the reference out of the External so close() really releases the
    // document (and a file it holds open, which Windows will not let go of).
    document_ = std::move(*info[0].As<Napi::External<DocumentHandle>>().Data());
    page_count_ = document_->pageCount();
  }

  // Null once closed.
  const DocumentHandle& Handle() const { return document_; }

 private:
  Napi::Value PageCount(const Napi::CallbackInfo& info) { return Napi::Number::New(info.Env(), page_count_); }

  // Releases this view's reference. Assemblies already started keep the
  // document alive until they finish; its memory is freed after the last one.
  Napi::Value Close(const Napi::CallbackInfo& info) {
    document_.reset();
    return info.Env().Undefined();
  }

  DocumentHandle document_;
  std::uint32_t page_count_ = 0;
};

Napi::Value wrapDocument(Napi::Env env, DocumentHandle&& document) {
  auto* state = env.GetInstanceData<AddonState>();
  auto* handle = new DocumentHandle(std::move(document));
  auto external = Napi::External<DocumentHandle>::New(
      env, handle, [](Napi::Env, DocumentHandle* data) { delete data; });
  return state->documentConstructor.New({external});
}

// open(source: string | Uint8Array, password?: string): Promise<NativeDocument>
// A string is a file path (read lazily); bytes are copied before this returns.
Napi::Value Open(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  try {
    if (info.Length() < 1) {
      invalidArgument("open source must be a file path or a Uint8Array. received=undefined", qpdf_node::Field::Source);
    }
    std::string password;
    if (info.Length() >= 2 && !info[1].IsUndefined()) {
      password = readString(info[1], "open password", qpdf_node::Field::Source);
    }
    if (info[0].IsString()) {
      std::string path = readString(info[0], "open source", qpdf_node::Field::Source);
      return PromiseWorker<DocumentHandle>::Start(
          env,
          [path, password] {
            try {
              return Document::openFile(path, password);
            } catch (const Error& cause) {
              qpdf_node::ErrorDetail detail = cause.detail();
              detail.field = qpdf_node::Field::Source;
              detail.path = path;
              throw Error(cause.kind(), cause.what(), std::move(detail));
            }
          },
          wrapDocument);
    }
    Bytes bytes = readBytes(info[0], "open source");
    if (bytes.empty()) {
      invalidArgument("open source must not be empty. byteLength=0", qpdf_node::Field::Source);
    }
    return PromiseWorker<DocumentHandle>::Start(
        env,
        [bytes = std::move(bytes), password]() mutable {
          try {
            return Document::openMemory(std::move(bytes), password);
          } catch (const Error& cause) {
            qpdf_node::ErrorDetail detail = cause.detail();
            detail.field = qpdf_node::Field::Source;
            throw Error(cause.kind(), cause.what(), std::move(detail));
          }
        },
        wrapDocument);
  } catch (const Error& error) {
    return rejectedPromise(env, error);
  }
}

// assemble(parts: { document: NativeDocument, pages?: string }[], output?: string)
//   : Promise<Buffer | undefined>
Napi::Value Assemble(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  try {
    if (info.Length() < 1 || !info[0].IsArray()) {
      invalidArgument(
          "assemble parts must be an array. received=" + (info.Length() < 1 ? std::string("undefined") : describe(info[0])),
          qpdf_node::Field::Parts);
    }
    auto parts = std::make_shared<std::vector<qpdf_node::Part>>();
    Napi::Array array = info[0].As<Napi::Array>();
    for (std::uint32_t index = 0; index < array.Length(); ++index) {
      std::string label = "parts[" + std::to_string(index) + "]";
      Napi::Value value = array.Get(index);
      if (!value.IsObject() || value.IsArray()) {
        invalidArgument(label + " must be an object. received=" + describe(value), qpdf_node::Field::Parts, index);
      }
      Napi::Object part = value.As<Napi::Object>();
      Napi::Value document = part.Get("document");
      if (!document.IsObject() || !document.As<Napi::Object>().InstanceOf(
                                      env.GetInstanceData<AddonState>()->documentConstructor.Value())) {
        invalidArgument(label + ".document must be an opened document", qpdf_node::Field::Source, index);
      }
      const DocumentHandle& handle = NativeDocument::Unwrap(document.As<Napi::Object>())->Handle();
      if (!handle) {
        invalidArgument(label + ".document is closed", qpdf_node::Field::Source, index);
      }
      qpdf_node::Part native_part{handle, std::nullopt};
      Napi::Value pages = part.Get("pages");
      if (!pages.IsUndefined()) {
        native_part.pages = readString(pages, label + ".pages", qpdf_node::Field::Pages);
      }
      parts->push_back(std::move(native_part));
    }
    std::optional<std::string> output;
    if (info.Length() >= 2 && !info[1].IsUndefined()) {
      output = readString(info[1], "assemble output", qpdf_node::Field::Output);
    }
    return PromiseWorker<std::optional<Bytes>>::Start(
        env,
        [parts, output] { return qpdf_node::assemble(*parts, output); },
        [](Napi::Env env, std::optional<Bytes>&& bytes) -> Napi::Value {
          if (!bytes) {
            return env.Undefined();
          }
          return toBuffer(env, std::move(*bytes));
        });
  } catch (const Error& error) {
    return rejectedPromise(env, error);
  }
}

Napi::Value QpdfVersion(const Napi::CallbackInfo& info) {
  return Napi::String::New(info.Env(), qpdf_node::qpdfVersion());
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  auto* state = new AddonState();
  state->documentConstructor = Napi::Persistent(NativeDocument::Define(env));
  env.SetInstanceData(state);

  exports.Set("open", Napi::Function::New(env, Open, "open"));
  exports.Set("assemble", Napi::Function::New(env, Assemble, "assemble"));
  exports.Set("qpdfVersion", Napi::Function::New(env, QpdfVersion, "qpdfVersion"));
  return exports;
}

}  // namespace

NODE_API_MODULE(qpdf_node, Init)
