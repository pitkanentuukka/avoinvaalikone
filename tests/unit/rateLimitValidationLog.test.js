const express = require("express");
const request = require("supertest");
const { failOpenLimiter } = require("../../src/middleware/rateLimiter");
const { StoreError } = require("../../src/middleware/rateLimitStore");

// Issue #183: express-rate-limit 7 turned its per-request validations off
// only after the first successful increment, so while the store failed
// (Redis down, even from startup) every request whose check failed (an
// undefined req.ip from a client that hung up first) logged a full stack:
// the flood #156 removed for store errors. Since express-rate-limit 8.6
// (8.7.4 installed by #208; 8.0–8.5 still behave like 7) each check runs once
// per limiter, whatever the store does, so package.json's floor must stay at
// 8.6 or above. This pins that: a library change bringing the flood back
// fails here.

const failingStore = () => ({
  init() {},
  async increment() {
    throw new StoreError("Redis is down");
  },
  async decrement() {},
  async resetKey() {},
});

function app(limiter) {
  const a = express();
  // The client closed the socket before the limiter ran. (An undefined ip
  // also stands for the other request-time checks: they share the wrapper.)
  a.use((req, res, next) => {
    if (!req.headers["x-forwarded-for"]) Object.defineProperty(req, "ip", { value: undefined });
    next();
  });
  a.use(limiter);
  a.get("/", (req, res) => res.send("ok"));
  return a;
}

let errors;
beforeEach(() => {
  errors = jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test("a failing check logs once per limiter while the store fails", async () => {
  const limited = app(failOpenLimiter({ windowMs: 60_000, max: 2, store: failingStore() }));
  for (let i = 0; i < 20; i++) expect((await request(limited).get("/")).status).toBe(200);

  const validationErrors = errors.mock.calls.filter(([e]) => e?.name === "ValidationError");
  expect(validationErrors).toHaveLength(1);
  expect(validationErrors[0][0].code).toBe("ERR_ERL_UNDEFINED_IP_ADDRESS");
});

test("an unexpected X-Forwarded-For (trust proxy off) is logged once too", async () => {
  const limited = app(failOpenLimiter({ windowMs: 60_000, max: 2, store: failingStore() }));
  for (let i = 0; i < 10; i++) {
    expect((await request(limited).get("/").set("X-Forwarded-For", "203.0.113.7")).status).toBe(200);
  }
  const codes = errors.mock.calls.filter(([e]) => e?.name === "ValidationError").map(([e]) => e.code);
  expect(codes).toEqual(["ERR_ERL_UNEXPECTED_X_FORWARDED_FOR"]);
});

test("each limiter logs its own once, not once per request", async () => {
  const limiters = [1, 2, 3].map(() => failOpenLimiter({ windowMs: 60_000, max: 2, store: failingStore() }));
  for (const limiter of limiters) {
    const limited = app(limiter);
    for (let i = 0; i < 5; i++) await request(limited).get("/");
  }
  expect(errors.mock.calls.filter(([e]) => e?.name === "ValidationError")).toHaveLength(3);
});
