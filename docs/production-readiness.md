# Production Readiness

Changes on the `prod-readiness` branch that harden Vaalikone for an election-day
traffic spike behind the Cloudflare → Caddy → nginx → backend chain. Grouped by
concern; each item notes the relevant file(s) and the environment variables it
introduces.

## Summary

- **Horizontal scaling**: the backend runs as 3 replicas in production, fronted
  by nginx round-robin, with rate-limit state shared through Redis and DB
  connections bounded per process.
- **Caching**: public GET endpoints emit `Cache-Control` for Cloudflare edge
  caching, backed by a per-replica micro-cache and a covering index for the
  match query.
- **Resilience**: graceful shutdown, statement timeouts, fire-and-forget
  research writes, client-side retry on transient upstream errors, and nightly
  database backups.
- **Observability**: optional Sentry (backend + frontend), slow-query and
  pool-saturation logging, admin-only pool stats on the health endpoint, bounded
  container logs.
- **Security hardening**: unprivileged nginx, a Content-Security-Policy, referrer
  suppression, party-token scrubbing from the URL, and admin-gated health
  internals.

## Scaling & concurrency

### Multiple backend replicas
- `docker-compose.prod.yml` runs the `backend` service with `deploy.replicas: 3`
  (one Node process per vCPU; the match computation is CPU-bound JS). The
  `container_name` was removed from `docker-compose.yml` because fixed names are
  incompatible with replicas.
- nginx (`vaalikone-frontend/nginx.conf`) proxies `/api/` using a **variable**
  upstream plus Docker's embedded resolver (`resolver 127.0.0.11 valid=10s`).
  A literal hostname in `proxy_pass` is resolved once at startup and pins the
  IPs, so replica restarts would 502. The variable form forces re-resolution
  every 10s and round-robins across all live replicas.

### Bounded database connections
- `src/db/pool.js` reads pool size from `PG_POOL_MAX` (default 10). With N
  replicas the database sees up to N × `PG_POOL_MAX` connections; prod is
  3 × 10 = 30, kept well under Postgres `max_connections` (100).
- A `statement_timeout` (`PG_STATEMENT_TIMEOUT_MS`, default 10000) acts as a
  server-side kill switch so one runaway query can't pin pool slots across every
  replica. Migrations use their own `Client` and are exempt.

### Shared, safe migrations
- `migrations/run.js` takes a Postgres **advisory lock** (`pg_advisory_lock`) on
  a dedicated client before applying migrations. Every replica runs migrations on
  startup; the lock serializes them so late replicas block until the first
  finishes, then see everything already applied.
- The runner commits each SQL file and its `migration_history` row in a single
  transaction and rolls back on failure before releasing the advisory lock.
  SQL files must not contain transaction control or nontransactional commands.
- `migrations/010_match_covering_index.sql` builds a covering index with a regular
  `CREATE INDEX` so the index and its history row commit atomically. This blocks
  writes to `candidate_answers` during the build. Databases that already recorded
  migration 010 skip it. An interrupted build from the earlier `CONCURRENTLY`
  version may have left an INVALID index; drop it before retrying (recovery
  command is in the file header).

## Caching

### Edge cache (Cloudflare)
- `src/middleware/cacheControl.js` provides `publicCache(sMaxage)` and
  `noStore`. Public GETs (`/api/question-sets`, `/api/candidates`,
  `/api/candidates/:id`) send
  `public, max-age=60, s-maxage=300, stale-while-revalidate=600`. A manual
  Cloudflare Cache Rule (see `docs/scaling.md`) makes these paths eligible with
  Edge TTL "respect origin headers".
- Tokened/admin routes (`/api/admin/*`, `/api/candidates/party/*`) send
  `no-store` so they can never be edge-cached even if a broad rule matches the
  path.
- Every error response (status ≥ 400) is `no-store` (`noStoreOnError`,
  mounted first in `src/index.js`), overriding the public header on a failed
  public read, so a 404 or 500 is never served to other visitors from the
  edge.
- `scripts/verify-edge-cache.sh [host]` checks that the edge rule is actually
  active (two requests each to `/api/question-sets` and `/api/candidates`;
  the second must be `cf-cache-status: HIT`, or a stale status such as
  `UPDATING` after a first HIT, if the entry expired between them; and a
  request with a never-seen query string must find the cached entry, since
  the edge must ignore the query string: the rule's cache key, or on the Free
  plan URL Rewrite Rules).
  It runs in CI after deploy as a **warning** (never fails the deploy) and
  belongs in the election-night checklist, because the Cache Rule is manual
  dashboard state that disappears silently if the zone is recreated.

### Per-replica micro-cache
- `src/middleware/microCache.js` caches successful GET bodies in-process for 60s
  (keyed by route and lowercased UUID param, ignoring the query string; capped
  at 5,000 entries and 32 MiB of bodies, least recently used evicted first;
  expired entries dropped on lookup and on the next store after they expire;
  concurrent misses for one key wait for the first one's body, #181).
  It is insurance for edge cache misses/purges and is
  **production-only** — in dev/test a 60s stale window would hide a writer's
  own changes. 60s per replica sits inside the 300s edge TTL, so
  there is no cross-replica invalidation.

### Match query index
- `010_match_covering_index.sql` adds
  `idx_candidate_answers_qid_cid_value ON candidate_answers (question_id,
  candidate_id) INCLUDE (value)`, enabling index-only scans for the match query,
  which now selects only `(candidate_id, question_id, value)`.

## Resilience

### Graceful shutdown
- `src/index.js` handles `SIGTERM`/`SIGINT`: stop accepting connections, drain
  in-flight requests, then release DB/Redis connections, with a 10s force-exit
  fallback. `server.closeIdleConnections()` drops nginx keep-alive sockets so
  `server.close()` can complete. The `Dockerfile` uses
  `node migrations/run.js && exec node src/index.js` so Node is PID 1 and
  actually receives the signal (`npm start` swallows it).

### Slimmer, faster match endpoint
- `src/routes/voter.js` no longer selects answer `explanation` text in the match
  query (it dominated response size). Explanations are lazy-loaded per candidate
  via `GET /api/candidates/:id` when a result card is expanded
  (`vaalikone-frontend/src/App.jsx`).
- The session id comes from the client (see below) or, failing that,
  `crypto.randomUUID()`, instead of a `SELECT gen_random_uuid()` round-trip.
- The `voter_responses` research insert is **fire-and-forget** (not awaited) so
  it adds no latency to the match response; losing anonymized rows on a crash is
  acceptable. Errors are caught and logged.

### Client-side retry
- `apiFetch` in `vaalikone-frontend/src/api.js` retries once after a 1s delay
  on `502/503/504` or a network error, smoothing over a replica restarting
  during a rolling deploy. Only `GET`s and requests marked `retry: true` are
  retried; any other request may already have taken effect when its response
  was lost.
- The match POST is marked retryable: the client generates its `sessionId` and
  resends the same one, so the retry's research insert hits
  `ON CONFLICT DO NOTHING` instead of storing a second session.

## Rate limiting

- `src/redis.js` creates an optional Redis client when `REDIS_URL` is set;
  `src/middleware/rateLimitStore.js` is a Redis-backed store so limits
  hold **across replicas** instead of multiplying by the replica count. Without
  `REDIS_URL` (local dev) limiters fall back to per-process memory.
- The public reads have two limiters (`src/middleware/publicReadLimiter.js`,
  issue #158), both after the micro-cache so only database reads count:
  every candidate-page miss (`RATE_LIMIT_CANDIDATE_READ_MAX`, 1200/min/IP),
  and failed reads of the candidate list and question sets
  (`RATE_LIMIT_LIST_READ_MAX`, 300/min/IP). They send no rate-limit headers
  and a `no-store` 429, since the responses are publicly cacheable.
- All limiters are built with `failOpenLimiter` (`src/middleware/rateLimiter.js`)
  — they **fail open** if Redis is unreachable: no limit applies until it is back (there is no per-process
  fallback then). Losing rate limiting during a Redis outage is far better
  than dropping the voter-match endpoint on election night. Failing open is
  fast: while disconnected, Redis commands are rejected at once (no offline
  queue), a limiter call Redis doesn't answer within 2 s is given up on and
  not retried, and at most 1000 commands wait on a Redis that has stopped
  answering; past that, requests fail open at once. (2 s rather than less,
  because the deadline also counts event-loop lag on a busy replica.) The
  store keeps no script state (EVALSHA, falling back to EVAL on NOSCRIPT), so
  it works again as soon as Redis is back (issue #149). An outage is logged
  at most a line a minute, with no stack traces, rather than once per request
  (issue #156): `failing` when it starts, `still failing` with a count, then
  `recovered`. A recovery within a minute of the previous line is held until
  the minute is up. An outage that starts within a minute of the previous line
  is first logged by the first failure after that minute (`failing again: N
  failures …`); if it is over by then, it appears only in the recovery line
  (`failed again and recovered: N failures …`). The `Rate-limit store` and
  `Redis connection` logs are separate, so expect both.
- The voter-match limit is now `RATE_LIMIT_MATCH_MAX` (default **300**/min, up
  from 60). The higher default tolerates carrier CGNAT (many voters behind one
  IP) while still capping a single abuser at ~5 req/s, and is the dial for k6
  load tests against a production-mode deployment.
- The `redis` service in `docker-compose.yml` is internal-only, non-persistent
  (`--save ""`), 64 MB, with `noeviction` (silently evicting rate-limit keys
  under memory pressure would disable limiting).

## Observability

- **Sentry** (`src/instrument.js`, required first in `src/index.js`;
  `vaalikone-frontend/src/main.jsx`) — inert unless `SENTRY_DSN` /
  `VITE_SENTRY_DSN` is set. Errors only (`tracesSampleRate: 0`) to stay within
  free-tier quota. The backend registers `Sentry.setupExpressErrorHandler`
  before the JSON error handler. A Redis or rate-limit store outage never
  reaches that handler (the limiters fail open), so its outage log
  (`src/outageLog.js`) sends the line announcing an outage to Sentry as an
  error (so the default high-priority alert rule notifies), one issue per
  dependency, at most once per 30 min per dependency and replica; an outage
  the interval held back is sent with a later line if it outlasts it (#184).
  Sentry's issue alerts fire for a new or regressed issue, not for more
  events in an open one, so resolve the issue once the dependency is back
  (check the project's alert rule notifies on regressions).
- **Slow-query & pool logging** (`src/db/pool.js`) — logs any query over 500 ms
  and warns every 30s when the pool has waiting requests (the early signal to
  raise `PG_POOL_MAX` or replica count).
- **Health endpoint** (`GET /api/health`) — no DB round-trip (probed
  frequently); returns pool counters (`total`/`idle`/`waiting`) **only** to an
  authenticated admin, so operators can curl it during the event without leaking
  saturation to the public.
- **Production request logging** — morgan skips 2xx/3xx in production (logs only
  failures) to avoid event-loop and disk overhead at election-day rates.
- **Bounded container logs** — every compose service uses a `json-file` driver
  capped at 10 MB × 3 files so logs can't fill the disk.
- **Postgres tuning** — the `db` service sets `shared_buffers=256MB`,
  `effective_cache_size=768MB`, and `log_min_duration_statement=250`.

## Security hardening

- **Unprivileged frontend** — `vaalikone-frontend/Dockerfile` uses
  `nginxinc/nginx-unprivileged` (uid 101) listening on **8080**. The `Caddyfile`
  and compose port mapping (`80:8080`) point at 8080 accordingly.
- **Unprivileged backend** — the `Dockerfile` runs as the `node` user.
- **Content-Security-Policy** (`nginx.conf`) — `script-src 'self'` (no inline
  scripts), `style-src 'self' 'unsafe-inline'` (the app styles inline),
  `img-src 'self' https: data:` (candidate `photo_url` is an arbitrary
  user-supplied URL), `connect-src 'self' https://*.sentry.io`.
- **Referrer-Policy: no-referrer** — party, registration and candidate tokens
  arrive as `?partyToken=` / `?register=` / `?candidateToken=` magic links and
  must never leak via `Referer`.
- **Token scrubbing** (`App.jsx`) — the token is read once, then removed
  from the address bar via `history.replaceState` so it doesn't linger in
  history, bookmarks, or copied URLs.
- **Admin auth refactor** (`src/middleware/auth.js`) — `isAdminRequest(req)`
  extracts the timing-safe Bearer check (used by both `requireAdmin` and the
  health endpoint) and guards against an unset `ADMIN_SECRET`.
- **gzip through proxies** (`nginx.conf`) — `gzip_proxied any` so responses are
  compressed even when they carry a `Via` header from Caddy/Cloudflare.

## Backups

- `scripts/backup/` is a sidecar (`postgres:16-alpine` + `rclone`, driven by
  busybox `crond`) that runs nightly at 03:00 UTC. It `pg_dump`s custom/compressed
  format to the `backup_data` volume, uploads to S3-compatible UpCloud Object
  Storage, prunes remote dumps older than 30 days, and keeps only the newest
  local dump as a restore cache.
- Local retention runs on every path, including a failed upload, failed
  remote pruning or a failed `pg_dump`, so a long storage or credentials
  outage cannot fill the host disk (the volume shares it with PostgreSQL).
  Failures exit non-zero and log an `ERROR:` line, visible in
  `docker compose -f docker-compose.yml -f docker-compose.prod.yml logs backup`
  (crond passes job output through). Before dumping, the script prunes to the
  newest dump `pg_restore` reads to the end, so a truncated dump left by an
  earlier failure is not kept in place of a good one. Remote pruning is
  skipped after a failed upload. `pg_dump` writes to a `.partial`
  file that is renamed only on success, so a failed dump never replaces the
  last good one. Runs are serialised with `flock`, so a manual run during the
  nightly one exits with an error instead of interfering.
- Enabled in `docker-compose.prod.yml`. If the `BACKUP_S3_*` vars are unset the
  sidecar still runs and keeps a local dump, logging a warning instead of
  uploading. Restore steps: `scripts/backup/restore.md`.
- Object storage setup: create the bucket by hand, in another region than the
  server, and a dedicated IAM user whose only policy allows `s3:ListBucket` and
  `s3:GetBucketLocation` on `arn:aws:s3:::<bucket>` and `s3:GetObject`,
  `s3:PutObject`, `s3:DeleteObject` (the 30-day pruning) and
  `s3:AbortMultipartUpload` (cleans up a failed upload once dumps pass rclone's
  200 MiB multipart cutoff) on `arn:aws:s3:::<bucket>/*`. Its access key goes in
  `BACKUP_S3_ACCESS_KEY` / `BACKUP_S3_SECRET_KEY`. rclone is told not to create
  the bucket (`no_check_bucket`), since that key may not (#194). Check with a
  manual run: `docker compose -f docker-compose.yml -f docker-compose.prod.yml
  exec backup backup.sh` must print `Upload OK` and no `ERROR:` line. Pruning
  only deletes once dumps are 30 days old, so check the delete permission now:
  `docker compose -f docker-compose.yml -f docker-compose.prod.yml exec backup
  sh -c 'echo x | rclone rcat "upcloud:$BACKUP_BUCKET/postgres/permcheck" &&
  rclone deletefile "upcloud:$BACKUP_BUCKET/postgres/permcheck" && echo OK'`.

## Email

Candidate links, party portal links and NGO notifications all go out by
email, so production can't run without a working SMTP provider.

- `docker-compose.prod.yml` requires `SMTP_HOST` and `SMTP_FROM` (#190). Until
  `.env` sets them, every `docker compose -f docker-compose.yml -f
  docker-compose.prod.yml …` command fails, including `logs`, `ps` and
  `exec`, and so does `scripts/deploy.sh`; the running containers are left as
  they are, apart from mailpit, which deploy.sh removes first. The base file's `SMTP_HOST=mailpit` and `SMTP_PORT=1025` defaults
  are for local dev only; the prod file defaults the port to 587.
- Use a transactional email provider on port 587 (STARTTLS) or 465
  (`SMTP_PORT=465`, implicit TLS), not 25. Set `SMTP_USER` / `SMTP_PASS` from
  the provider. Port 465 always uses implicit TLS, even with
  `SMTP_SECURE=false` (the backend warns that it ignores it); on another port,
  `SMTP_SECURE=true` (or `1`, `yes`, `on`, any case) turns it on (#199).
  It warns about `SMTP_SECURE=true` on 587 or 25, which use STARTTLS.
  Without implicit TLS, the connection must upgrade with STARTTLS to a
  certificate valid for `SMTP_HOST`, or sending and the startup check fail
  (#192). Only the local dev hosts (`localhost`,
  `127.0.0.1`, `::1`, `mailpit`) are exempt, whatever `NODE_ENV` says.
- `SMTP_FROM` must be on a domain you control (`noreply@avoinvaalikone.fi`),
  with the provider's SPF and DKIM records and a DMARC record in its DNS.
  Otherwise receivers reject the mail or file it as spam.
- At startup each backend replica logs `SMTP-yhteys toimii: <host>:<port>`,
  or `SMTP-tarkistus epäonnistui (<host>:<port>) …` with the error, which also
  goes to Sentry. `<port>` is the port actually dialled. An `SMTP_PORT` that
  isn't a number in 1–65535 (`abc`, `58 7`) is ignored with a warning, in any
  environment, and the default is dialled instead: 465 with `SMTP_SECURE=true`,
  otherwise 587. Likewise an `SMTP_MAX_CONNECTIONS` that isn't a positive
  integer is ignored with a warning and the pool uses 3. The pool is per
  backend process, so the 3 backend replicas open up to 3 × `SMTP_MAX_CONNECTIONS`
  connections: size it to the provider's limit divided by 3, rounded down
  (limit 5 → 1). A limit below 3 can't be met with 3 replicas. The startup
  check above opens one more short connection per replica, outside the pool. In production it also warns, to the log and Sentry, about
  settings that pass the compose checks but can't work: dev values copied from
  `.env.example` (`SMTP_HOST` `localhost`/`mailpit`, `SMTP_PORT` 1025, also
  written ` 1025` or `01025`, an
  `@example.com` sender or `ADMIN_EMAIL`) and a missing `SMTP_USER` (the check can't log in
  without credentials, so it would pass against a provider that requires them). Every send is recorded in
  `email_log` (`sent` / `failed` with the error).
- mailpit (the dev mail catcher, `--profile dev`) must never run in
  production: it keeps every message, magic links included. The prod file
  doesn't publish its ports, and `scripts/deploy.sh` removes any mailpit
  container, including one left over from before the profile existed. If one
  ever ran with published ports, treat the links it captured as leaked: rotate
  the party and registration tokens, and each affected party's candidate links
  (admin: "Vaihda kaikkien linkit"). Before "Lähetä kaikille henkilökohtainen
  linkki", check the addresses in the admin's candidate list: whoever captured
  a link may have changed that candidate's address to their own. Hand such a
  candidate their new link yourself and have them correct the address.

## New environment variables

Optional unless marked required; defaults keep local dev working unchanged. See `.env.example`.

| Variable | Default | Purpose |
|---|---|---|
| `PG_POOL_MAX` | 10 | Connections per backend process |
| `PG_STATEMENT_TIMEOUT_MS` | 10000 | Server-side query kill switch (app pool only) |
| `REDIS_URL` | unset | Shared rate-limit store; unset → per-process fallback |
| `RATE_LIMIT_MATCH_MAX` | 300 | Voter-match requests per IP per minute |
| `RATE_LIMIT_CANDIDATE_READ_MAX` | 1200 | Candidate-page reads per IP per minute that miss the micro-cache |
| `RATE_LIMIT_LIST_READ_MAX` | 300 | Failed (status ≥ 400) reads of the candidate list and question sets per IP per minute |
| `SENTRY_DSN` / `VITE_SENTRY_DSN` | unset | Error tracking (inert when unset) |
| `BACKUP_BUCKET` | unset | S3 bucket for nightly dumps; unset → local-only |
| `BACKUP_S3_ENDPOINT` / `BACKUP_S3_ACCESS_KEY` / `BACKUP_S3_SECRET_KEY` | unset | UpCloud Object Storage credentials |
| `SMTP_HOST` / `SMTP_FROM` | **required in production** | SMTP provider and sender address (see Email) |
| `SMTP_PORT` / `SMTP_SECURE` | 587 / unset in production | 465 for implicit TLS (`SMTP_SECURE=true` only for another implicit-TLS port) |

## New dependencies

- Backend: `@sentry/node`, `redis` (`rate-limit-redis` was dropped for an
  in-repo store in issue #149).
- Frontend: `@sentry/react`.

## Dependency audit (issue #154, 2026-11-19)

`npm audit` reports no vulnerabilities in either lockfile, with or without
dev dependencies. Every advisory found was in a development or build tool;
none reached the backend runtime or the nginx-served frontend bundle.

- Frontend: lockfile updates within range (Vite 7.3.1 → 7.3.8, zod, esbuild,
  postcss and others); the `vite` floor is raised to the audited `^7.3.8`.
- Backend: Jest 30.2 → 30.5 (floor raised to `^30.5.2`). Jest 30.5 and its
  `test-exclude` still depend on `glob` 13/10 and `minimatch` 10/9, below the
  fixes for GHSA-3g3m-2fjr-6pw4 (glob ≤ 14.0.1) and GHSA-g3hv-75wg-m249
  (minimatch < 11.0.1), and `npm audit fix --force` would downgrade to
  Jest 29. So `package.json` has `overrides` for `glob` ^14.0.2 and
  `minimatch` ^11.0.5. They are global (npm didn't apply them to all of
  Jest's tree when nested under `jest`): any package added later that uses
  glob ≤ 8's callback API or calls `require("minimatch")(…)` would get the
  new majors and break. Today only Jest's tree uses them, through the named
  `glob.sync` / `{ minimatch }` APIs; the full suite, the coverage run and
  `--watch` pass, and no runtime dependency uses either package.
  Neither advisory was exploitable here: both need attacker-controlled
  patterns or a cancelled glob walk, and Jest only expands the repo's own
  test patterns. To see whether the overrides can go, check the ranges Jest
  asks for (`npm view jest-config dependencies.glob`,
  `npm view test-exclude dependencies`), or remove them, `npm install` and
  `npm audit`. `npm ls` shows only the overridden versions.

## Related docs

- `docs/runbook.md` — operational runbook.
- `docs/scaling.md` — the manual Cloudflare Cache Rule and edge-cache setup.
- `docs/scaling-10x.md` — headroom analysis for a 10× spike.
