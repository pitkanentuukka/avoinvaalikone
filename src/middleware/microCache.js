// Per-process micro-cache for the public GET endpoints. Cloudflare absorbs
// almost all of this traffic; this cache is insurance for cache misses,
// purges, or a misconfigured edge rule. 60s staleness per replica sits well
// inside the 300s edge TTL already accepted, so there is no cross-replica
// invalidation.
//
// Memory is bounded by entry count and by the bytes of the retained bodies
// (plus a few hundred bytes of bookkeeping per entry), and expired entries are dropped rather than left until evicted (issue #150).
// When a bound is hit, the least recently used entry goes first, so a walk
// over many candidate pages can't push out the list everyone reads (#160).
const DEFAULT_TTL_MS = 60_000;
// About twice the ~2,500 cacheable resources (a page per candidate, the list
// and the question sets): the cap must not be below their number, or a
// cyclic walk over them never hits.
const MAX_ENTRIES = 5000;
// The full candidate list (~2,500 candidates with 1,000-character bios) is a
// few MB. A candidate page is a few KB, but with long answer explanations
// (up to 500 characters each) on every question all of them may not fit; the
// budget then decides, and LRU keeps the ones being read.
const MAX_BYTES = 32 * 1024 * 1024;
// A request waiting on another's miss gives up after this and runs the
// handler itself, so a first miss that never answers can't hold its key's
// requests for longer than the database's own timeouts would (the query
// timeout defaults to 15 s, PG_QUERY_TIMEOUT_MS).
const MAX_WAIT_MS = 30_000;

// One key per resource, not per URL: the cached endpoints ignore the query
// string, so it is left out, and the key is built from the route as declared
// (req.route.path) rather than as spelled, so "/api/candidates/",
// "/API/Candidates" and "/api/candidates?x=1" share an entry. Param values are
// lowercased because every cached route's params are UUIDs, which Postgres
// matches case-insensitively (validateUUIDParam runs first); a route with a
// case-sensitive param, or a handler that reads req.query, must not be cached
// with this key. The mount path is lowercased because the app keeps Express's
// default case-insensitive routing.
function cacheKey(req) {
  const params = Object.keys(req.params)
    .sort()
    .map((name) => [name, String(req.params[name]).toLowerCase()]);
  return JSON.stringify([req.baseUrl.toLowerCase(), req.route.path, params]);
}

function createMicroCache({ maxEntries = MAX_ENTRIES, maxBytes = MAX_BYTES, maxWaitMs = MAX_WAIT_MS } = {}) {
  // Bodies are kept as Buffers of their own so the counted size is what is
  // held: a JS string holding any non-Latin-1 character (an en dash or emoji
  // in one bio) takes two bytes per character, double its UTF-8 length, and
  // Buffer.from() would put a small body in a shared 8 KiB pool slab.
  // A Map iterates in insertion order; a hit re-inserts its key, so the
  // first key is always the least recently used.
  const store = new Map(); // key -> { body: Buffer, expires }
  let totalBytes = 0;
  // No entry expires before this, so put() skips its sweep until then; with
  // LRU order the Map isn't in expiry order, so a sweep scans every entry.
  // Removing an entry can leave it too early, which only costs a sweep.
  let nextExpiry = Infinity;
  // key -> Promise of the first concurrent miss's JSON body (null when it had
  // none to share); removed as soon as that miss's response is sent.
  const inFlight = new Map();

  function remove(key) {
    const entry = store.get(key);
    if (!entry) return;
    store.delete(key);
    totalBytes -= entry.body.length;
  }

  // Stores the body and returns its Buffer, or null when it isn't kept.
  function put(key, json, ttlMs) {
    remove(key); // re-inserting moves the key to the newest position
    const bytes = Buffer.byteLength(json);
    if (bytes > maxBytes) return null;
    const body = Buffer.allocUnsafeSlow(bytes);
    body.write(json);
    const now = Date.now();
    if (now >= nextExpiry) {
      nextExpiry = Infinity;
      for (const [k, entry] of store) {
        if (entry.expires <= now) remove(k);
        else nextExpiry = Math.min(nextExpiry, entry.expires);
      }
    }
    while (store.size > 0 && (store.size >= maxEntries || totalBytes + bytes > maxBytes)) {
      remove(store.keys().next().value);
    }
    if (store.size >= maxEntries) return null;
    store.set(key, { body, expires: now + ttlMs });
    totalBytes += bytes;
    nextExpiry = Math.min(nextExpiry, now + ttlMs);
    return body;
  }

  const microCache = (ttlMs = DEFAULT_TTL_MS) => (req, res, next) => {
    // Production only, like the rate limiters: in dev/tests a 60s stale window
    // hides writes from the very person making them.
    if (process.env.NODE_ENV !== "production") return next();
    // Only reads are cached. Without a declared string path (mounted with
    // router.use(), or on a RegExp or array route) there is nothing to key
    // on: the raw path would let spelling variants multiply entries again,
    // and a RegExp or array would make distinct paths share one, so such a
    // mount passes requests through uncached.
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (typeof req.route?.path !== "string") return next();
    const key = cacheKey(req);
    const hit = store.get(key);
    if (hit) {
      if (hit.expires > Date.now()) {
        store.delete(key);
        store.set(key, hit);
        return res.set("X-Micro-Cache", "HIT").type("json").send(hit.body);
      }
      remove(key);
    }

    // Concurrent misses for one key wait for the first (#181): after a deploy
    // or a Cloudflare purge at peak, hundreds of requests for the candidate
    // list would otherwise each run its database read and serialise its
    // multi-MB body at once.
    const pending = inFlight.get(key);
    if (pending) {
      let timer;
      const gaveUp = new Promise((resolve) => {
        timer = setTimeout(() => {
          // The first miss is stuck: the next request for the key leads anew.
          if (inFlight.get(key) === pending) inFlight.delete(key);
          resolve(null);
        }, maxWaitMs);
        timer.unref?.();
      });
      return Promise.race([pending, gaveUp]).then((body) => {
        clearTimeout(timer);
        // One Buffer shared by every waiting request, as a hit shares the
        // stored one: res.send would copy a long string for each of them.
        if (body !== null) return res.set("X-Micro-Cache", "COALESCED").type("json").send(body);
        // The first miss had nothing to share (an error, a 404, a body not
        // sent with res.json), or never answered: each waiting request runs
        // the handler itself.
        // Not one after another, which under a database outage would queue
        // every request behind the previous one's timeout.
        cacheOnSuccess(res, key, ttlMs);
        next();
      });
    }

    let settle;
    const promise = new Promise((resolve) => (settle = resolve));
    inFlight.set(key, promise);
    const done = (body) => {
      if (!settle) return;
      const resolve = settle;
      settle = null;
      // Unless a waiter gave up on this miss and another took the key over.
      if (inFlight.get(key) === promise) inFlight.delete(key);
      resolve(body);
    };
    cacheOnSuccess(res, key, ttlMs, done);
    // Every response ends here, whatever sends it (an error handler, a
    // response not sent with res.json, one sent after the client left), so
    // the waiting requests are always released; res.json's success has
    // settled it with the body by then.
    const end = res.end;
    res.end = function (...args) {
      done(null);
      return end.apply(this, args);
    };
    next();
  };

  // A 200 JSON body is stored, and handed as a Buffer to onBody (the
  // requests waiting on this miss); anything else hands them null.
  function cacheOnSuccess(res, key, ttlMs, onBody) {
    const json = res.json.bind(res);
    res.json = (data) => {
      const text = res.statusCode === 200 ? JSON.stringify(data) : undefined;
      if (typeof text !== "string") {
        onBody?.(null);
      } else {
        const stored = put(key, text, ttlMs);
        // A body too large to keep is still shared, converted once.
        onBody?.(stored ?? Buffer.from(text));
      }
      return json(data);
    };
  }

  microCache.stats = () => ({ entries: store.size, bytes: totalBytes });
  microCache.inFlight = () => inFlight.size;
  return microCache;
}

module.exports = createMicroCache();
module.exports.createMicroCache = createMicroCache;
