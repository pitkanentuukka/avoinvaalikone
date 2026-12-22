jest.mock("../../src/db/pool");
jest.mock("../../src/email");

const request = require("supertest");
const app = require("../../src/index");
const db = require("../../src/db/pool");
const { resetDbMocks } = require("../helpers/mockDb");

// Issue #176: the public reads set a shared-cache Cache-Control before the
// handler runs, so a 404 or 500 from them was marked cacheable for 300 s at
// the edge, and responses from the terminal 404 handler had no Cache-Control
// at all, which Cloudflare's "respect origin" caches at its default TTL.
// Every error response must carry no-store.

const ID = "550e8400-e29b-41d4-a716-446655440000";
const CANDIDATE = { id: ID, name: "Eeva Ehdokas", photo_url: null, bio: null, constituency: "Helsingin vaalipiiri", party_id: "p1", party_name: "Vihreät" };

beforeEach(() => {
  resetDbMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe("error responses are never cacheable", () => {
  test("GET /api/candidates/:id for an unknown candidate (404)", async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    const res = await request(app).get(`/api/candidates/${ID}`);
    expect(res.status).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  test("GET /api/candidates/:id with a malformed id (400)", async () => {
    const res = await request(app).get("/api/candidates/not-a-uuid");
    expect(res.status).toBe(400);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  test("GET /api/candidates when the database fails (500)", async () => {
    db.query.mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));
    const res = await request(app).get("/api/candidates");
    expect(res.status).toBe(500);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  test("GET /api/candidates/:id when the database fails (500)", async () => {
    db.query.mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));
    const res = await request(app).get(`/api/candidates/${ID}`);
    expect(res.status).toBe(500);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  test("GET /api/question-sets when the database fails (500)", async () => {
    db.query.mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));
    const res = await request(app).get("/api/question-sets");
    expect(res.status).toBe(500);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  test.each(["/api/question-sets/nonexistent", "/api/candidates/x/y/z", "/api/nothing-here"])(
    "the terminal 404 handler: GET %s",
    async (path) => {
      const res = await request(app).get(path);
      expect(res.status).toBe(404);
      expect(res.headers["cache-control"]).toBe("no-store");
    }
  );
});

describe("successful public reads stay cacheable", () => {
  test("GET /api/candidates", async () => {
    db.query.mockResolvedValueOnce({ rows: [CANDIDATE] });
    const res = await request(app).get("/api/candidates");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toMatch(/^public, .*s-maxage=300/);
  });

  test("GET /api/candidates/:id", async () => {
    db.query.mockResolvedValueOnce({ rows: [CANDIDATE] }).mockResolvedValueOnce({ rows: [] });
    const res = await request(app).get(`/api/candidates/${ID}`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toMatch(/^public, .*s-maxage=300/);
  });

  test("a conditional GET answered 304 keeps the header", async () => {
    db.query.mockResolvedValue({ rows: [CANDIDATE] });
    const first = await request(app).get("/api/candidates");
    const res = await request(app).get("/api/candidates").set("If-None-Match", first.headers.etag);
    expect(res.status).toBe(304);
    expect(res.headers["cache-control"]).toMatch(/^public, /);
  });
});
