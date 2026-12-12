const crypto = require("crypto");
const db = require("./db/pool");

// How many emails a sign-up may trigger to one address in a day (a new
// registration, or a repeat one re-sending the existing link). A registration
// link is shared with a whole party, and the sign-up form takes any address,
// so this stops one link being used to mail the same person over and over.
// It leaves room for a party office that registers several candidates under
// one shared address; their links are shown on screen in any case. Sends by
// the party secretary or the admin don't count and aren't limited.
const SIGNUP_EMAILS_PER_ADDRESS_PER_DAY = 10;

// The mailbox an address reaches: lower-cased, without a +tag, which most
// providers ignore, so that tags don't give the same person a fresh limit.
function recipientHash(email) {
  const [local, domain] = email.trim().toLowerCase().split("@");
  const mailbox = `${local.split("+")[0] || local}@${domain}`;
  return crypto.createHash("sha256").update(mailbox).digest("hex");
}

// Counts one email to this address and resolves true if it is within the
// day's limit. The count is one upsert, so parallel sign-ups on any backend
// can't all see room; a refused attempt still counts, which only keeps the
// address over the limit until its day is up.
async function takeSignupEmailQuota(email) {
  await db.query("DELETE FROM signup_email_quota WHERE window_start < now() - interval '24 hours'");
  const { rows: [row] } = await db.query(
    `INSERT INTO signup_email_quota (recipient_hash, window_start, sent)
     VALUES ($1, now(), 1)
     ON CONFLICT (recipient_hash) DO UPDATE SET
       window_start = CASE WHEN signup_email_quota.window_start < now() - interval '24 hours'
                           THEN now() ELSE signup_email_quota.window_start END,
       sent = CASE WHEN signup_email_quota.window_start < now() - interval '24 hours'
                   THEN 1 ELSE signup_email_quota.sent + 1 END
     RETURNING sent`,
    [recipientHash(email)]
  );
  return row.sent <= SIGNUP_EMAILS_PER_ADDRESS_PER_DAY;
}

module.exports = { takeSignupEmailQuota, SIGNUP_EMAILS_PER_ADDRESS_PER_DAY };
