require("dotenv").config();
const Sentry = require("./instrument");

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");

const { redactTokens } = require("./redactTokens");
const { noStore, noStoreOnError } = require("./middleware/cacheControl");
const { isAdminRequest } = require("./middleware/auth");
const redisStore = require("./middleware/rateLimitStore");
const { failOpenLimiter, limitFromEnv } = require("./middleware/rateLimiter");
const redisClient = require("./redis");
const { pool } = require("./db/pool");
const { verifySmtp } = require("./email");
const partiesRouter = require("./routes/parties");
const { publicRouter: questionSetsPublicRouter, adminRouter: questionSetsAdminRouter } = require("./routes/questionSets");
const candidatesRouter = require("./routes/candidates");
const voterRouter = require("./routes/voter");

const app = express();
const PORT = process.env.PORT || 3000;

// ─── HTTPS Enforcement Middleware ───
// Trust proxy to handle HTTPS correctly in production.
// TRUST_PROXY_HOPS must equal the number of reverse proxies in front of the app
// (e.g. Cloudflare → Caddy → frontend nginx = 3). If it's lower than the real
// chain, req.ip resolves to a proxy's address instead of the client's, which
// collapses every rate-limit bucket into one shared per-proxy bucket.
app.set('trust proxy', parseInt(process.env.TRUST_PROXY_HOPS || '1', 10));

// Security headers first, so the health check below gets them too.
app.use(helmet({
  hsts: {
    maxAge: 31536000, // 1 year in seconds
    includeSubDomains: true,
    preload: true,
  },
}));

// Any response with status >= 400 is marked no-store when its headers go out,
// overriding publicCache() on failed public reads (issue #176).
app.use(noStoreOnError);

// ─── Rate Limiters ───

// Stores live in Redis when REDIS_URL is set, so the limits hold across
// backend replicas instead of multiplying by the replica count.
//
// failOpenLimiter (src/middleware/rateLimiter.js) lets requests through when
// Redis is unreachable or rejects a write (single instance, noeviction),
// instead of 500ing; the outage is logged at most a line a minute
// (src/outageLog.js).

// Rate limiting for admin endpoints (strict). It only exists to stop guessing
// ADMIN_SECRET, so requests carrying the valid secret are skipped: one admin
// UI action costs ~3 requests, and counting them locked the admin out after
// about ten actions. Skipping (rather than skipSuccessfulRequests) also keeps
// the admin's own 4xx responses from counting, and keeps the real admin in
// even when failed guesses from the same IP have used up the budget.
const adminLimiter = failOpenLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,
  message: { error: "Liian monta pyyntöä. Yritä myöhemmin uudelleen." },
  skip: (req) => process.env.NODE_ENV !== 'production' || isAdminRequest(req),
  store: redisStore("rl:admin:"),
});

// Rate limiting for public submission endpoints
const submissionLimiter = failOpenLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  message: { error: "Liian monta pyyntöä. Yritä myöhemmin uudelleen." },
  skip: (req) => process.env.NODE_ENV !== 'production',
  store: redisStore("rl:submission:"),
});

// Rate limiting for voter match endpoint. The default allows for heavy carrier
// CGNAT (one IP can be hundreds of simultaneous voters on election night)
// while still capping a single abuser at ~5 req/s on the most expensive
// endpoint. RATE_LIMIT_MATCH_MAX is the election-night dial, and is also
// needed to run k6 load tests against a production-mode deployment.
const matchLimiter = failOpenLimiter({
  // The policy name (only sent in draft-8 RateLimit-Policy headers, which
  // are off); tests/unit/matchRateLimit.test.js finds the limiter by it.
  identifier: "match",
  windowMs: 1 * 60 * 1000, // 1 minute
  max: limitFromEnv("RATE_LIMIT_MATCH_MAX", 300),
  message: { error: "Liian monta pyyntöä. Yritä myöhemmin uudelleen." },
  skip: (req) => process.env.NODE_ENV !== 'production',
  store: redisStore("rl:match:"),
});

// :url masks party, registration and candidate tokens: rate-limited (429)
// and failed requests on the token routes would otherwise write working
// bearer secrets to the container logs (issue #36). Redefined globally rather
// than under a new name so no format can bring back the raw URL.
morgan.token("url", (req) => redactTokens(req.originalUrl || req.url));

// In production only log failures: per-request logging at election-day rates
// is measurable event-loop and disk overhead with no diagnostic value.
// Registered before the health check so throttled ADMIN_SECRET guesses there
// (429) are logged like those on /api/admin/*; successful probes never are.
app.use(morgan(":date[iso] :method :url :status :response-time ms - :res[content-length]", {
  skip: (req, res) =>
    res.statusCode < 400 && (process.env.NODE_ENV === "production" || req.path === "/api/health"),
}));

// Health check. Deliberately no DB roundtrip (Docker/CI probe it frequently).
// Registered before the HTTPS redirect: the Docker healthcheck calls the
// container over plain HTTP, and a redirect would send it to PUBLIC_HOST,
// where another replica answers for this one.
// Pool counters give free load visibility during the event, but they leak
// backend saturation to anyone, so they're only returned to an authenticated
// admin — the operator curls this with the admin token during the event.
// That also makes it a way to test ADMIN_SECRET guesses, so a request with an
// Authorization header goes through adminLimiter, sharing the /api/admin/*
// budget. Probes without one (Docker, CI) are never throttled.
const limitAdminGuesses = (req, res, next) =>
  req.headers.authorization === undefined ? next() : adminLimiter(req, res, next);

app.get("/api/health", limitAdminGuesses, (req, res) => {
  const body = { status: "ok", timestamp: new Date().toISOString() };
  if (isAdminRequest(req)) {
    body.pool = { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
  }
  res.json(body);
});

// Redirect HTTP to HTTPS in production.
// Requires PUBLIC_HOST env var — falls back to skipping the redirect rather
// than trusting the user-supplied Host header (which would be an open redirect).
app.use((req, res, next) => {
  if (process.env.NODE_ENV === 'production' && req.header('x-forwarded-proto') !== 'https') {
    const host = process.env.PUBLIC_HOST;
    if (!host) {
      console.error('PUBLIC_HOST is not set — skipping HTTP→HTTPS redirect to avoid open redirect vulnerability');
      return next();
    }
    return res.redirect(301, `https://${host}${req.url}`);
  }
  next();
});

// ─── Middleware ───
app.use(
  cors({
    origin: process.env.CORS_ORIGIN || "http://localhost:5173",
    credentials: true,
  })
);
app.use(express.json({ limit: "1mb" }));

// ─── Routes ───

// Admin routes (with rate limiting)
app.use("/api/admin/parties", adminLimiter, noStore, partiesRouter);
app.use("/api/admin/question-sets", adminLimiter, noStore, questionSetsAdminRouter);

// Public question-set routes (NGO submission rate limited)
app.post("/api/question-sets", submissionLimiter);
app.use("/api/question-sets", questionSetsPublicRouter);

// Candidate routes
//   Public:  GET /api/candidates, GET /api/candidates/:id
//   Party:   GET/POST/PUT under /api/candidates/party/:partyToken/...
app.use("/api/candidates", candidatesRouter);

// Voter routes
app.use("/api/voter", matchLimiter, voterRouter);

// ─── Error handling ───
// Register Sentry after all routes, before the terminal 404 handler so its
// request handler can run, and before the client-facing JSON error handler.
if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app);
}

app.use((req, res) => {
  res.status(404).json({ error: "Reittiä ei löytynyt" });
});

function publicErrorMessage(status) {
  if (status === 413) return "Pyyntö on liian suuri";
  if (status >= 400 && status < 500) return "Virheellinen pyyntö";
  return "Palvelinvirhe";
}

app.use((err, req, res, next) => {
  // Only an error status is passed on; anything else is a server error, as in
  // Express's own final handler.
  const status = err.status >= 400 && err.status < 600 ? err.status : 500;
  // Express decode errors include the raw param (a bearer token) without
  // its route prefix, so URL-based redactTokens cannot mask that message.
  if (status >= 400 && status < 500) {
    console.error("Unhandled error:", status, err.name);
  } else {
    console.error("Unhandled error:", err);
  }
  // Errors that reach here come from libraries (body-parser, Express's param
  // decoding) or are unexpected, so their messages are internal English. The
  // frontend shows any JSON `error` as the app's own text, so it is always
  // Finnish; outside production the raw message goes to `detail` (#229).
  const body = { error: publicErrorMessage(status) };
  if (process.env.NODE_ENV !== "production" && err.message) body.detail = err.message;
  res.status(status).json(body);
});

// ─── Start ───
if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`\n🗳️  Vaalikone API running on http://localhost:${PORT}`);
    console.log(`   Environment: ${process.env.NODE_ENV || "development"}`);
    console.log(`   CORS origin: ${process.env.CORS_ORIGIN || "http://localhost:5173"}\n`);
    verifySmtp();
  });

  // Graceful shutdown: stop accepting connections, let in-flight requests
  // finish, then release DB/Redis connections so rolling deploys don't drop
  // requests. Force-exit fallback keeps a stuck socket from hanging the
  // container past Docker's stop grace period.
  const shutdown = (signal) => {
    console.log(`${signal} received — shutting down gracefully`);
    const force = setTimeout(() => {
      console.error("Forced shutdown after 10s timeout");
      process.exit(1);
    }, 10000);
    force.unref();
    server.close(async () => {
      try {
        await pool.end();
        if (redisClient) await redisClient.quit();
      } catch (err) {
        console.error("Error during shutdown:", err.message);
      }
      process.exit(0);
    });
    // server.close() waits for keep-alive sockets (nginx holds them open);
    // drop the idle ones so close can actually complete.
    server.closeIdleConnections();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

module.exports = app;
