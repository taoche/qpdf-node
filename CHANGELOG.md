# Changelog

## 0.4.0

### Breaking changes

- Removed the deprecated `merge`, `mergeBytes`, `splitPages`, and `pageCount` functions. Use
  `assemble`, `openPdf`, `split`, and `planSplit` instead.
- The Windows x64 native package is now `qpdf-node-win32-x64-msvc` without the `@taoche` scope.
