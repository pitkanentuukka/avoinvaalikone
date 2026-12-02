// The docs quote the public reads' Cache-Control header, and a reader trusts
// the quote over the code (issue #180: scripts/loadtest/README.md left out
// max-age and stale-while-revalidate, which is why UPDATING statuses show up
// at the edge). Every quoted `public, …` header with concrete values must be
// the one publicCache() actually sends; `public, s-maxage=...` placeholders
// are not quotes and don't match.
const fs = require("fs");
const path = require("path");
const { publicCache } = require("../../src/middleware/cacheControl");

const ROOT = path.join(__dirname, "../..");
const DOCS = ["scripts/loadtest/README.md", "docs/scaling.md", "docs/production-readiness.md", "README.md"];

function sentHeader() {
  const headers = {};
  publicCache()({}, { set: (k, v) => (headers[k.toLowerCase()] = v) }, () => {});
  return headers["cache-control"];
}

test("publicCache() sends a header to compare against", () => {
  expect(sentHeader()).toMatch(/^public, /);
});

const quotes = DOCS.filter((f) => fs.existsSync(path.join(ROOT, f))).flatMap((file) =>
  [...fs.readFileSync(path.join(ROOT, file), "utf8").matchAll(/\bpublic,(?:\s+[a-z-]+=\d+,?)+/g)].map((m) => [
    file,
    m[0].replace(/\s+/g, " ").replace(/,$/, ""),
  ])
);

test("the load-test README quotes the header", () => {
  expect(quotes.map(([file]) => file)).toContain("scripts/loadtest/README.md");
});

test.each(quotes)("%s quotes the header publicCache() sends: %s", (_file, quoted) => {
  expect(quoted).toBe(sentHeader());
});
