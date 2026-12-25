# pdf.js (vendored)

Mozilla pdf.js, `pdfjs-dist@6.5.438`, legacy build (supports Chrome 120, the
manifest's `minimum_chrome_version`). Apache-2.0, see `LICENSE`.

Files, copied unmodified from the npm tarball's `legacy/build/`:

- `pdf.min.mjs`: the library (ES module), loaded on demand by
  `src/sidepanel/pdf-text.js` only when the open tab is a PDF.
- `pdf.worker.min.mjs`: its worker, started from this extension's own URL.

Used for text extraction only (no rendering, no eval: `isEvalSupported: false`).
Nothing is fetched from a CDN; both files ship inside the extension package, as
the Chrome Web Store's no-remote-code rule requires. cmaps/standard fonts/wasm
are left out: text extraction of normal PDFs does not need them (CJK PDFs with
non-Unicode CID encodings may extract poorly).

Update: `npm pack pdfjs-dist@<v>`, copy the two files + LICENSE, bump the version here.
