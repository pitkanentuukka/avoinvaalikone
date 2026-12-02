// Issue #184: store errors never reach the Express error handler (the
// limiters fail open), and there's no console capture, so a Redis outage
// produced no Sentry event at all; only a log line a minute, easy to miss.
// Each outage now also sends its first line to Sentry, once: the line that
// announces it, whichever that is.

jest.mock("../../src/instrument", () => ({ captureMessage: jest.fn() }));
const Sentry = require("../../src/instrument");
const { createOutageLog } = require("../../src/outageLog");

function setup(intervalMs = 60_000) {
  let now = 1_000_000;
  let timers = [];
  const lines = [];
  const alerts = [];
  const log = createOutageLog("Store", {
    intervalMs,
    now: () => now,
    log: (line) => lines.push(line),
    alert: (line) => alerts.push(line),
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
  return { log, lines, alerts, advance };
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

test("a flapping dependency alerts at most once per interval", () => {
  const { log, alerts, advance } = setup();
  for (let i = 0; i < 600; i++) {
    advance(1_000);
    if (i % 2) log.recovered();
    else log.failure("timeout");
  }
  expect(alerts.length).toBeLessThanOrEqual(11);
});

test("by default the alert goes to Sentry as one warning issue per dependency", () => {
  const log = createOutageLog("Rate-limit store", { log: () => {} });
  log.failure("Redis increment failed: The client is closed");
  expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
  const [message, context] = Sentry.captureMessage.mock.calls[0];
  expect(message).toBe("Rate-limit store failing: Redis increment failed: The client is closed");
  expect(context).toMatchObject({ level: "warning", fingerprint: ["outage", "Rate-limit store"] });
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
