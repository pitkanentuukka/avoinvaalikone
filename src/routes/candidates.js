const { Router } = require("express");
const db = require("../db/pool");
const { begin, commit, rollback } = require("../db/transaction");
const { requirePartyToken, requireCandidateToken, requireRegistrationToken } = require("../middleware/auth");
const { isValidLength, isValidUrl, isValidEmail, validateUUIDParam, isValidUUID, quoteList, expectedEmailParam } = require("../middleware/validation");
const { publicCache, noStore } = require("../middleware/cacheControl");
const microCache = require("../middleware/microCache");
const { candidateReads, listReads } = require("../middleware/publicReadLimiter");
const redisStore = require("../middleware/rateLimitStore");
const { failOpenLimiter } = require("../middleware/rateLimiter");
const { sendCandidateLinkEmail } = require("../email");
const { takeSignupEmailQuota, SIGNUP_EMAILS_PER_ADDRESS_PER_DAY } = require("../signupEmailQuota");

const router = Router();

// Party, candidate and registration tokens are bearer credentials. Rate-limit
// the token-gated routes so the token space cannot be brute-forced (public
// reads below have the looser limits in publicReadLimiter.js instead).
function tokenLimiter(prefix, max) {
  return failOpenLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max,
    message: { error: "Liian monta pyyntöä. Yritä myöhemmin uudelleen." },
    skip: (req) => process.env.NODE_ENV !== "production",
    store: redisStore(prefix),
    // Fails open on Redis errors: tokens are high-entropy, so a transient
    // outage dropping the brute-force cap is a lesser evil than 500ing
    // candidate edits.
  });
}

router.use("/party", tokenLimiter("rl:party:", 60), noStore);
// Higher caps for candidates: a campaign event can put dozens of candidates
// behind one office IP, each loading, registering and saving several times.
router.use("/register", tokenLimiter("rl:register:", 100), noStore);
router.use("/me", tokenLimiter("rl:me:", 300), noStore);

const frontendBaseUrl = () => process.env.CORS_ORIGIN || "http://localhost:5173";

// Postgres CHECK violation — candidates_constituency_valid rejects anything
// outside the 13 parliamentary constituencies.
const CHECK_VIOLATION = "23514";
// A profile update that would give the candidate the same name and address
// as another candidate of their party (idx_candidates_registration_identity).
const UNIQUE_VIOLATION = "23505";
const isIdentityConflict = (err) =>
  err.code === UNIQUE_VIOLATION && err.constraint === "idx_candidates_registration_identity";
const EMAIL_CHANGED_ERROR =
  "Ehdokkaan sähköpostiosoite on muuttunut. Lataa sivu uudelleen ja tarkista osoite ennen kuin vaihdat linkin.";
const IDENTITY_CONFLICT_ERROR = "Puolueessasi on jo ehdokas tällä nimellä ja sähköpostiosoitteella";

// A name is one line wherever it is shown. Line breaks, tabs, other control
// characters and Unicode line separators become a space. Invisible format
// characters (bidi controls, direction marks, zero-width spaces, soft
// hyphens, tags) and blank fillers are dropped, as they can make a name
// display as other text or as nothing; zero-width joiners stay, since some
// scripts and emoji need them. Ordinary spaces are kept as typed: the
// registration identity compares lower(btrim(name)), so collapsing them
// would miss an existing sign-up. Cleaned rather than refused, so that a
// name stored before this rule can still be saved: the profile is sent with
// every answer save.
function cleanName(name) {
  if (typeof name !== "string") return name;
  return name
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/[[\p{Cf}\u115F\u1160\u3164\uFFA0]--[\u200C\u200D]]/gv, "");
}

// The profile fields with the name cleaned (cleanName); validate and store
// this, never the raw request body.
const profileFields = (body) => ({ ...body, name: cleanName(body.name) });

/**
 * Validate the candidate profile fields shared by self-registration and
 * profile updates. Returns a Finnish error message, or null if valid.
 */
function profileError({ name, photoUrl, bio, email, constituency }) {
  // At least one letter or digit: joiners and blank characters that cleanName
  // keeps would otherwise show voters an empty name.
  if (typeof name !== "string" || !/[\p{L}\p{N}]/u.test(name)) {
    return "Ehdokkaan nimi vaaditaan";
  }
  if (!isValidLength(name, 255)) {
    return "Ehdokkaan nimi on liian pitkä (maksimi: 255 merkkiä)";
  }
  if (typeof constituency !== "string" || !constituency.trim()) {
    return "Vaalipiiri vaaditaan";
  }
  if (!isValidLength(constituency, 255)) {
    return "Vaalipiiri on liian pitkä (maksimi: 255 merkkiä)";
  }
  // Required: it is how a candidate gets their personal link back if they lose it.
  if (typeof email !== "string" || !email.trim()) {
    return "Sähköpostiosoite vaaditaan";
  }
  if (!isValidLength(email, 255)) {
    return "Sähköpostiosoite on liian pitkä (maksimi: 255 merkkiä)";
  }
  if (!isValidEmail(email.trim())) {
    return "Sähköpostiosoite on virheellinen";
  }
  if (photoUrl != null && photoUrl !== "") {
    if (!isValidLength(photoUrl, 500)) {
      return "Kuvan URL on liian pitkä (maksimi: 500 merkkiä)";
    }
    if (!isValidUrl(photoUrl)) {
      return "Kuvan URL on virheellinen (vaaditaan http:// tai https://)";
    }
  }
  if (bio != null && bio !== "" && !isValidLength(bio, 1000)) {
    return "Biografia on liian pitkä (maksimi: 1000 merkkiä)";
  }
  return null;
}

/** Shape candidate_answers rows into the { [questionId]: {...} } dict the UI uses. */
function answersDict(rows) {
  return rows.reduce((acc, a) => {
    acc[a.question_id] = {
      value: a.value,
      explanation: a.explanation,
      answeredAt: a.answered_at,
    };
    return acc;
  }, {});
}

// ─── Public ───

// GET /api/candidates — list all candidates with party info
router.get("/", publicCache(300), microCache(), listReads, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT c.id, c.name, c.photo_url, c.bio, c.constituency, c.created_at,
              p.id AS party_id, p.name AS party_name
       FROM candidates c
       JOIN parties p ON p.id = c.party_id
       ORDER BY p.name, c.name`
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/candidates/:id — single candidate with all answers
router.get("/:id", validateUUIDParam("id"), publicCache(300), microCache(), candidateReads, async (req, res, next) => {
  try {
    const { rows: cRows } = await db.query(
      `SELECT c.id, c.name, c.photo_url, c.bio, c.constituency, c.created_at,
              p.id AS party_id, p.name AS party_name
       FROM candidates c
       JOIN parties p ON p.id = c.party_id
       WHERE c.id = $1`,
      [req.params.id]
    );
    if (cRows.length === 0) {
      return res.status(404).json({ error: "Ehdokasta ei löytynyt" });
    }

    const { rows: answers } = await db.query(
      `SELECT ca.question_id, ca.value, ca.explanation, ca.answered_at
       FROM candidate_answers ca
       WHERE ca.candidate_id = $1`,
      [req.params.id]
    );

    res.json({ ...cRows[0], answers: answersDict(answers) });
  } catch (err) {
    next(err);
  }
});

// ─── Party-token gated (secretary's management access) ───
// The party can see its candidates, re-send their links, rotate a candidate's
// link (the new one goes only to the candidate's email), remove sign-ups and
// rotate the registration link — but never sees candidate tokens, so it cannot
// change a candidate's profile or answers.

// GET /api/candidates/party/:partyToken — party overview
router.get("/party/:partyToken", requirePartyToken, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT c.id, c.name, c.photo_url, c.email, c.constituency, c.created_at,
              (SELECT COUNT(*) FROM candidate_answers ca
               WHERE ca.candidate_id = c.id
                 AND EXISTS (
                   SELECT 1 FROM question_set_questions qsq
                   JOIN question_sets qs ON qs.id = qsq.question_set_id
                   WHERE qsq.question_id = ca.question_id
                     AND qs.status = 'approved' AND qs.hidden = false
                 )) AS answer_count
       FROM candidates c
       WHERE c.party_id = $1
       ORDER BY c.name`,
      [req.party.id]
    );
    res.json({
      party: { id: req.party.id, name: req.party.name, registrationToken: req.party.registration_token },
      candidates: rows,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/candidates/party/:partyToken/registration-token — rotate the
// registration link (e.g. it leaked). Existing candidates are unaffected.
router.post("/party/:partyToken/registration-token", requirePartyToken, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      "UPDATE parties SET registration_token = DEFAULT WHERE id = $1 RETURNING registration_token",
      [req.party.id]
    );
    res.json({ registrationToken: rows[0].registration_token });
  } catch (err) {
    next(err);
  }
});

// POST /api/candidates/party/:partyToken/candidates/:id/send-link — email the
// candidate their personal link. Only ever goes to the candidate's own address.
router.post(
  "/party/:partyToken/candidates/:id/send-link",
  requirePartyToken,
  validateUUIDParam("id"),
  async (req, res, next) => {
    try {
      const { rows } = await db.query(
        "SELECT id, name, email, token FROM candidates WHERE id = $1 AND party_id = $2",
        [req.params.id, req.party.id]
      );
      if (rows.length === 0) {
        return res.status(404).json({ error: "Ehdokasta ei löytynyt tässä puolueessa" });
      }
      if (!rows[0].email) {
        return res.status(409).json({ error: "Ehdokkaalla ei ole sähköpostiosoitetta" });
      }
      // Without SMTP nothing can be sent: not a transient failure (502).
      if (!process.env.SMTP_HOST) {
        return res.status(503).json({ error: "Sähköpostin lähetys ei ole käytössä" });
      }
      try {
        await sendCandidateLinkEmail(rows[0], req.party.name, frontendBaseUrl());
      } catch (mailErr) {
        console.error("Ehdokaslinkin lähetys epäonnistui:", mailErr);
        return res.status(502).json({ error: "Sähköpostin lähetys epäonnistui" });
      }
      res.json({ sent: true });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/candidates/party/:partyToken/candidates/:id/token — rotate the
// candidate's personal link (e.g. it leaked) and email the new one to the
// candidate. The old link stops working at once; profile and answers are kept.
// The response never carries the new token. Refused before rotating when the
// new link couldn't be emailed at all, since the party can't hand it over.
// Optional { expectedEmail }: the address the secretary was shown. Whoever
// holds a leaked link can change the address to their own, so a changed one
// gets 409 and nothing is rotated.
router.post(
  "/party/:partyToken/candidates/:id/token",
  requirePartyToken,
  validateUUIDParam("id"),
  async (req, res, next) => {
    const expectedEmail = expectedEmailParam(req.body);
    if (expectedEmail === undefined) {
      return res.status(400).json({ error: "Virheellinen sähköpostiosoite" });
    }
    try {
      const { rows: found } = await db.query(
        "SELECT id, email FROM candidates WHERE id = $1 AND party_id = $2",
        [req.params.id, req.party.id]
      );
      if (found.length === 0) {
        return res.status(404).json({ error: "Ehdokasta ei löytynyt tässä puolueessa" });
      }
      if (!found[0].email) {
        return res.status(409).json({ error: "Ehdokkaalla ei ole sähköpostiosoitetta" });
      }
      if (!process.env.SMTP_HOST) {
        return res.status(503).json({ error: "Sähköpostin lähetys ei ole käytössä" });
      }
      // The address is compared here, in SQL only (one set of trim and case
      // rules), so it can't change between the check and the rotation.
      const { rows } = await db.query(
        `UPDATE candidates SET token = DEFAULT
         WHERE id = $1 AND party_id = $2
           AND ($3::text IS NULL OR lower(btrim(coalesce(email, ''))) = lower(btrim($3)))
         RETURNING id, name, email, token`,
        [req.params.id, req.party.id, expectedEmail]
      );
      if (rows.length === 0) {
        // Removed since the SELECT, or (with expectedEmail) its address changed.
        const { rows: still } = expectedEmail === null
          ? { rows: [] }
          : await db.query("SELECT id FROM candidates WHERE id = $1 AND party_id = $2", [req.params.id, req.party.id]);
        return still.length
          ? res.status(409).json({ error: EMAIL_CHANGED_ERROR })
          : res.status(404).json({ error: "Ehdokasta ei löytynyt tässä puolueessa" });
      }
      try {
        await sendCandidateLinkEmail(rows[0], req.party.name, frontendBaseUrl());
      } catch (mailErr) {
        console.error("Ehdokaslinkin lähetys epäonnistui:", mailErr);
        return res.status(502).json({
          error: "Linkki vaihdettiin, mutta sähköpostin lähetys epäonnistui. Lähetä uusi linkki uudelleen.",
        });
      }
      res.json({ rotated: true, sent: true });
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /api/candidates/party/:partyToken/candidates/:id — remove a candidate
// (e.g. a sign-up that isn't really the party's candidate).
router.delete(
  "/party/:partyToken/candidates/:id",
  requirePartyToken,
  validateUUIDParam("id"),
  async (req, res, next) => {
    try {
      const { rowCount } = await db.query(
        "DELETE FROM candidates WHERE id = $1 AND party_id = $2",
        [req.params.id, req.party.id]
      );
      if (rowCount === 0) {
        return res.status(404).json({ error: "Ehdokasta ei löytynyt tässä puolueessa" });
      }
      res.json({ deleted: true });
    } catch (err) {
      next(err);
    }
  }
);

// ─── Registration-link gated (candidate self-registration) ───

// GET /api/candidates/register/:registrationToken — which party this link is for
router.get("/register/:registrationToken", requireRegistrationToken, (req, res) => {
  res.json({ party: { name: req.party.name } });
});

// Same expressions as idx_candidates_registration_identity (migration 015),
// so the lookup uses that index. Parameters: party id, trimmed name and email.
const FIND_REGISTRATION_SQL = `SELECT id, name, email, token FROM candidates
       WHERE party_id = $1 AND lower(btrim(name)) = lower($2) AND lower(btrim(email)) = lower($3)`;

const ALREADY_REGISTERED_ASK_PARTY =
  "Olet jo rekisteröitynyt näillä tiedoilla. Pyydä puolueesi yhteyshenkilöä lähettämään linkkisi uudelleen.";

// A repeat sign-up: email the existing link to the registered address. The
// response never carries the token — whoever submitted the form may not be
// the candidate.
async function recoverRegistration(res, existing, partyName) {
  let sent = false;
  try {
    if (!process.env.SMTP_HOST) {
      // Nothing to send; don't use up the address's limit.
    } else if (await takeSignupEmailQuota(existing.email)) {
      await sendCandidateLinkEmail(existing, partyName, frontendBaseUrl());
      sent = true;
    } else {
      console.warn(`Ehdokaslinkkiä ei lähetetty uudelleen: osoitteen päiväraja (${SIGNUP_EMAILS_PER_ADDRESS_PER_DAY}) täynnä`);
    }
  } catch (mailErr) {
    console.error("Ehdokaslinkin lähetys epäonnistui:", mailErr);
  }
  return res.status(409).json({
    error: sent
      ? "Olet jo rekisteröitynyt näillä tiedoilla. Lähetimme henkilökohtaisen linkkisi sähköpostiisi."
      : ALREADY_REGISTERED_ASK_PARTY,
  });
}

// POST /api/candidates/register/:registrationToken — candidate signs up.
// Returns the candidate's personal token; they are visible to voters at once.
router.post("/register/:registrationToken", requireRegistrationToken, async (req, res, next) => {
  try {
    const profile = profileFields(req.body);
    const error = profileError(profile);
    if (error) {
      return res.status(400).json({ error });
    }
    const { name, photoUrl, bio, email, constituency } = profile;
    const identity = [req.party.id, name.trim(), email.trim()];

    // Signing up again with the same name and address is almost always a
    // candidate who lost their link. Don't create a duplicate visible to
    // voters — send the existing link to that (already registered) address
    // instead. Matching on name too lets a party office register several
    // candidates under one shared address.
    //
    // The unique index enforces this identity (issue #151): when an
    // overlapping sign-up inserts first, ON CONFLICT DO NOTHING returns no
    // row and the next round finds and recovers that candidate. A second
    // round only inserts if that candidate was removed in between.
    let candidate;
    for (let attempt = 0; attempt < 2 && !candidate; attempt++) {
      const { rows: existing } = await db.query(FIND_REGISTRATION_SQL, identity);
      if (existing.length > 0) {
        return recoverRegistration(res, existing[0], req.party.name);
      }
      ({ rows: [candidate] } = await db.query(
        `INSERT INTO candidates (party_id, name, photo_url, bio, email, constituency)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (party_id, lower(btrim(name)), lower(btrim(email))) DO NOTHING
         RETURNING id, name, photo_url, bio, email, constituency, token, created_at`,
        [req.party.id, name.trim(), photoUrl?.trim() || null, bio?.trim() || null, email.trim(), constituency.trim()]
      ));
    }
    if (!candidate) {
      return res.status(409).json({ error: ALREADY_REGISTERED_ASK_PARTY });
    }
    res.status(201).json(candidate);

    // The link is also shown on screen, so a failed or skipped email isn't
    // fatal. Each address gets a limited number of sign-up emails a day.
    if (process.env.SMTP_HOST) {
      takeSignupEmailQuota(candidate.email)
        .then((allowed) => {
          if (allowed) return sendCandidateLinkEmail(candidate, req.party.name, frontendBaseUrl());
          console.warn(`Ehdokaslinkkiä ei lähetetty: osoitteen päiväraja (${SIGNUP_EMAILS_PER_ADDRESS_PER_DAY}) täynnä`);
        })
        .catch((err) => console.error("Ehdokaslinkin lähetys epäonnistui:", err));
    }
  } catch (err) {
    if (err.code === CHECK_VIOLATION) {
      return res.status(400).json({ error: "Virheellinen vaalipiiri" });
    }
    next(err);
  }
});

// ─── Candidate-token gated (the candidate's personal link) ───

// GET /api/candidates/me/:candidateToken — own profile and answers
router.get("/me/:candidateToken", requireCandidateToken, async (req, res, next) => {
  try {
    const { rows: [candidate] } = await db.query(
      "SELECT id, name, photo_url, bio, email, constituency FROM candidates WHERE id = $1",
      [req.candidate.id]
    );
    const { rows: answers } = await db.query(
      `SELECT question_id, value, explanation, answered_at
       FROM candidate_answers WHERE candidate_id = $1`,
      [req.candidate.id]
    );
    res.json({
      ...candidate,
      party: { id: req.candidate.party_id, name: req.candidate.party_name },
      answers: answersDict(answers),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Lock and validate a candidate's answers inside the caller's transaction;
 * writes nothing (upsertAnswers does).
 * answers: { [questionId]: { value: 0-4, explanation?: string } }
 * Returns { error } (the caller rolls back) or { toSave, skipped }.
 */
async function checkAnswers(client, answers) {
  // Skip questions that no longer exist (merged or deleted while the
  // candidate had the form open) instead of failing the whole save on a
  // foreign-key violation; their ids are returned so the UI can say so.
  // FOR KEY SHARE makes a concurrent delete or merge wait for this save, so
  // a question can't vanish between this check and the upsert. Every admin
  // path that deletes questions locks them in id order first (lockQuestions
  // or deleteOrphanQuestions in questionSets.js), so locking in the same
  // order can't deadlock.
  const ids = Object.keys(answers).filter(isValidUUID);
  const { rows: existingRows } = ids.length
    ? await client.query(
        "SELECT id, statement FROM questions WHERE id = ANY($1) ORDER BY id FOR KEY SHARE",
        [ids]
      )
    : { rows: [] };
  const statements = new Map(existingRows.map((r) => [r.id, r.statement]));

  // Validate everything up front and reject the whole save if anything is
  // off, so the candidate never sees "saved" for an answer that wasn't.
  const toSave = [];
  const skipped = [];
  const invalidValue = [];
  const tooLong = [];
  for (const [questionId, answer] of Object.entries(answers)) {
    if (answer == null) continue; // nothing to save for this question
    if (!statements.has(questionId)) {
      skipped.push(questionId);
      continue;
    }
    if (typeof answer !== "object") {
      invalidValue.push(statements.get(questionId));
      continue;
    }

    const value = typeof answer.value === "string" && /^\d$/.test(answer.value) ? Number(answer.value) : answer.value;
    const explanation = answer.explanation ?? "";
    if (!Number.isInteger(value) || value < 0 || value > 4 || typeof explanation !== "string") {
      invalidValue.push(statements.get(questionId));
    } else if (explanation.trim().length > 500) {
      tooLong.push(statements.get(questionId));
    } else {
      toSave.push([questionId, value, explanation.trim()]);
    }
  }
  if (invalidValue.length || tooLong.length) {
    const errors = [];
    const inQuestions = (list) => `${list.length > 1 ? "kysymyksissä" : "kysymyksessä"}: ${quoteList(list)}`;
    if (invalidValue.length) errors.push(`Virheellinen vastaus ${inQuestions(invalidValue)}`);
    if (tooLong.length) errors.push(`Liian pitkä perustelu (maksimi: 500 merkkiä) ${inQuestions(tooLong)}`);
    return { error: errors.join(". ") };
  }
  return { toSave, skipped };
}

/** Upsert the rows checkAnswers() returned in toSave. */
async function upsertAnswers(client, candidateId, toSave) {
  for (const [questionId, value, explanation] of toSave) {
    await client.query(
      `INSERT INTO candidate_answers (candidate_id, question_id, value, explanation)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (candidate_id, question_id)
       DO UPDATE SET value = $3, explanation = $4, answered_at = now()`,
      [candidateId, questionId, value, explanation]
    );
  }
}

const UPDATE_PROFILE_SQL = `UPDATE candidates
       SET name = $1, photo_url = $2, bio = $3, email = $4, constituency = $5, updated_at = now()
       WHERE id = $6 AND token = $7
       RETURNING id, name, photo_url, bio, email, constituency, updated_at`;

// PUT /api/candidates/me/:candidateToken — update own profile (full replace),
// and optionally save answers ({ ...profile, answers }, same shape as
// PUT .../answers) in the same transaction, so a rejected answer doesn't
// leave the profile change stored behind an error. With answers, the
// response also carries { saved, skipped }.
router.put("/me/:candidateToken", requireCandidateToken, async (req, res, next) => {
  const profile = profileFields(req.body);
  const error = profileError(profile);
  if (error) {
    return res.status(400).json({ error });
  }
  const { name, photoUrl, bio, email, constituency, answers } = profile;
  if (answers != null && (typeof answers !== "object" || Array.isArray(answers))) {
    return res.status(400).json({ error: "Vastaukset ovat virheellisessä muodossa" });
  }
  // The token too, not just the id it resolved to: a save that passed the
  // token lookup just before the link was rotated must not land after it.
  const params = [
    name.trim(), photoUrl?.trim() || null, bio?.trim() || null, email.trim(), constituency.trim(),
    req.candidate.id, req.params.candidateToken,
  ];

  let client;
  try {
    if (answers == null) {
      const { rows } = await db.query(UPDATE_PROFILE_SQL, params);
      if (!rows.length) {
        // Removed by their party, or the link rotated, since the token lookup.
        return res.status(404).json({ error: "Virheellinen ehdokastunniste" });
      }
      return res.json(rows[0]);
    }

    client = await db.getClient();
    await begin(client);
    const result = await checkAnswers(client, answers);
    if (result.error) {
      await rollback(client);
      return res.status(400).json({ error: result.error });
    }
    // Profile before the answers, so a candidate removed by their party since
    // the token lookup gets a 404 here rather than an FK violation on the
    // upsert. Lock order is questions → candidate row → answers, the same as
    // PUT .../answers; the admin delete/merge paths lock questions first too.
    const { rows } = await client.query(UPDATE_PROFILE_SQL, params);
    if (!rows.length) {
      await rollback(client);
      return res.status(404).json({ error: "Virheellinen ehdokastunniste" });
    }
    await upsertAnswers(client, req.candidate.id, result.toSave);
    await commit(client);
    res.json({ ...rows[0], saved: result.toSave.length, skipped: result.skipped });
  } catch (err) {
    await rollback(client);
    if (err.code === CHECK_VIOLATION) {
      return res.status(400).json({ error: "Virheellinen vaalipiiri" });
    }
    if (isIdentityConflict(err)) {
      return res.status(409).json({ error: IDENTITY_CONFLICT_ERROR });
    }
    next(err);
  } finally {
    client?.release();
  }
});

// PUT /api/candidates/me/:candidateToken/answers — save own answers (upsert)
router.put("/me/:candidateToken/answers", requireCandidateToken, async (req, res, next) => {
  const { answers } = req.body;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return res.status(400).json({ error: "Vastaukset ovat virheellisessä muodossa" });
  }

  let client;
  try {
    client = await db.getClient();
    await begin(client);
    const result = await checkAnswers(client, answers);
    if (result.error) {
      await rollback(client);
      return res.status(400).json({ error: result.error });
    }
    // Candidate row before the answers, the same order as PUT /me with
    // answers, so concurrent saves through the two routes can't deadlock.
    const { rowCount } = await client.query(
      "UPDATE candidates SET updated_at = now() WHERE id = $1 AND token = $2",
      [req.candidate.id, req.params.candidateToken]
    );
    if (!rowCount) {
      // Removed by their party, or the link rotated, since the token lookup.
      await rollback(client);
      return res.status(404).json({ error: "Virheellinen ehdokastunniste" });
    }
    await upsertAnswers(client, req.candidate.id, result.toSave);
    await commit(client);
    res.json({ saved: result.toSave.length, skipped: result.skipped });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client?.release();
  }
});

module.exports = router;
