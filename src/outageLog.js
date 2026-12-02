// Logs a failing dependency a bounded number of times, however many requests
// hit it (issue #156). During a Redis outage every rate-limited request fails
// over to no limiting; logging each one, with a stack trace, filled the
// 3 × 10 MB log rotation within minutes at election-night rates (pushing out
// the lines about the outage itself) and added a synchronous stderr write to
// every request on a server already at peak load.
//
// At most one line per interval, whatever the pattern of failures:
// - the first failure of an outage is logged at once (if the last line is an
//   interval old, as it is after any quiet spell);
// - later failures are counted and summarised once the interval has passed;
// - the recovery is logged when the caller sees a success, or, if that comes
//   within the interval of the last line, once the interval has passed and
//   the dependency is still up.
// So a flapping dependency (success, failure, success, … as with event-loop
// lag near the store's deadline, or a Redis that accepts a connection and
// drops it) can't log a line per flap. Messages only, never stacks: the
// failure is a known one. A line still held when the process exits (a
// recovery within a minute of the last line, during a rolling deploy) is
// dropped; the next process starts fresh.
//
// The line that announces an outage also goes to Sentry (issue #184): the
// failures never reach the Express error handler (the rate limiters fail
// open), so nothing else would tell anyone that limiting is off. That is the
// "failing:" line, or for an outage that began within an interval of the last
// line, the "failing again:" summary or "failed again and recovered" line
// that first reports it. At most one alert per alert interval (30 min) per
// log, though: a flapping dependency starts a new outage about every minute,
// and an alert each time, on every replica, would use up the Sentry quota on
// election night and crowd out the real errors. An outage announced within
// the alert interval is still alerted with its next line (a summary, or its
// recovery) if that comes once the interval is over; one whose next line
// comes before is counted in the next alert.
const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_ALERT_INTERVAL_MS = 30 * 60_000;

// An error in Sentry (error level, so the default "high priority issues"
// alert rule notifies someone), grouped as one issue per dependency whatever
// the message says. Required lazily (src/index.js has loaded it first). A
// no-op without SENTRY_DSN.
const sentryAlert = (name) => (line) =>
  require("./instrument").captureMessage(line, { level: "error", fingerprint: ["outage", name] });

function createOutageLog(
  name,
  {
    intervalMs = DEFAULT_INTERVAL_MS,
    // Monotonic: a wall-clock step back would stall the summaries.
    now = () => performance.now(),
    // Looked up per line, not captured here, so anything that replaces
    // console.error later (a test spy) sees the lines.
    log = (line) => console.error(line),
    // Called with the line that announces an outage (or, if the alert
    // interval held that back, a later line of the same outage), at most
    // once per alertIntervalMs.
    alert = sentryAlert(name),
    alertIntervalMs = DEFAULT_ALERT_INTERVAL_MS,
    // unref'd: a held recovery line must not keep the process alive.
    schedule = (fn, ms) => setTimeout(fn, ms).unref(),
    cancel = (timer) => clearTimeout(timer),
  } = {}
) {
  let failing = false;
  let announced = true; // the current outage has had a line of its own
  let heldRecovery = false; // recovered, but not logged yet
  let timer = null;
  let unreported = 0; // failures since the last line
  let latest = ""; // the last failure's message
  let lastLine = -Infinity;
  let lastAlert = -Infinity;
  let alertPending = false; // the current outage is announced but not alerted
  let unalerted = 0; // outages since the last alert that had none of their own

  const s = (n) => (n === 1 ? "" : "s");
  const failures = (n) => `${n} failure${s(n)}`;
  const plural = (n) => `${n} more failure${s(n)}`;
  const due = (t) => t - lastLine >= intervalMs;
  const emit = (t, line) => {
    log(line);
    lastLine = t;
    unreported = 0;
  };
  const alertDue = (t) => t - lastAlert >= alertIntervalMs;
  function sendAlert(t, line) {
    const earlier = unalerted ? ` (${unalerted} earlier outage${s(unalerted)} since the last alert)` : "";
    lastAlert = t;
    unalerted = 0;
    alertPending = false;
    try {
      alert(`${line}${earlier}`);
    } catch {
      // Reporting the outage must not add a failure of its own, here or in
      // the request that saw it.
    }
  }
  // A line that is the first report of an outage; `ongoing` unless it is the
  // recovery line of one that is already over.
  const announce = (t, line, ongoing = true) => {
    emit(t, line);
    if (alertDue(t)) return sendAlert(t, line);
    if (ongoing) alertPending = true;
    else unalerted++;
  };
  // A later line of an announced outage that is still failing: its alert, if
  // the alert interval held it back and is now over.
  const report = (t, line) => {
    emit(t, line);
    if (alertPending && alertDue(t)) sendAlert(t, line);
  };
  // The recovery line, an alert too if the outage was never announced, or if
  // its alert was held back and the alert interval is over by now. (The
  // outage may have ended well before: the store only sees its recovery on
  // the next request. Still one alert per interval, for an outage that
  // happened.) One whose held-back alert still isn't due is counted in the
  // next alert.
  const emitRecovery = (t) => {
    if (!announced) return announce(t, recoveredLine(), false);
    const line = recoveredLine();
    emit(t, line);
    if (!alertPending) return;
    if (alertDue(t)) return sendAlert(t, line);
    alertPending = false;
    unalerted++;
  };
  // An outage that started and ended within a minute of the last line never
  // had a line of its own: say so, with its error.
  const recoveredLine = () =>
    !announced
      ? `${name} failed again and recovered: ${failures(unreported)} since the last report (latest: ${latest})`
      : `${name} recovered${unreported ? ` (${plural(unreported)} since the last report)` : ""}`;

  function arm(t) {
    if (timer === null) timer = schedule(flushRecovery, lastLine + intervalMs - t);
  }

  function flushRecovery() {
    timer = null;
    if (failing || !heldRecovery) return; // failing again: the summary covers it
    const t = now();
    // A line may have gone out after this timer was set (it can run late,
    // after a callback that logged): wait out the rest of the interval.
    if (!due(t)) return arm(t);
    heldRecovery = false;
    emitRecovery(t);
    announced = true;
  }

  return {
    failure(message) {
      const t = now();
      latest = message;
      if (!failing && !heldRecovery) {
        failing = true;
        announced = due(t);
        if (announced) announce(t, `${name} failing: ${message}`);
        else unreported++; // right after the last line: announced later
        return;
      }
      // Still failing, or failing again before a held recovery was logged:
      // one outage either way.
      failing = true;
      heldRecovery = false;
      unreported++;
      if (due(t)) {
        const seconds = Math.round((t - lastLine) / 1000);
        const what = announced ? `still failing: ${plural(unreported)}` : `failing again: ${failures(unreported)}`;
        (announced ? report : announce)(t, `${name} ${what} in the last ${seconds} s (latest: ${message})`);
        announced = true;
      }
    },

    // Cheap when nothing failed: callers run it on every success.
    recovered() {
      if (!failing) return;
      failing = false;
      const t = now();
      if (due(t)) {
        heldRecovery = false;
        emitRecovery(t);
        announced = true;
        return;
      }
      heldRecovery = true;
      arm(t);
    },

    isFailing: () => failing,

    // Back to a fresh state; for tests that share a module-level log.
    reset() {
      if (timer !== null) cancel(timer);
      timer = null;
      failing = false;
      announced = true;
      heldRecovery = false;
      unreported = 0;
      lastLine = -Infinity;
      lastAlert = -Infinity;
      alertPending = false;
      unalerted = 0;
    },
  };
}

module.exports = { createOutageLog };
