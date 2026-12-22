// CI and both Docker images must run a Node release that still gets
// security fixes (issue #174: they stayed on Node 20 past its April 2026
// end-of-life). The versions are read from the files themselves, so a bump
// that misses one of them fails here. So does a release that has since
// reached end-of-life: this test starts failing on its own on that date,
// which is the reminder to move to the next LTS. Deploys need this job, so
// from then on main does not deploy until the version is bumped.
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "../..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

// End-of-life dates of the LTS lines, from https://nodejs.org/en/about/previous-releases.
// Moving to a release not listed here means adding its date.
const LTS_END_OF_LIFE = {
  20: "2026-04-30",
  22: "2027-04-30",
  24: "2028-04-30",
};

// Local development too (issue #203): without these, tests ran on whatever
// Node a developer had installed (22 on at least one machine), and a
// difference between majors showed up only in CI. `.nvmrc` is read by
// nvm and fnm; `engines` makes npm warn on any other major. The README says
// which major to use, so it is checked too.
const ENGINE_FILES = ["package.json", "vaalikone-frontend/package.json"];
const LOCKFILES = ["package-lock.json", "vaalikone-frontend/package-lock.json"];

// The major an engines range names, or NaN unless it is one whole major,
// written as npm reads it: 24, ^24, 24.x or >=24 <25 (with or without .0.0).
// No leading zeros (npm rejects ^024) and no minor floor (^24.99 would rule
// out every real Node 24).
function engineMajor(range) {
  const n = "(0|[1-9]\\d*)";
  const m = String(range).match(
    new RegExp(`^(?:\\^?${n}(?:\\.0){0,2}|${n}\\.x|>=${n}(?:\\.0){0,2} <${n}(?:\\.0){0,2})$`)
  );
  const major = m && (m[1] ?? m[2] ?? (Number(m[4]) === Number(m[3]) + 1 ? m[3] : undefined));
  return major === undefined || major === null ? NaN : Number(major);
}

function nodeMajors() {
  const majors = [];
  if (fs.existsSync(path.join(ROOT, ".nvmrc"))) {
    const m = read(".nvmrc").trim().match(/^v?(\d+)$/);
    majors.push({ where: ".nvmrc", major: m ? Number(m[1]) : NaN });
  }
  for (const file of [...ENGINE_FILES, ...LOCKFILES]) {
    const json = JSON.parse(read(file));
    const range = (file.endsWith("lock.json") ? json.packages?.[""]?.engines : json.engines)?.node;
    if (range === undefined) continue;
    majors.push({ where: file, major: engineMajor(range) });
  }
  for (const m of read("README.md").matchAll(/\bNode(?:\.js)? (\d+)\b/g)) {
    majors.push({ where: "README.md", major: Number(m[1]) });
  }
  for (const m of read(".github/workflows/ci-cd.yml").matchAll(/node-version:\s*["']?(\d+)/g)) {
    majors.push({ where: ".github/workflows/ci-cd.yml", major: Number(m[1]) });
  }
  for (const file of ["Dockerfile", "vaalikone-frontend/Dockerfile"]) {
    for (const m of read(file).matchAll(/^FROM\s+node:(\d+)/gim)) {
      majors.push({ where: file, major: Number(m[1]) });
    }
  }
  return majors;
}

describe("Node.js runtime version", () => {
  const majors = nodeMajors();

  test("CI jobs and both Dockerfiles each pin a Node version", () => {
    const where = majors.map((m) => m.where);
    expect(where).toContain(".github/workflows/ci-cd.yml");
    expect(where).toContain("Dockerfile");
    expect(where).toContain("vaalikone-frontend/Dockerfile");
  });

  test("local development pins it too: .nvmrc, and engines in both package.json files and their lockfiles", () => {
    const where = majors.map((m) => m.where);
    for (const file of [".nvmrc", "README.md", ...ENGINE_FILES, ...LOCKFILES]) expect(where).toContain(file);
  });

  test.each([
    ["24", 24], ["^24", 24], ["^24.0.0", 24], ["24.x", 24], [">=24 <25", 24], [">=24.0.0 <25.0.0", 24],
    [">=24", NaN], [">=24 <26", NaN], ["^24 || ^26", NaN], ["~24", NaN], ["^024", NaN], ["^24.99", NaN],
  ])("engines range %s reads as major %s", (range, expected) => {
    expect(engineMajor(range)).toEqual(expected);
  });

  test("each pin names a single major", () => {
    for (const { where, major } of majors) expect({ where, major: Number.isInteger(major) }).toEqual({ where, major: true });
  });

  // CI has to test the same runtime the images ship.
  test("all of them use the same major version", () => {
    expect(new Set(majors.map((m) => m.major)).size).toBe(1);
  });

  const distinct = [...new Map(majors.map((m) => [`${m.where} ${m.major}`, [m.where, m.major]])).values()];

  test.each(distinct)("%s uses a supported LTS release (Node %i)", (_where, major) => {
    const eol = LTS_END_OF_LIFE[major];
    expect(eol).toBeDefined();
    expect(Date.now()).toBeLessThan(new Date(`${eol}T23:59:59Z`).getTime());
  });
});

// The workflow's actions run on a Node runtime of their own, named in each
// action's action.yml (`using: node20`). These majors still run on Node 20.
const NODE20_ACTION_MAJORS = {
  "actions/checkout": 4,
  "actions/setup-node": 4,
  "actions/upload-artifact": 5,
};

describe("GitHub Actions runtime", () => {
  const uses = [...read(".github/workflows/ci-cd.yml").matchAll(/uses:\s*([\w-]+\/[\w-]+)@v(\d+)/g)].map((m) => [
    m[1],
    Number(m[2]),
  ]);
  const distinct = [...new Map(uses.map((u) => [u.join("@"), u])).values()];

  test("the workflow uses actions", () => {
    expect(uses.length).toBeGreaterThan(0);
  });

  test.each(distinct)("%s@v%i does not run on the Node 20 action runtime", (action, major) => {
    const lastNode20 = NODE20_ACTION_MAJORS[action];
    if (lastNode20 !== undefined) expect(major).toBeGreaterThan(lastNode20);
  });
});
