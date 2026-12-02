// Both image builds must run without avoidable warnings (issue #175), since a
// build log full of known warnings hides a new, real one. The Dockerfiles are
// read as text: `npm ci --only=production` makes npm warn "Use --omit=dev",
// and a lowercase `as` in `FROM … as name` trips BuildKit's FromAsCasing check
// (keywords must match the casing of `FROM`).
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "../..");
const DOCKERFILES = ["Dockerfile", "vaalikone-frontend/Dockerfile"];
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

describe.each(DOCKERFILES)("%s", (file) => {
  const text = read(file);
  const instructions = text.split("\n").filter((line) => /^\s*[A-Za-z]/.test(line));

  test("installs without the deprecated npm --only/--production flags", () => {
    for (const line of instructions.filter((l) => /\bnpm\s+(ci|install)\b/.test(l))) {
      expect(line).not.toMatch(/--only[=\s]|--production\b/);
    }
  });

  test("names build stages with uppercase AS, matching FROM", () => {
    for (const line of instructions.filter((l) => /^\s*FROM\s/i.test(l))) {
      expect(line).not.toMatch(/\s(?!AS\s)[Aa][Ss]\s+\S+\s*$/);
    }
  });
});

test("the backend image still omits dev dependencies", () => {
  expect(read("Dockerfile")).toMatch(/^RUN npm ci --omit=dev\b/m);
});
