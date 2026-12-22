jest.mock("../../src/db/pool");

const crypto = require("crypto");
const db = require("../../src/db/pool");
const { takeSignupEmailQuota, SIGNUP_EMAILS_PER_ADDRESS_PER_DAY } = require("../../src/signupEmailQuota");

// Emails that a registration link can trigger (a new sign-up, or a repeat
// sign-up re-sending the link) are limited per recipient address, so that one
// link can't be used to mail the same stranger over and over.

const upsert = () => db.query.mock.calls.find(([sql]) => /INSERT INTO signup_email_quota/.test(sql));

beforeEach(() => {
  db.query.mockReset();
  db.query.mockResolvedValue({ rows: [] });
});

test("the limit leaves room for a party office registering several candidates under one address", () => {
  expect(SIGNUP_EMAILS_PER_ADDRESS_PER_DAY).toBeGreaterThanOrEqual(5);
  expect(SIGNUP_EMAILS_PER_ADDRESS_PER_DAY).toBeLessThanOrEqual(20);
});

test.each([
  [1, true],
  [SIGNUP_EMAILS_PER_ADDRESS_PER_DAY, true],
  [SIGNUP_EMAILS_PER_ADDRESS_PER_DAY + 1, false],
])("the %ith email to an address in a day is allowed: %s", async (count, allowed) => {
  db.query.mockImplementation(async (sql) =>
    (/INSERT INTO signup_email_quota/.test(sql) ? { rows: [{ sent: count }] } : { rows: [] }));

  await expect(takeSignupEmailQuota("eeva@example.fi")).resolves.toBe(allowed);
});

test("counts in one atomic statement, so parallel sign-ups can't all see room", async () => {
  db.query.mockImplementation(async (sql) =>
    (/INSERT INTO signup_email_quota/.test(sql) ? { rows: [{ sent: 1 }] } : { rows: [] }));

  await takeSignupEmailQuota("eeva@example.fi");

  expect(upsert()[0]).toMatch(/ON CONFLICT \(recipient_hash\) DO UPDATE/);
  expect(upsert()[0]).toMatch(/RETURNING sent/);
});

test("stores a hash of the normalised address, never the address", async () => {
  db.query.mockImplementation(async (sql) =>
    (/INSERT INTO signup_email_quota/.test(sql) ? { rows: [{ sent: 1 }] } : { rows: [] }));

  await takeSignupEmailQuota("  Eeva@Example.FI ");

  const expected = crypto.createHash("sha256").update("eeva@example.fi").digest("hex");
  expect(upsert()[1]).toEqual([expected]);
  for (const [, params] of db.query.mock.calls) {
    expect(JSON.stringify(params ?? [])).not.toMatch(/eeva@/i);
  }
});

// Plus-addressing reaches the same mailbox, so it mustn't give a fresh limit.
test("an address with a +tag counts as the same mailbox", async () => {
  db.query.mockImplementation(async (sql) =>
    (/INSERT INTO signup_email_quota/.test(sql) ? { rows: [{ sent: 1 }] } : { rows: [] }));

  await takeSignupEmailQuota("Eeva+vaalit2027@Example.fi");

  const expected = crypto.createHash("sha256").update("eeva@example.fi").digest("hex");
  expect(upsert()[1]).toEqual([expected]);
});

test("an internationalised domain counts the same in either form", async () => {
  db.query.mockImplementation(async (sql) =>
    (/INSERT INTO signup_email_quota/.test(sql) ? { rows: [{ sent: 1 }] } : { rows: [] }));

  await takeSignupEmailQuota("matti@äänekoski.fi");
  await takeSignupEmailQuota("Matti@XN--NEKOSKI-4WAA.FI");

  const hashes = db.query.mock.calls.filter(([sql]) => /INSERT INTO signup_email_quota/.test(sql)).map(([, p]) => p[0]);
  expect(hashes).toHaveLength(2);
  expect(hashes[0]).toBe(hashes[1]);
  expect(hashes[0]).toBe(crypto.createHash("sha256").update("matti@xn--nekoski-4waa.fi").digest("hex"));
});

// A recovery uses the stored address, which predates the stricter check.
test("a stored address the check now refuses is counted by its lower-cased form", async () => {
  db.query.mockImplementation(async (sql) =>
    (/INSERT INTO signup_email_quota/.test(sql) ? { rows: [{ sent: 1 }] } : { rows: [] }));

  await expect(takeSignupEmailQuota(" Eeva@Example.fi; ")).resolves.toBe(true);

  const expected = crypto.createHash("sha256").update("eeva@example.fi;").digest("hex");
  expect(upsert()[1]).toEqual([expected]);
});

test("rows older than a day are pruned", async () => {
  db.query.mockImplementation(async (sql) =>
    (/INSERT INTO signup_email_quota/.test(sql) ? { rows: [{ sent: 1 }] } : { rows: [] }));

  await takeSignupEmailQuota("eeva@example.fi");

  expect(db.query.mock.calls.some(([sql]) =>
    /DELETE FROM signup_email_quota WHERE window_start < now\(\) - interval '24 hours'/.test(sql))).toBe(true);
});
