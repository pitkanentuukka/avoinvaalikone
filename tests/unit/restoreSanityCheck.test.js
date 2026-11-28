// The sanity check after a restore in scripts/backup/restore.md (#171) is run
// by hand during an outage, so its commands must work as written. It used to
// say to run curl in a backend container, whose image (node:*-alpine) has no
// curl. The test runs the section's bash block under /bin/sh with a stub
// `docker` that behaves like `docker compose exec <service> <argv…>`, and
// checks that each backend command uses a program the image is known to have.
// Inside the "container" only the stubs are on PATH, so a program the test
// doesn't know about fails instead of running on the host. A separate test
// has busybox wget parse the doc's flags; it is skipped without busybox.
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "../..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const COMPOSE_FILES = ["-f", "docker-compose.yml", "-f", "docker-compose.prod.yml"];
const LIVE = "postgresql://vaalikone:pw@db:5432/vaalikone";

// The text between the restore's bash block and the drill.
function sanitySection() {
  const intro = read("scripts/backup/restore.md").split(/^## /m)[0];
  return intro.slice(intro.indexOf("```", intro.indexOf("```bash") + 3) + 3);
}

// The backend service's healthcheck in docker-compose.yml: ["CMD", program, …].
function backendHealthcheck() {
  const backend = read("docker-compose.yml").split(/^ {2}backend:.*$/m)[1].split(/^ {2}\S/m)[0];
  const test = backend.match(/^\s+test:\s*(\[.*\])\s*$/m);
  if (!test) throw new Error("docker-compose.yml: no healthcheck test in the backend service");
  const argv = JSON.parse(test[1]);
  if (argv[0] !== "CMD") throw new Error(`unexpected healthcheck form: ${test[1]}`);
  return argv.slice(1);
}

// Programs the backend image is known to have: node, and what its
// healthcheck runs (which production probes every 30 s).
const BACKEND_PROGRAMS = new Set(["node", backendHealthcheck()[0]]);
const HEALTH_URL = backendHealthcheck().find((a) => a.startsWith("http"));

const BUSYBOX = ["/usr/bin/busybox", "/bin/busybox"].find((p) => fs.existsSync(p)) ?? "";

// Only the stubs are on PATH in the "container"; the stubs themselves need
// the host's tools.
const RECORDER = `#!/bin/sh
PATH=/usr/bin:/bin
{ echo "== $(basename "$0") \${STUB_SERVICE:-host}"; for a; do printf '%s\\n' "$a"; done; } >> "$STUB_LOG"
`;

const DOCKER_STUB = `#!/bin/sh
{ echo "== docker host"; for a; do printf '%s\\n' "$a"; done; } >> "$STUB_LOG"
while [ $# -gt 0 ] && [ "$1" != exec ]; do shift; done
[ $# -eq 0 ] && exit 0
shift
# exec's own options, then the service.
while :; do
  case $1 in
    --index|-u|--user|-w|--workdir|-e|--env) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
service=$1
shift
# The backup container's sh is busybox's.
if [ "$1" = sh ]; then
  shift
  if [ -n "$STUB_BUSYBOX" ]; then set -- "$STUB_BUSYBOX" sh "$@"; else set -- /bin/sh "$@"; fi
fi
exec /usr/bin/env PATH="$STUB_BIN" STUB_SERVICE="$service" DATABASE_URL="$STUB_DB_URL" "$@"
`;

function runBlock(block) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-sanity-"));
  try {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    for (const name of ["wget", "curl", "psql", "node"]) {
      fs.writeFileSync(path.join(bin, name), RECORDER, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(bin, "docker"), DOCKER_STUB, { mode: 0o755 });
    const log = path.join(dir, "log");
    fs.writeFileSync(log, "");
    const env = {
      PATH: `${bin}:/usr/bin:/bin`,
      STUB_BIN: bin,
      STUB_BUSYBOX: BUSYBOX,
      STUB_LOG: log,
      STUB_DB_URL: LIVE,
      DATABASE_URL: "postgresql://host/wrong",
    };
    const res = spawnSync("/bin/sh", ["-c", block], { env, cwd: dir, encoding: "utf8" });
    const calls = fs.readFileSync(log, "utf8").split(/^== /m).filter(Boolean).map((chunk) => {
      const [head, ...args] = chunk.replace(/\n$/, "").split("\n");
      const [name, where] = head.split(" ");
      return { name, where, args };
    });
    return { res, calls };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("restore.md sanity check (#171)", () => {
  const block = sanitySection().match(/```bash\n([\s\S]*?)```/)?.[1];

  test("gives the commands as a bash block", () => {
    expect(block).toBeDefined();
  });

  const { res, calls } = block ? runBlock(block) : { res: {}, calls: [] };
  const docker = calls.filter((c) => c.name === "docker");
  const inContainer = calls.filter((c) => c.name !== "docker");

  test("runs as written", () => {
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
  });

  test("every docker command uses both compose files", () => {
    expect(docker.length).toBeGreaterThan(0);
    for (const c of docker) expect(c.args.slice(0, 5)).toEqual(["compose", ...COMPOSE_FILES]);
  });

  // `exec backend` reaches only the first replica.
  test("checks every backend replica's health", () => {
    const ps = docker.map((c) => c.args.slice(5)).filter((a) => a[0] === "ps");
    expect(ps).toEqual([["ps", "backend"]]);
  });

  test("backend commands use only programs the backend image has", () => {
    const backend = inContainer.filter((c) => c.where === "backend");
    expect(backend.length).toBeGreaterThan(0);
    for (const c of backend) expect(BACKEND_PROGRAMS).toContain(c.name);
  });

  test("the health check fetches the URL the compose healthcheck probes, and prints it", () => {
    const wget = inContainer.filter((c) => c.where === "backend" && c.name === "wget");
    expect(wget).toHaveLength(1);
    expect(wget[0].args.at(-1)).toBe(HEALTH_URL);
    // -O- prints the body; --spider, as in the healthcheck, prints nothing.
    expect(wget[0].args.join(" ")).toMatch(/-q?O ?-(\s|$)|--output-document=-/);
  });

  // The stub accepts any flags; busybox wget, the backend image's, must
  // parse them. Every argument that isn't an option becomes a closed local
  // port, and it runs in a scratch directory, so a broken doc can't make a
  // real request or leave a file behind. An unknown flag prints the usage.
  (BUSYBOX ? test : test.skip)("busybox wget accepts the health check's flags", () => {
    const [wget] = inContainer.filter((c) => c.name === "wget");
    const args = wget.args.map((a) => (a.startsWith("-") ? a : "http://127.0.0.1:1/"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-sanity-wget-"));
    try {
      const res = spawnSync(BUSYBOX, ["wget", ...args], { cwd: dir, encoding: "utf8", timeout: 5000 });
      expect(res.stderr).not.toMatch(/unrecognized option|invalid option|^Usage:/m);
      expect(res.stderr).toMatch(/can't connect/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the candidate count runs psql in the backup container on its database", () => {
    const psql = inContainer.filter((c) => c.name === "psql");
    expect(psql).toHaveLength(1);
    expect(psql[0].where).toBe("backup");
    expect(psql[0].args[0]).toBe(LIVE);
    expect(psql[0].args.slice(1)).toEqual(["-c", "SELECT count(*) FROM candidates"]);
  });

  test("nothing runs on the host but docker", () => {
    for (const c of inContainer) expect(c.where).not.toBe("host");
  });
});
