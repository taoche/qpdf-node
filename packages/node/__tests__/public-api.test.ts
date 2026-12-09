import { strict as assert } from "node:assert";
import { test } from "node:test";

import * as qpdf from "../src/index";

const removedFunctions = ["merge", "mergeBytes", "splitPages", "pageCount"];

test("does not expose deprecated compatibility functions", () => {
  assert.deepEqual(
    Object.keys(qpdf).filter((name) => removedFunctions.includes(name)),
    [],
  );
});
