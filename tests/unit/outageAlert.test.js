// Issue #184: store errors never reach the Express error handler (the
// limiters fail open), and there's no console capture, so a Redis outage
// produced no Sentry event at all; only a log line a minute, easy to miss.
// Each outage now also sends its first line to Sentry: the line that
// announces it, whichever that is, but at most once per alert interval per
// log (review round 1: a flapping store would otherwise alert every minute on
// every replica and use up the Sentry quota).

jest.mock("../../src/instrument", () => ({ captureMessage: jest.fn() }));
const Sentry = require("../../src/instrument");
const { createOutageLog } = require("../../src/outageLog");

function setup({ intervalMs = 60_000, alertIntervalMs = 0, alert } = {}) {
  let now = 1_000_000;
  let timers = [];
  const lines = [];
  const alerts = [];
  const log = createOutageLog("Store", {
    intervalMs,
    now: () => now,
    log: (line) => lines.push(line),
    alert: alert ?? ((line) => alerts.push(line)),
    alertIntervalMs,
    schedule: (fn, ms) => {
      const timer = { at: now + ms, fn };
      timers.push(timer);
      return timer;
    },
    cancel: (timer) => {
      timers = timers.filter((t) => t !== timer);
    },
  });
  const advance = (ms) => {
    now += ms;
    const due = timers.filter((t) => t.at <= now);
    timers = timers.filter((t) => t.at > now);
    for (const t of due) t.fn();
  };
  return { log, lines, alerts, advance, now: () => now };
}

beforeEach(() => Sentry.captureMessage.mockClear());

test("an outage's first line is also an alert", () => {
  const { log, alerts } = setup();
  log.failure("connection refused");
  expect(alerts).toEqual(["Store failing: connection refused"]);
});

test("summaries and the recovery of the same outage are not", () => {
  const { log, lines, alerts, advance } = setup();
  log.failure("connection refused");
  for (let i = 0; i < 5; i++) {
    advance(30_000);
    log.failure("connection refused");
  }
  advance(60_000);
  log.recovered();
  expect(lines.length).toBeGreaterThan(2);
  expect(alerts).toHaveLength(1);
});

test("a later outage alerts again", () => {
  const { log, alerts, advance } = setup();
  log.failure("connection refused");
  advance(120_000);
  log.recovered();
  advance(600_000);
  log.failure("timeout");
  expect(alerts).toEqual(["Store failing: connection refused", "Store failing: timeout"]);
});

test("an outage that starts within the interval alerts when it is announced", () => {
  const { log, lines, alerts, advance } = setup();
  log.failure("connection refused");
  advance(120_000);
  log.recovered(); // logged at once
  advance(10_000);
  log.failure("timeout"); // within the interval of the recovery line: held
  expect(alerts).toHaveLength(1);
  advance(60_000);
  log.failure("timeout");
  expect(lines.at(-1)).toMatch(/^Store failing again: 2 failures/);
  expect(alerts).toEqual(["Store failing: connection refused", lines.at(-1)]);
});

test("an outage that ended before it was announced alerts with its recovery line", () => {
  const { log, lines, alerts, advance } = setup();
  log.failure("connection refused");
  advance(120_000);
  log.recovered();
  advance(10_000);
  log.failure("timeout");
  log.recovered(); // held until the interval has passed
  advance(60_000);
  expect(lines.at(-1)).toMatch(/^Store failed again and recovered/);
  expect(alerts).toEqual(["Store failing: connection refused", lines.at(-1)]);
});

describe("the alert interval", () => {
  const MIN = 60_000;

  test("a flapping dependency alerts at most once per alert interval", () => {
    const { log, lines, alerts, advance } = setup({ alertIntervalMs: 30 * MIN });
    // A Redis crash loop: down a few seconds, up about a minute, for two hours.
    for (let i = 0; i < 120; i++) {
      log.failure("connection refused");
      advance(5_000);
      log.recovered();
      advance(55_000);
    }
    expect(lines.length).toBeGreaterThan(60);
    // Two hours: at most one alert per 30 min, the first at once.
    expect(alerts.length).toBeLessThanOrEqual(5);
    expect(alerts.length).toBeGreaterThanOrEqual(4);
    // Later alerts say how many outages went unalerted in between.
    expect(alerts[1]).toMatch(/\(\d+ earlier outages since the last alert\)$/);
  });

  test("an outage that starts within it is alerted once it is over, if still failing", () => {
    const { log, lines, alerts, advance } = setup({ alertIntervalMs: 30 * MIN });
    log.failure("connection refused");
    advance(2 * MIN);
    log.recovered();
    advance(5 * MIN);
    log.failure("timeout"); // announced, but within the alert interval
    expect(lines.at(-1)).toBe("Store failing: timeout");
    expect(alerts).toHaveLength(1);
    // Still failing: summaries every minute; the first after the interval alerts.
    for (let i = 0; i < 30; i++) {
      advance(MIN);
      log.failure("timeout");
    }
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatch(/^Store still failing: /);
    expect(alerts[1]).not.toMatch(/earlier outage/);
  });

  test("an outage that ended within it is counted in the next alert", () => {
    const { log, alerts, advance } = setup({ alertIntervalMs: 30 * MIN });
    log.failure("connection refused");
    advance(2 * MIN);
    log.recovered();
    advance(5 * MIN);
    log.failure("timeout");
    advance(2 * MIN);
    log.recovered();
    advance(60 * MIN);
    log.failure("unexpected reply");
    expect(alerts).toEqual([
      "Store failing: connection refused",
      "Store failing: unexpected reply (1 earlier outage since the last alert)",
    ]);
  });

  // Review round 2: on a quiet night nothing may ask the store between a
  // summary and the recovery; an outage that outlasted the alert interval
  // still alerts, with its recovery line.
  test("a held-back outage still failing after it alerts with its recovery line", () => {
    const { log, lines, alerts, advance } = setup({ alertIntervalMs: 30 * MIN });
    log.failure("blip");
    advance(2 * MIN);
    log.recovered();
    advance(3 * MIN);
    log.failure("down"); // 5 min: pending
    advance(24 * MIN);
    log.failure("down"); // 29 min: summary, alert not due yet
    expect(alerts).toHaveLength(1);
    advance(21 * MIN);
    log.recovered(); // 50 min
    expect(lines.at(-1)).toMatch(/^Store recovered/);
    expect(alerts).toEqual(["Store failing: blip", lines.at(-1)]);
  });

  test("a held-back outage whose held recovery goes out after it alerts with that line", () => {
    const { log, lines, alerts, advance } = setup({ alertIntervalMs: 30 * MIN });
    log.failure("blip");
    advance(2 * MIN);
    log.recovered();
    advance(3 * MIN);
    log.failure("down"); // 5 min: pending
    advance(24.5 * MIN);
    log.failure("down"); // 29.5 min: summary, alert not due yet
    advance(20_000);
    log.recovered(); // 29m50s: held, within a minute of the summary
    expect(alerts).toHaveLength(1);
    advance(MIN); // the held recovery goes out at 30m30s, past the interval
    expect(lines.at(-1)).toMatch(/^Store recovered/);
    expect(alerts).toEqual(["Store failing: blip", lines.at(-1)]);
  });

  test("an unannounced outage that ends within it is counted exactly once", () => {
    const { log, alerts, advance } = setup({ alertIntervalMs: 30 * MIN });
    log.failure("a");
    advance(2 * MIN);
    log.recovered();
    advance(10_000);
    log.failure("b"); // held: within a minute of the recovery line
    log.recovered();
    advance(MIN); // "failed again and recovered" goes out, not alerted
    advance(60 * MIN);
    log.failure("c");
    expect(alerts).toEqual(["Store failing: a", "Store failing: c (1 earlier outage since the last alert)"]);
  });

  test("a held-back outage whose recovery is held and then merged into a failure stays one outage", () => {
    const { log, lines, alerts, advance } = setup({ alertIntervalMs: 30 * MIN });
    log.failure("a");
    advance(2 * MIN);
    log.recovered();
    advance(5 * MIN);
    log.failure("b"); // pending
    advance(10_000);
    log.recovered(); // held: within a minute of the "failing" line
    log.failure("b"); // before the held recovery went out: the same outage
    for (let i = 0; i < 30; i++) {
      advance(MIN);
      log.failure("b");
    }
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatch(/^Store still failing: /);
    expect(alerts[1]).not.toMatch(/earlier outage/);
    expect(lines.filter((l) => /recovered/.test(l))).toHaveLength(1);
  });

  test("an alert that throws doesn't make the outage alert again", () => {
    let calls = 0;
    const { log, lines, advance } = setup({
      alert: () => {
        calls++;
        throw new Error("Sentry down");
      },
    });
    expect(() => log.failure("connection refused")).not.toThrow();
    for (let i = 0; i < 5; i++) {
      advance(60_000);
      log.failure("connection refused");
    }
    expect(lines.length).toBe(6);
    expect(calls).toBe(1);
  });
});

test("an unannounced outage that recovers once the interval is due alerts with its recovery line", () => {
  const { log, lines, alerts, advance } = setup();
  log.failure("connection refused");
  advance(120_000);
  log.recovered();
  advance(10_000);
  log.failure("timeout"); // held: within the interval of the recovery line
  advance(60_000);
  log.recovered(); // due: logged at once
  expect(lines.at(-1)).toMatch(/^Store failed again and recovered/);
  expect(alerts.at(-1)).toBe(lines.at(-1));
  expect(alerts).toHaveLength(2);
});

test("by default the alert goes to Sentry as one error-level issue per dependency", () => {
  const log = createOutageLog("Rate-limit store", { log: () => {} });
  log.failure("Redis increment failed: The client is closed");
  expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
  const [message, context] = Sentry.captureMessage.mock.calls[0];
  expect(message).toBe("Rate-limit store failing: Redis increment failed: The client is closed");
  expect(context).toMatchObject({ level: "error", fingerprint: ["outage", "Rate-limit store"] });
  log.reset();
});

test("the rate-limit store and the Redis connection logs alert", () => {
  jest.isolateModules(() => {
    const { outageLog } = require("../../src/middleware/rateLimitStore");
    const connectionLog = require("../../src/redisConnectionLog");
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      outageLog.failure("x");
      connectionLog.failure("y");
    } finally {
      errors.mockRestore();
      outageLog.reset();
      connectionLog.reset();
    }
  });
  expect(Sentry.captureMessage.mock.calls.map(([m]) => m)).toEqual([
    "Rate-limit store failing: x",
    "Redis connection failing: y",
  ]);
});
