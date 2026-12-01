// Prints the GitHub release notes for a tag:
//   node scripts/release-notes.mjs v0.3.0
// The notes list the packages published at that version and the commits since
// the previous version tag.
import { execFileSync } from "node:child_process";

import { platforms, readSourceManifest } from "./release-lib.mjs";

const tag = process.argv[2];
if (!/^v\d+\.\d+\.\d+(-.+)?$/.test(tag ?? "")) {
  throw new Error(`Usage: release-notes.mjs vX.Y.Z. tag=${tag}`);
}
const version = tag.slice(1);

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

const tags = git("tag", "--list", "v*", "--sort=-v:refname").split("\n").filter(Boolean);
const previous = tags[tags.indexOf(tag) + 1];
const commits = git(
  "log",
  "--no-merges",
  "--pretty=format:- %s (%h)",
  previous ? `${previous}..${tag}` : tag,
);

const packages = [readSourceManifest().name, ...platforms.map((platform) => platform.name)];
const lines = [
  `\`npm install qpdf-node@${version}\``,
  "",
  `Published at ${version}: ${packages.map((name) => `\`${name}\``).join(", ")}.`,
  "",
  "## Changes",
  "",
  commits === "" ? "- No changes since the previous version." : commits,
];
if (previous) {
  lines.push(
    "",
    `**Full changelog**: https://github.com/taoche/qpdf-node/compare/${previous}...${tag}`,
  );
}
console.log(lines.join("\n"));
