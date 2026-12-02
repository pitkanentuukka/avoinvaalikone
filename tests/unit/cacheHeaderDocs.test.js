// The docs quote the public reads' Cache-Control header, and a reader trusts
// the quote over the code (issue #180: scripts/loadtest/README.md left out
// max-age and stale-while-revalidate, which is why UPDATING statuses show up
// at the edge). Every tracked Markdown file (as checked out) is searched for
// a run of Cache-Control directives with concrete values (isQuote); each
// must be the whole header publicCache() actually sends. Placeholders such as
// `public, s-maxage=...` carry no value and don't count.
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { publicCache } = require("../../src/middleware/cacheControl");

const ROOT = path.join(__dirname, "../..");
const DOCS = execFileSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: ROOT, encoding: "utf8" })
  .split("\0")
  .filter((file) => file && fs.existsSync(path.join(ROOT, file)));

// A run of directives: an optional `public,`, then any of the directives a
// header might carry, valued or not, separated by commas or spaces (a quote
// can be split across lines), case-insensitive, so a quote that drops or
// adds a directive is caught whole rather than cut short.
const DIRECTIVES = [
  "max-age", "s-maxage", "stale-while-revalidate", "stale-if-error", "must-revalidate", "proxy-revalidate",
  "immutable", "no-transform", "no-cache", "no-store", "private", "must-understand",
].join("|");
const RUN = new RegExp(`\\b(?:public,\\s*)?(?:(?:${DIRECTIVES})(?:=\\d+)?(?:,\\s*|\\s+|(?=[^\\w-]|$)))+`, "gi");

// A quote of this header: a valued run that starts with `public,`, or has at
// least two valued directives. A lone `s-maxage=600` in prose, or HSTS's or a
// cookie's max-age, isn't one.
const isQuote = (text) => {
  const valued = (text.match(/\b[a-z-]+=\d/gi) || []).length;
  return valued >= 2 || (valued >= 1 && /^public,/i.test(text));
};

function sentHeader() {
  const headers = {};
  publicCache()({}, { set: (k, v) => (headers[k.toLowerCase()] = v) }, () => {});
  return headers["cache-control"];
}

const quotes = DOCS.flatMap((file) =>
  [...fs.readFileSync(path.join(ROOT, file), "utf8").matchAll(RUN)]
    .map((m) => m[0].replace(/\s+/g, " ").trim().replace(/,$/, ""))
    .filter(isQuote)
    .map((quoted) => [file, quoted])
);

test("publicCache() sends a header to compare against", () => {
  expect(sentHeader()).toMatch(/^public, /);
});

test("the docs that quote the header are all searched", () => {
  const files = new Set(quotes.map(([file]) => file));
  for (const file of ["scripts/loadtest/README.md", "docs/scaling.md", "docs/production-readiness.md"]) {
    expect(files).toContain(file);
  }
});

test.each([
  ["public, s-maxage=300"],
  ["max-age=60, s-maxage=300, stale-while-revalidate=600"],
  ["public, max-age=60, s-maxage=300, stale-while-revalidate=600, must-revalidate"],
  ["public,max-age=60,s-maxage=300,stale-while-revalidate=600"],
  ["Public, Max-Age=60, S-Maxage=300, Stale-While-Revalidate=600"],
  ["public, max-age=60, s-maxage=300, stale-while-revalidate=600, no-cache"],
  ["public, max-age=60, s-maxage=300, stale-while-revalidate=600, private"],
])("an incomplete or altered quote is caught whole: %s", (text) => {
  const found = [...`The backend sends \`${text}\` on reads.`.matchAll(RUN)].map((m) => m[0].trim().replace(/,$/, ""));
  expect(found).toEqual([text]);
  expect(text).not.toBe(sentHeader());
});

test.each([
  ["raise `s-maxage=300` to 600 on election night"],
  ["helmet sends `Strict-Transport-Security: max-age=31536000; includeSubDomains`"],
])("a single valued directive in prose is not a quote: %s", (text) => {
  expect([...text.matchAll(RUN)].map((m) => m[0]).filter(isQuote)).toEqual([]);
});

test.each(quotes)("%s quotes the header publicCache() sends: %s", (_file, quoted) => {
  expect(quoted).toBe(sentHeader());
});
