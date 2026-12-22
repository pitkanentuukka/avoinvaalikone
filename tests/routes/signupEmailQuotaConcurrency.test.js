// Real PostgreSQL is needed: only the database can show that parallel
// sign-ups to one address, on any backend, can't all get under the limit.
// Run with TEST_DATABASE_URL=postgres://... npm test -- --runInBand signupEmailQuotaConcurrency
// The real migrations are applied into a randomly named schema, which is
// dropped afterwards; existing application data is untouched.
jest.mock("../../src/db/pool");

const db = require("../../src/db/pool");
const { takeSignupEmailQuota, SIGNUP_EMAILS_PER_ADDRESS_PER_DAY } = require("../../src/signupEmailQuota");
const { migrationFiles, createSchema, dropSchema, applyMigrations } = require("../helpers/pgSchema");

const describeWithDb = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describeWithDb("sign-up emails per address on a real database", () => {
  let ctx;

  beforeAll(async () => {
    ctx = await createSchema("signup_quota_test");
    await applyMigrations(ctx.pool, migrationFiles());
  });

  afterAll(async () => {
    if (ctx) await dropSchema(ctx);
  });

  beforeEach(async () => {
    await ctx.pool.query("TRUNCATE signup_email_quota");
    db.query.mockReset();
    db.query.mockImplementation((...args) => ctx.pool.query(...args));
  });

  test("parallel sign-ups to one address get exactly the day's limit", async () => {
    const results = await Promise.all(
      Array.from({ length: SIGNUP_EMAILS_PER_ADDRESS_PER_DAY + 15 }, (_, i) =>
        takeSignupEmailQuota(i % 2 ? "eeva@example.fi" : " EEVA@Example.fi"))
    );

    expect(results.filter(Boolean)).toHaveLength(SIGNUP_EMAILS_PER_ADDRESS_PER_DAY);
  });

  test("another address has its own limit", async () => {
    for (let i = 0; i < SIGNUP_EMAILS_PER_ADDRESS_PER_DAY; i++) await takeSignupEmailQuota("eeva@example.fi");

    await expect(takeSignupEmailQuota("eeva@example.fi")).resolves.toBe(false);
    await expect(takeSignupEmailQuota("ville@example.fi")).resolves.toBe(true);
  });

  test("a day after the first email, the address has its full limit again", async () => {
    for (let i = 0; i <= SIGNUP_EMAILS_PER_ADDRESS_PER_DAY; i++) await takeSignupEmailQuota("eeva@example.fi");
    await ctx.pool.query("UPDATE signup_email_quota SET window_start = now() - interval '25 hours'");

    await expect(takeSignupEmailQuota("eeva@example.fi")).resolves.toBe(true);
    const { rows } = await ctx.pool.query("SELECT sent FROM signup_email_quota");
    expect(rows).toEqual([{ sent: 1 }]);
  });

  test("the table holds no address, and expired rows are pruned", async () => {
    await takeSignupEmailQuota("vanha@example.fi");
    await ctx.pool.query("UPDATE signup_email_quota SET window_start = now() - interval '25 hours'");
    await takeSignupEmailQuota("eeva@example.fi");

    const { rows } = await ctx.pool.query("SELECT * FROM signup_email_quota");
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/example\.fi/);
  });
});
