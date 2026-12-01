import { strict as assert } from "node:assert";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { assemble, openPdf, split } from "../src/index";
import { rejectionOf } from "./helpers/assertions";
import { makeTempDirectory, markerOccurrences, pdfWithMarkers, writePdf } from "./helpers/pdf";

const directory = makeTempDirectory();
after(() => rmSync(directory, { recursive: true, force: true }));

async function pagesIn(bytes: Uint8Array): Promise<number> {
  const pdf = await openPdf(bytes);
  try {
    return pdf.pageCount;
  } finally {
    await pdf.close();
  }
}

describe("assemble", () => {
  it("returns bytes for parts given as bytes, in order, with a bare source as shorthand", async () => {
    const output = await assemble({
      parts: [
        pdfWithMarkers(["A1", "A2"]),
        { source: pdfWithMarkers(["B1", "B2", "B3"]), pages: "3,1" },
      ],
    });

    assert.ok(output instanceof Uint8Array);
    assert.equal(await pagesIn(output), 4);
    assert.deepEqual(markerOccurrences(output), ["A1", "A2", "B3", "B1"]);
  });

  it("allows repeated pages and the whole range grammar", async () => {
    const output = await assemble({
      parts: [{ source: pdfWithMarkers(["A1", "A2", "A3", "A4"]), pages: "2,2,r1,3-2" }],
    });

    assert.equal(await pagesIn(output), 5);
    assert.deepEqual([...new Set(markerOccurrences(output))].sort(), ["A2", "A3", "A4"]);
  });

  it("parses a source that appears twice only once and accepts it twice", async () => {
    const source = pdfWithMarkers(["A1", "A2"]);

    const output = await assemble({
      parts: [{ source, pages: "1" }, { source, pages: "2" }, source],
    });

    assert.equal(await pagesIn(output), 4);
    assert.deepEqual(markerOccurrences(output), ["A1", "A2"]);
  });

  it("takes an opened Pdf as a part without parsing it again", async () => {
    const pdf = await openPdf(pdfWithMarkers(["A1", "A2", "A3"]));
    try {
      const output = await assemble({
        parts: [{ source: pdf, pages: "3" }, pdfWithMarkers(["B1"]), { source: pdf, pages: "1-2" }],
      });

      assert.deepEqual(markerOccurrences(output), ["A3", "B1", "A1", "A2"]);
      assert.equal((await assemble({ parts: [pdf] })).length > 0, true);
    } finally {
      await pdf.close();
    }
  });

  it("mixes bytes, paths and opened documents", async () => {
    const path = writePdf(directory, "mix.pdf", ["P1", "P2"]);
    const pdf = await openPdf({ path });
    try {
      const output = await assemble({
        parts: [
          pdfWithMarkers(["B1"]),
          { source: { path }, pages: "2" },
          { source: pdf, pages: "1" },
        ],
      });

      assert.deepEqual(markerOccurrences(output), ["B1", "P2", "P1"]);
    } finally {
      await pdf.close();
    }
  });

  it("copies byte sources before it returns", async () => {
    const first = Buffer.from(pdfWithMarkers(["A1"]));
    const pending = assemble({ parts: [first, pdfWithMarkers(["B1"])] });
    first.fill(0);

    assert.deepEqual(markerOccurrences(await pending), ["A1", "B1"]);
  });

  it("serializes concurrent assemblies on one Pdf and gives each its own result", async () => {
    const pdf = await openPdf(pdfWithMarkers(["A1", "A2", "A3", "A4"]));
    try {
      const outputs = await Promise.all(
        ["1", "2", "3", "4", "4,3", "1-4"].map((pages) =>
          assemble({ parts: [{ source: pdf, pages }] }),
        ),
      );

      assert.deepEqual(
        outputs.map((output) => markerOccurrences(output)),
        [["A1"], ["A2"], ["A3"], ["A4"], ["A4", "A3"], ["A1", "A2", "A3", "A4"]],
      );
    } finally {
      await pdf.close();
    }
  });

  it("finishes an assembly that started before close()", async () => {
    const pdf = await openPdf(pdfWithMarkers(["A1", "A2"]));
    const pending = assemble({ parts: [pdf] });
    await pdf.close();

    assert.deepEqual(markerOccurrences(await pending), ["A1", "A2"]);
  });

  describe("output", () => {
    it("writes a file atomically and resolves with nothing", async () => {
      const output = join(directory, "written.pdf");

      const result = await assemble({
        parts: [{ source: pdfWithMarkers(["A1", "A2"]), pages: "2" }],
        output,
      });

      assert.equal(result, undefined);
      assert.deepEqual(markerOccurrences(readFileSync(output)), ["A2"]);
      assert.deepEqual(
        readdirSync(directory).filter((name) => name.includes(".tmp-")),
        [],
      );
    });

    it("refuses to overwrite a file a part was opened from, including through an opened Pdf", async () => {
      const path = writePdf(directory, "self.pdf", ["A1", "A2"]);
      const before = readFileSync(path);

      const direct = await rejectionOf(assemble({ parts: [{ source: { path } }], output: path }));
      assert.equal(direct.code, "INVALID_ARGUMENT");
      assert.equal(direct.field, "output");
      assert.equal(direct.partIndex, 0);

      const pdf = await openPdf({ path });
      try {
        const viaHandle = await rejectionOf(
          assemble({ parts: [pdfWithMarkers(["B1"]), { source: pdf, pages: "1" }], output: path }),
        );
        assert.equal(viaHandle.field, "output");
        assert.equal(viaHandle.partIndex, 1);
      } finally {
        await pdf.close();
      }
      assert.deepEqual(readFileSync(path), before);
    });

    it("leaves no file behind when the assembly fails", async () => {
      const output = join(directory, "never.pdf");

      await rejectionOf(
        assemble({ parts: [{ source: pdfWithMarkers(["A1"]), pages: "9" }], output }),
      );

      assert.equal(existsSync(output), false);
      assert.deepEqual(
        readdirSync(directory).filter((name) => name.includes(".tmp-")),
        [],
      );
    });

    it("rejects an output directory that does not exist with the path and field", async () => {
      const output = join(directory, "no-such-directory", "out.pdf");

      const error = await rejectionOf(assemble({ parts: [pdfWithMarkers(["A1"])], output }));

      assert.equal(error.code, "OPERATION_FAILED");
      assert.equal(error.field, "output");
      assert.equal(error.path, output);
    });
  });

  describe("errors name what failed", () => {
    it("rejects an empty parts array", async () => {
      const error = await rejectionOf(assemble({ parts: [] }));

      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.equal(error.field, "parts");
    });

    it("rejects options that are not an object, and parts that are not an array", async () => {
      assert.equal((await rejectionOf(assemble(undefined as never))).code, "INVALID_ARGUMENT");
      const error = await rejectionOf(assemble({ parts: "a.pdf" } as never));
      assert.equal(error.field, "parts");
    });

    it("names a part that is not a source", async () => {
      const error = await rejectionOf(assemble({ parts: [pdfWithMarkers(["A1"]), 42 as never] }));

      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.equal(error.field, "source");
      assert.equal(error.partIndex, 1);
    });

    it("names empty bytes", async () => {
      const error = await rejectionOf(assemble({ parts: [new Uint8Array(0)] }));

      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.equal(error.field, "source");
      assert.equal(error.partIndex, 0);
    });

    it("names the part whose bytes are not a PDF", async () => {
      const error = await rejectionOf(
        assemble({ parts: [pdfWithMarkers(["A1"]), Buffer.from("not a pdf")] }),
      );

      assert.equal(error.code, "OPERATION_FAILED");
      assert.equal(error.field, "source");
      assert.equal(error.partIndex, 1);
    });

    it("names the part whose file cannot be read, with its path", async () => {
      const path = join(directory, "missing.pdf");

      const error = await rejectionOf(assemble({ parts: [{ source: { path } }] }));

      assert.equal(error.code, "OPERATION_FAILED");
      assert.equal(error.field, "source");
      assert.equal(error.partIndex, 0);
      assert.equal(error.path, path);
    });

    it("names the part with bad range syntax", async () => {
      const error = await rejectionOf(
        assemble({
          parts: [pdfWithMarkers(["A1"]), { source: pdfWithMarkers(["B1"]), pages: "2-" }],
        }),
      );

      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.equal(error.field, "pages");
      assert.equal(error.partIndex, 1);
    });

    it("reports the page and the page count when a page is out of bounds", async () => {
      const error = await rejectionOf(
        assemble({ parts: [{ source: pdfWithMarkers(["A1", "A2", "A3"]), pages: "1,9" }] }),
      );

      assert.equal(error.code, "OPERATION_FAILED");
      assert.equal(error.field, "pages");
      assert.equal(error.partIndex, 0);
      assert.equal(error.page, 9);
      assert.equal(error.pageCount, 3);
    });

    it("names a closed Pdf", async () => {
      const pdf = await openPdf(pdfWithMarkers(["A1"]));
      await pdf.close();

      const error = await rejectionOf(assemble({ parts: [pdfWithMarkers(["B1"]), pdf] }));

      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.equal(error.field, "source");
      assert.equal(error.partIndex, 1);
      assert.match(error.message, /closed/);
    });

    it("rejects pages that are not a string", async () => {
      const error = await rejectionOf(
        assemble({ parts: [{ source: pdfWithMarkers(["A1"]), pages: [1] as never }] }),
      );

      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.equal(error.field, "pages");
      assert.equal(error.partIndex, 0);
    });
  });
});

describe("split", () => {
  it("returns one chunk per page with zero-padded labels and the original page numbers", async () => {
    const markers = Array.from({ length: 10 }, (_, index) => `A${index + 1}`);

    const chunks = await split(pdfWithMarkers(markers));

    assert.equal(chunks.length, 10);
    assert.deepEqual(
      chunks.slice(0, 2).map(({ index, first, last, label }) => ({ index, first, last, label })),
      [
        { index: 1, first: 1, last: 1, label: "01" },
        { index: 2, first: 2, last: 2, label: "02" },
      ],
    );
    assert.equal(chunks[9]?.label, "10");
    assert.deepEqual(markerOccurrences(chunks[6]!.bytes), ["A7"]);
  });

  it("groups pages with pagesPerFile and labels each chunk by its number", async () => {
    const chunks = await split(pdfWithMarkers(["A1", "A2", "A3", "A4", "A5"]), { pagesPerFile: 2 });

    assert.deepEqual(
      chunks.map(({ index, first, last, label }) => ({ index, first, last, label })),
      [
        { index: 1, first: 1, last: 2, label: "1" },
        { index: 2, first: 3, last: 4, label: "2" },
        { index: 3, first: 5, last: 5, label: "3" },
      ],
    );
    assert.deepEqual(markerOccurrences(chunks[1]!.bytes), ["A3", "A4"]);
  });

  it("splits an opened Pdf and leaves it open", async () => {
    const pdf = await openPdf(pdfWithMarkers(["A1", "A2"]));
    try {
      assert.equal((await split(pdf)).length, 2);
      assert.equal((await split(pdf)).length, 2);
    } finally {
      await pdf.close();
    }
  });

  it("rejects a pagesPerFile that is not a positive integer", async () => {
    for (const pagesPerFile of [0, -1, 1.5, "2"]) {
      const error = await rejectionOf(
        split(pdfWithMarkers(["A1"]), { pagesPerFile: pagesPerFile as never }),
      );
      assert.equal(error.code, "INVALID_ARGUMENT", String(pagesPerFile));
    }
  });

  it("writes nothing to disk", async () => {
    const before = readdirSync(directory).length;
    writeFileSync(join(directory, "marker.txt"), "x");

    await split(pdfWithMarkers(["A1", "A2"]));

    assert.equal(readdirSync(directory).length, before + 1);
  });
});
