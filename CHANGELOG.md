# Changelog

## 0.4.1

### Changed

- Upgraded the bundled qpdf library from 12.4.2 to 12.4.3.
- Included qpdf 12.4.3 security fixes for crafted linearization data and PNG predictor streams.

## 0.4.0

### Breaking changes

- Removed the deprecated `merge`, `mergeBytes`, `splitPages`, and `pageCount` functions. Use
  `assemble`, `openPdf`, `split`, and `planSplit` instead.
- The Windows x64 native package is now `qpdf-node-win32-x64-msvc` without the `@taoche` scope.
