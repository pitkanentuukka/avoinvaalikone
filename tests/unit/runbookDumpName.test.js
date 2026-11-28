// docs/runbook.md's election-night checklist told the operator to look for
// `postgres/vaalikone-<yesterday>.dump` (#173). backup.sh names dumps
// vaalikone-YYYYMMDD-HHMMSS.dump, so that name never exists; and the nightly
// run is at 03:00 UTC, so on election night the newest one is today's. The
// checklist item must give a command that prints the newest dump, and the
// name it says to expect must match what backup.sh writes on that night.
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "../..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const COMPOSE_FILES = ["-f", "docker-compose.yml", "-f", "docker-compose.prod.yml"];
const BUCKET = "container-bucket";

const item = read("docs/runbook.md").split("\n").find((l) => /^- \[ \].*nightly dump/i.test(l));

// backup.sh's stamp: `date -u +<format>`, rendered here for a given time.
function stampFormat() {
  const m = read("scripts/backup/backup.sh").match(/^STAMP=\$\(date -u \+([^)]+)\)/m);
  if (!m) throw new Error("backup.sh: no STAMP=$(date -u +…)");
  return m[1];
}
const pad = (n) => String(n).padStart(2, "0");
function stamp(d) {
  const fields = { Y: d.getUTCFullYear(), m: pad(d.getUTCMonth() + 1), d: pad(d.getUTCDate()), H: pad(d.getUTCHours()), M: pad(d.getUTCMinutes()), S: pad(d.getUTCSeconds()) };
  return stampFormat().replace(/%([YmdHMS])/g, (_, f) => fields[f]);
}

// The nightly run's hour and minute, from the backup image's crontab.
function nightly() {
  const m = read("scripts/backup/Dockerfile").match(/"(\d+) (\d+) \* \* \* \/usr\/local\/bin\/backup\.sh"/);
  if (!m) throw new Error("Dockerfile: no daily crontab line for backup.sh");
  return { minute: Number(m[1]), hour: Number(m[2]) };
}

// Election night: the evening, UTC, after that day's nightly run.
const NIGHT = new Date(Date.UTC(2027, 3, 18, 18, 0, 0));
const at = (daysBefore, hour, minute, second) =>
  new Date(Date.UTC(NIGHT.getUTCFullYear(), NIGHT.getUTCMonth(), NIGHT.getUTCDate() - daysBefore, hour, minute, second));
const { hour, minute } = nightly();
// The day's dump is the newest; listed out of order, as a bucket may.
const TONIGHT = `vaalikone-${stamp(at(0, hour, minute, 2))}.dump`;
const LISTING = [at(1, hour, minute, 1), at(0, hour, minute, 2), at(2, hour, minute, 0)]
  .map((d) => `vaalikone-${stamp(d)}.dump`);

const DOCKER_STUB = `#!/bin/sh
while [ $# -gt 0 ] && [ "$1" != exec ]; do shift; done
[ $# -eq 0 ] && exit 0
shift 2
exec env BACKUP_BUCKET="$STUB_BUCKET" "$@"
`;
const RCLONE_STUB = `#!/bin/sh
[ "$1" = lsf ] && [ "$2" = "upcloud:$STUB_BUCKET/postgres/" ] || { echo "rclone stub: unexpected $*" >&2; exit 2; }
printf '%s\\n' $STUB_LISTING
`;

function run(command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runbook-dump-"));
  try {
    fs.writeFileSync(path.join(dir, "docker"), DOCKER_STUB, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "rclone"), RCLONE_STUB, { mode: 0o755 });
    return spawnSync("/bin/sh", ["-c", command], {
      env: { PATH: `${dir}:/usr/bin:/bin`, STUB_BUCKET: BUCKET, STUB_LISTING: LISTING.join(" "), BACKUP_BUCKET: "host-bucket" },
      cwd: dir,
      encoding: "utf8",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("election-night checklist: the nightly dump (#173)", () => {
  test("the item exists", () => {
    expect(item).toBeDefined();
  });

  const commands = [...(item ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const lister = commands.find((c) => c.includes("rclone lsf"));

  test("gives a command that lists the bucket's dumps", () => {
    expect(lister).toBeDefined();
    expect(lister.startsWith(`docker compose ${COMPOSE_FILES.join(" ")} exec backup `)).toBe(true);
  });

  test("the command prints the newest dump's name", () => {
    const res = run(lister);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(TONIGHT);
  });

  // The name to expect, e.g. `vaalikone-<today>-03*.dump`: <today> is the
  // night's date as backup.sh writes it, and * stands for the rest.
  test("the name it says to expect matches tonight's dump", () => {
    const names = commands.filter((c) => /^(postgres\/)?vaalikone-.*\.dump$/.test(c));
    expect(names).toHaveLength(1);
    expect(names[0]).not.toMatch(/yesterday/i);
    const today = stamp(NIGHT).slice(0, 8);
    const pattern = names[0]
      .replace(/^postgres\//, "")
      .split(/(<today>|\*)/)
      .map((part) => (part === "<today>" ? today : part === "*" ? "\\d+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("");
    expect(TONIGHT).toMatch(new RegExp(`^${pattern}$`));
    // Not so loose that yesterday's dump would also pass.
    expect(LISTING.filter((n) => new RegExp(`^${pattern}$`).test(n))).toEqual([TONIGHT]);
  });
});
