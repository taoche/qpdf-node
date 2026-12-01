#include <algorithm>
#include <atomic>
#include <filesystem>
#include <functional>
#include <mutex>
#include <new>
#include <set>
#include <system_error>

#include <qpdf/Buffer.hh>
#include <qpdf/PDFVersion.hh>
#include <qpdf/QPDF.hh>
#include <qpdf/QPDFPageDocumentHelper.hh>
#include <qpdf/QPDFPageObjectHelper.hh>
#include <qpdf/QPDFWriter.hh>

#include "internal.hh"

namespace qpdf_node {

Error::Error(ErrorKind kind, const std::string& message) : std::runtime_error(message), kind_(kind) {}

Error::Error(ErrorKind kind, const std::string& message, ErrorDetail detail)
    : std::runtime_error(message), kind_(kind), detail_(std::move(detail)) {}

namespace internal {

void runGuarded(const std::function<void()>& work) {
  try {
    work();
  } catch (const Error&) {
    throw;
  } catch (const std::bad_alloc&) {
    throw Error(ErrorKind::OperationFailed, "out of memory");
  } catch (const std::exception& error) {
    throw Error(ErrorKind::OperationFailed, error.what());
  } catch (...) {
    throw Error(ErrorKind::OperationFailed, "unknown error inside qpdf");
  }
}

}  // namespace internal

class Document::Impl {
 public:
  // Declaration order matters: qpdf reads `bytes` for as long as `qpdf` is
  // alive, so `bytes` is declared first and destroyed last.
  Bytes bytes;
  QPDF qpdf;
  // Every page, in document order, found once when the document is opened.
  std::vector<QPDFPageObjectHelper> pages;
  std::mutex mutex;

  Impl() { qpdf.setSuppressWarnings(true); }

  void loadPages() { pages = QPDFPageDocumentHelper(qpdf).getAllPages(); }
};

Document::Document(std::unique_ptr<Impl> impl, std::uint32_t page_count, std::string path)
    : impl_(std::move(impl)), page_count_(page_count), path_(std::move(path)) {}

Document::~Document() = default;

std::shared_ptr<Document> Document::openMemory(
    const std::uint8_t* data, std::size_t size, const std::string& password) {
  return openMemory(Bytes(data, data + size), password);
}

std::shared_ptr<Document> Document::openMemory(Bytes bytes, const std::string& password) {
  if (bytes.empty()) {
    throw Error(ErrorKind::InvalidArgument, "PDF bytes must not be empty. byteLength=0");
  }
  std::shared_ptr<Document> document;
  internal::runGuarded([&] {
    auto impl = std::make_unique<Impl>();
    impl->bytes = std::move(bytes);
    impl->qpdf.processMemoryFile(
        "input bytes",
        reinterpret_cast<const char*>(impl->bytes.data()),
        impl->bytes.size(),
        password.empty() ? nullptr : password.c_str());
    impl->loadPages();
    auto page_count = static_cast<std::uint32_t>(impl->pages.size());
    document.reset(new Document(std::move(impl), page_count, std::string()));
  });
  return document;
}

std::shared_ptr<Document> Document::openFile(const std::string& path, const std::string& password) {
  std::shared_ptr<Document> document;
  internal::runGuarded([&] {
    auto impl = std::make_unique<Impl>();
    impl->qpdf.processFile(path.c_str(), password.empty() ? nullptr : password.c_str());
    impl->loadPages();
    auto page_count = static_cast<std::uint32_t>(impl->pages.size());
    document.reset(new Document(std::move(impl), page_count, path));
  });
  return document;
}

namespace {

// Pages taken from one document, in output order. Pages are 1-based.
struct PageSelection {
  std::shared_ptr<Document> document;
  std::vector<std::uint32_t> pages;
};

// Checks the selections and locks every distinct document they use. Locks are
// taken in address order, so two assemblies over the same documents cannot
// deadlock.
std::vector<std::unique_lock<std::mutex>> lockDocuments(const std::vector<PageSelection>& selections) {
  if (selections.empty()) {
    throw Error(ErrorKind::InvalidArgument, "selections must not be empty");
  }
  std::vector<Document*> documents;
  for (std::size_t index = 0; index < selections.size(); ++index) {
    const PageSelection& selection = selections[index];
    if (!selection.document) {
      throw Error(ErrorKind::InvalidArgument, "selection has no document. index=" + std::to_string(index));
    }
    if (selection.pages.empty()) {
      throw Error(ErrorKind::InvalidArgument, "pages must not be empty. index=" + std::to_string(index));
    }
    for (std::uint32_t page : selection.pages) {
      if (page < 1 || page > selection.document->pageCount()) {
        throw Error(
            ErrorKind::InvalidArgument,
            "page must be between 1 and pageCount. page=" + std::to_string(page) +
                ", pageCount=" + std::to_string(selection.document->pageCount()) +
                ", index=" + std::to_string(index));
      }
    }
    documents.push_back(selection.document.get());
  }
  std::sort(documents.begin(), documents.end());
  documents.erase(std::unique(documents.begin(), documents.end()), documents.end());

  std::vector<std::unique_lock<std::mutex>> locks;
  for (Document* document : documents) {
    locks.emplace_back(document->impl().mutex);
  }
  return locks;
}

// Copies the selected pages into a new PDF and writes it. `configureOutput` picks
// the destination; `collectOutput` runs after the write, still under the locks.
// qpdf copies pages lazily: stream data is read from the source documents while
// the output is written, so the source locks are held until the write is done.
void writeSelections(
    const std::vector<PageSelection>& selections,
    const std::function<void(QPDFWriter&)>& configureOutput,
    const std::function<void(QPDFWriter&)>& collectOutput) {
  auto locks = lockDocuments(selections);

  QPDF output;
  output.setSuppressWarnings(true);
  output.emptyPDF();
  QPDFPageDocumentHelper output_pages(output);
  PDFVersion version;
  for (const PageSelection& selection : selections) {
    Document::Impl& source = selection.document->impl();
    version.updateIfGreater(source.qpdf.getVersionAsPDFVersion());
    for (std::uint32_t page : selection.pages) {
      // For a page of another document qpdf first pushes inherited page
      // attributes (/Resources, /MediaBox, ...) down onto the page, then copies
      // the page and everything it references. A page that was already added is
      // shallow-copied rather than added twice.
      output_pages.addPage(source.pages[page - 1], false);
    }
  }

  QPDFWriter writer(output);
  writer.setMinimumPDFVersion(version);
  // Keep streams exactly as they are in the source: no recompression, no decoding.
  writer.setStreamDataMode(qpdf_s_preserve);
  // A newline before every `endstream`, as the PDF specification asks.
  writer.setNewlineBeforeEndstream(true);
  // The same input and page list always produce the same bytes.
  writer.setDeterministicID(true);
  configureOutput(writer);
  writer.write();
  collectOutput(writer);
}

std::atomic<std::uint64_t> temporary_counter{0};

Bytes writeToMemory(const std::vector<PageSelection>& selections) {
  Bytes result;
  writeSelections(
      selections,
      [](QPDFWriter& writer) { writer.setOutputMemory(); },
      [&](QPDFWriter& writer) {
        std::shared_ptr<Buffer> buffer = writer.getBufferSharedPointer();
        result.assign(buffer->getBuffer(), buffer->getBuffer() + buffer->getSize());
      });
  return result;
}

// Writes beside `final_path`, then renames into place, so readers never see a
// half-written output and a failure never touches an existing file.
void writeToFile(const std::vector<PageSelection>& selections, const std::string& final_path) {
  namespace fs = std::filesystem;
  std::string temporary_path = final_path + ".tmp-" + std::to_string(temporary_counter.fetch_add(1));
  auto fail = [&](const std::string& message) {
    return Error(
        ErrorKind::OperationFailed,
        message + ". output=" + final_path,
        ErrorDetail{Field::Output, {}, final_path, {}, {}});
  };
  try {
    writeSelections(
        selections,
        [&](QPDFWriter& writer) { writer.setOutputFilename(temporary_path.c_str()); },
        [](QPDFWriter&) {});
    std::error_code error;
    fs::rename(temporary_path, final_path, error);
    if (error) {
      throw fail("could not move the output into place: " + error.message());
    }
  } catch (const Error&) {
    std::error_code ignored;
    fs::remove(temporary_path, ignored);
    throw;
  } catch (const std::exception& cause) {
    std::error_code ignored;
    fs::remove(temporary_path, ignored);
    throw fail(cause.what());
  }
}

[[noreturn]] void rethrowAt(const Error& cause, Field field, std::uint32_t part_index, const std::string& label) {
  ErrorDetail detail = cause.detail();
  detail.field = field;
  detail.part_index = part_index;
  throw Error(cause.kind(), label + ": " + cause.what(), std::move(detail));
}

}  // namespace

std::optional<Bytes> assemble(const std::vector<Part>& parts, const std::optional<std::string>& output_path) {
  namespace fs = std::filesystem;
  if (parts.empty()) {
    throw Error(
        ErrorKind::InvalidArgument,
        "assemble requires at least one part. parts=[]",
        ErrorDetail{Field::Parts, {}, {}, {}, {}});
  }

  std::vector<PageSelection> selections;
  for (std::uint32_t index = 0; index < parts.size(); ++index) {
    const Part& part = parts[index];
    const std::string label = "parts[" + std::to_string(index) + "]";
    if (!part.document) {
      throw Error(
          ErrorKind::InvalidArgument,
          label + " has no document",
          ErrorDetail{Field::Source, index, {}, {}, {}});
    }
    if (output_path && !part.document->path().empty()) {
      std::error_code ignored;
      if (fs::exists(*output_path, ignored) && fs::equivalent(part.document->path(), *output_path, ignored)) {
        throw Error(
            ErrorKind::InvalidArgument,
            label + " is the output file. output=" + *output_path,
            ErrorDetail{Field::Output, index, *output_path, {}, {}});
      }
    }

    std::vector<std::uint32_t> pages;
    if (part.pages) {
      try {
        pages = PageRange::parse(*part.pages).resolve(part.document->pageCount());
      } catch (const Error& cause) {
        rethrowAt(cause, Field::Pages, index, label + ".pages");
      }
    } else {
      for (std::uint32_t page = 1; page <= part.document->pageCount(); ++page) {
        pages.push_back(page);
      }
    }
    if (!pages.empty()) {
      selections.push_back(PageSelection{part.document, std::move(pages)});
    }
  }
  if (selections.empty()) {
    throw Error(
        ErrorKind::OperationFailed,
        "assemble has no pages to write",
        ErrorDetail{Field::Parts, {}, {}, {}, {}});
  }

  std::optional<Bytes> result;
  internal::runGuarded([&] {
    if (output_path) {
      writeToFile(selections, *output_path);
    } else {
      result = writeToMemory(selections);
    }
  });
  return result;
}

std::string qpdfVersion() { return QPDF::QPDFVersion(); }

}  // namespace qpdf_node
