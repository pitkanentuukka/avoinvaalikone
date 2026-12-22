// Every image build must run without avoidable warnings (issue #175), since a
// build log full of known warnings hides a new, real one. The Dockerfiles are
// read as text: `npm ci --only=production` makes npm warn "Use --omit=dev",
// and `FROM … as name` trips BuildKit's FromAsCasing check, which wants the
// `AS` keyword in the same case as `FROM`.
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "../..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");

// Every tracked Dockerfile, so a new image is covered without editing a list.
const DOCKERFILES = execFileSync("git", ["ls-files", "--", "Dockerfile", "**/Dockerfile", "*.Dockerfile"], {
  cwd: ROOT,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);

// Instructions with `\` continuations joined and comment lines dropped.
function instructions(text) {
  return text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n")
    .replace(/\\\n/g, " ")
    .split("\n")
    .filter((line) => line.trim());
}

test("finds the backend, frontend and backup Dockerfiles", () => {
  expect(DOCKERFILES).toEqual(
    expect.arrayContaining(["Dockerfile", "vaalikone-frontend/Dockerfile", "scripts/backup/Dockerfile"])
  );
});

describe.each(DOCKERFILES)("%s", (file) => {
  const lines = instructions(read(file));

  test("installs without the deprecated npm --only/--production flags", () => {
    for (const line of lines.filter((l) => /\bnpm\s+(ci|install|i)\b/.test(l))) {
      expect(line).not.toMatch(/--only[=\s]|--production\b/);
    }
    expect(lines.join("\n")).not.toMatch(/\bnpm_config_(only|production)\b/i);
  });

  test("writes the stage keyword AS in the same case as FROM", () => {
    for (const line of lines) {
      const m = line.match(/^\s*(FROM)\s+\S+\s+(as)\s+\S+\s*$/i);
      if (!m) continue;
      const [, from, as] = m;
      const sameCase = (from === from.toUpperCase()) === (as === as.toUpperCase());
      expect({ line, sameCase }).toEqual({ line, sameCase: true });
    }
  });
});

test("the backend image still omits dev dependencies", () => {
  expect(read("Dockerfile")).toMatch(/^RUN npm ci\b.*--omit=dev\b/m);
});
