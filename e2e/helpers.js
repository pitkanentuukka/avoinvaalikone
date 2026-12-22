/**
 * Shared helpers for E2E tests.
 *
 * All API helpers use Playwright's request context and talk directly
 * to the backend at http://localhost:3000.
 *
 * Backend expects camelCase request bodies but returns snake_case from DB.
 */

require("dotenv").config();

const ADMIN_SECRET = process.env.ADMIN_SECRET || "password";
const API = "http://localhost:3000/api";

/** Headers for admin-authenticated requests. */
function adminHeaders() {
  return { Authorization: `Bearer ${ADMIN_SECRET}` };
}

/** POST JSON and return parsed body. */
async function post(request, path, body, headers = {}) {
  const res = await request.post(`${API}${path}`, {
    data: body,
    headers: { "Content-Type": "application/json", ...headers },
  });
  return { res, body: await res.json() };
}

/** GET and return parsed body. */
async function get(request, path, headers = {}) {
  const res = await request.get(`${API}${path}`, { headers });
  return { res, body: await res.json() };
}

/** PATCH and return parsed body. */
async function patch(request, path, headers = {}) {
  const res = await request.patch(`${API}${path}`, { headers });
  return { res, body: await res.json() };
}

/** PATCH JSON and return parsed body. */
async function patchJson(request, path, body, headers = {}) {
  const res = await request.patch(`${API}${path}`, {
    data: body,
    headers: { "Content-Type": "application/json", ...headers },
  });
  return { res, body: await res.json() };
}

/** DELETE and return parsed body. */
async function del(request, path, headers = {}) {
  const res = await request.delete(`${API}${path}`, { headers });
  return { res, body: await res.json() };
}

/** PUT JSON and return parsed body. */
async function put(request, path, body, headers = {}) {
  const res = await request.put(`${API}${path}`, {
    data: body,
    headers: { "Content-Type": "application/json", ...headers },
  });
  return { res, body: await res.json() };
}

// ─── Composite helpers ───

/** Create a party via admin API. Returns the party object (snake_case keys). */
async function createParty(request, name, email) {
  const { body } = await post(
    request,
    "/admin/parties",
    { name, email: email || null },
    adminHeaders()
  );
  return body;
}

/**
 * Submit a question set via public API. Returns the created set (snake_case keys).
 * Backend expects camelCase body: { ngoName, ngoEmail, logoUrl, title, questions }
 */
async function submitQuestionSet(request, { ngoName, title, questions, ngoEmail, logoUrl }) {
  const { body } = await post(request, "/question-sets", {
    ngoName,
    ngoEmail: ngoEmail || null,
    logoUrl: logoUrl || null,
    title,
    questions: questions.map((q) => (typeof q === "string" ? q : q)),
  });
  return body;
}

/** Approve a question set via admin API. */
async function approveQuestionSet(request, id) {
  const { body } = await patch(
    request,
    `/admin/question-sets/${id}/approve`,
    adminHeaders()
  );
  return body;
}

/**
 * Review a pending question set via admin API, as the admin panel's
 * "Päätä arvostelu" does. `reviews` defaults to accepting every question.
 * A set with questions left ends up approved but hidden ("Odottaa julkaisua").
 */
async function reviewQuestionSet(request, qs, reviews) {
  const { res, body } = await patchJson(
    request,
    `/admin/question-sets/${qs.id}/review`,
    { reviews: reviews || qs.questions.map((q) => ({ questionId: q.id, rejected: false })) },
    adminHeaders()
  );
  if (!res.ok()) throw new Error(`review failed: ${res.status()} ${JSON.stringify(body)}`);
  return body;
}

/** Make an approved set visible to voters via admin API ("Julkaise"). */
async function unhideQuestionSet(request, id) {
  const { res, body } = await patch(request, `/admin/question-sets/${id}/unhide`, adminHeaders());
  if (!res.ok()) throw new Error(`unhide failed: ${res.status()} ${JSON.stringify(body)}`);
  return body;
}

/** Every question set with its questions, as the admin panel sees them. */
async function adminQuestionSets(request) {
  const { res, body } = await get(request, "/admin/question-sets", adminHeaders());
  if (!res.ok()) throw new Error(`admin set list failed: ${res.status()}`);
  return body;
}

/** Merge duplicate questions into a canonical one via admin API. */
async function mergeQuestions(request, keepId, dropIds) {
  return post(
    request,
    "/admin/question-sets/merge-questions",
    { keepId, dropIds },
    adminHeaders()
  );
}

let emailCounter = 0;

/**
 * Self-register a candidate through the party's registration link.
 * Returns the candidate object (snake_case keys) including its personal `token`.
 * Backend expects camelCase body: { name, photoUrl, bio, email, constituency }
 */
async function createCandidate(request, party, { name, email, photoUrl, bio, constituency }) {
  const { body } = await post(request, `/candidates/register/${party.registration_token}`, {
    name,
    // Email is required; make the default unique so repeated names in one
    // party aren't treated as "lost my link" re-registrations.
    email: email || `cand-${Date.now()}-${++emailCounter}@test.fi`,
    photoUrl: photoUrl || null,
    bio: bio || null,
    constituency: constituency || "Helsingin vaalipiiri",
  });
  return body;
}

/** Save answers with the candidate's own token (from createCandidate). */
async function saveAnswers(request, candidate, answers) {
  const { body } = await put(request, `/candidates/me/${candidate.token}/answers`, { answers });
  return body;
}

/**
 * Run voter match. Returns { session_id, results } (snake_case from backend).
 * Backend expects camelCase body: { answers, weights, questionSetIds }
 */
async function voterMatch(request, { answers, weights, questionSetIds }) {
  const { body } = await post(request, "/voter/match", {
    answers,
    weights: weights || {},
    questionSetIds: questionSetIds || undefined,
  });
  return body;
}

/**
 * Full setup: creates a party, submits + approves a question set,
 * registers a candidate, and saves their answers.
 * Returns { party, questionSet, candidate, questions }.
 *
 * Note: response keys are snake_case from the backend.
 */
async function fullSetup(request, opts = {}) {
  const partyName = opts.partyName || `Testipuolue ${Date.now()}`;
  const party = await createParty(request, partyName, "party@test.fi");

  const qs = await submitQuestionSet(request, {
    ngoName: opts.ngoName || "Testijärjestö",
    title: opts.title || "Testikysymykset",
    questions: opts.questions || [
      "Suomen tulee lisätä puolustusmenoja",
      "Julkista terveydenhuoltoa tulee vahvistaa",
      "Ilmastotoimia tulee kiristää",
    ],
  });
  await approveQuestionSet(request, qs.id);

  const questions = qs.questions;
  const candidateName = opts.candidateName || "Testi Ehdokas";
  const candidate = await createCandidate(request, party, {
    name: candidateName,
    email: "candidate@test.fi",
  });

  const answerValues = opts.answerValues || [4, 2, 0];
  const answerMap = {};
  questions.forEach((q, i) => {
    answerMap[q.id] = { value: answerValues[i % answerValues.length], explanation: "" };
  });
  await saveAnswers(request, candidate, answerMap);

  return { party, questionSet: qs, candidate, questions };
}

/**
 * Change a candidate's email with their own token, as the candidate page does.
 * The profile update needs every required field, so the rest is re-sent.
 */
async function updateCandidateEmail(request, candidate, email) {
  const { res, body } = await put(request, `/candidates/me/${candidate.token}`, {
    name: candidate.name,
    email,
    constituency: candidate.constituency,
    photoUrl: candidate.photo_url || null,
    bio: candidate.bio || null,
  });
  if (!res.ok()) throw new Error(`profile update failed: ${res.status()} ${JSON.stringify(body)}`);
  return body;
}

/** HTTP status of a candidate's own page: 200 while the token works, 404 after. */
async function candidateTokenStatus(request, token) {
  return (await request.get(`${API}/candidates/me/${token}`)).status();
}

/** HTTP status of a party's portal: 200 while the token works, 404 after. */
async function partyTokenStatus(request, token) {
  return (await request.get(`${API}/candidates/party/${token}`)).status();
}

// ─── Mailpit (dev SMTP capture; the CI job starts it with --profile dev) ───

const MAILPIT = "http://localhost:8025/api/v1";

/** Every email Mailpit holds for `address`, newest first: [{ subject, text }]. */
async function mailsTo(request, address) {
  const hint = "is the stack up with `docker compose --profile dev up`?";
  let res;
  try {
    res = await request.get(`${MAILPIT}/search`, { params: { query: `to:"${address}"`, limit: "50" } });
  } catch (err) {
    throw new Error(`Mailpit is not reachable at ${MAILPIT} (${hint}): ${err.message}`);
  }
  if (!res.ok()) throw new Error(`Mailpit search failed: ${res.status()} (${hint})`);
  const { messages = [] } = await res.json();
  return Promise.all(messages.map(async (m) => {
    const full = await (await request.get(`${MAILPIT}/message/${m.ID}`)).json();
    return { subject: m.Subject, text: full.Text };
  }));
}

// ─── Shared by the UI specs for parties and links ───

const { expect } = require("@playwright/test");

/** What both the admin and the party portal say when a candidate's address changed. */
const EMAIL_CHANGED_ERROR =
  "Ehdokkaan sähköpostiosoite on muuttunut. Lataa sivu uudelleen ja tarkista osoite ennen kuin vaihdat linkin.";

let uidCounter = 0;
/** A short id unique to this run, for names and addresses. */
function uid() {
  return `${Date.now().toString(36)}${(++uidCounter).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

/** The party's candidates as the admin API lists them, with tokens and email status. */
async function adminPartyCandidates(request, party) {
  const res = await request.get(`${API}/admin/parties/${party.id}/candidates`, { headers: adminHeaders() });
  return res.json();
}

/**
 * A party named `${prefix} Puolue <id>` with a candidate per name, each with
 * a unique address. Waits until every sign-up email is logged as sent, so
 * later email counts and statuses start settled.
 */
async function partyWithCandidates(request, prefix, names) {
  const id = uid();
  const party = await createParty(request, `${prefix} Puolue ${id}`, null);
  if (!party.id) throw new Error(`party creation failed: ${JSON.stringify(party)}`);
  const candidates = [];
  for (const name of names) {
    const c = await createCandidate(request, party, { name: `${name} ${id}`, email: `${prefix.toLowerCase()}-${uid()}@test.fi` });
    if (!c.token) throw new Error(`registration failed: ${JSON.stringify(c)}`);
    candidates.push(c);
  }
  for (const c of candidates) {
    await expect.poll(async () => (await adminPartyCandidates(request, party)).find((x) => x.id === c.id)?.last_email_status, {
      message: `sign-up email to ${c.email} not sent (is the stack up with \`docker compose --profile dev up\`, with Mailpit?)`,
      timeout: 15_000,
    }).toBe("sent");
  }
  return { party, candidates };
}

/**
 * Click a button that asks for confirmation, answer it, and return the
 * message. click() doesn't return while the dialog is open, so the handler
 * must answer it (#261); without a dialog the message stays undefined.
 */
async function clickThroughDialog(page, button, accept) {
  let message;
  // A cancelled action must send nothing. A regression that shows the dialog
  // but ignores its answer would still send its request, and the API checks
  // after a cancel could run before that request lands.
  const writes = [];
  const onRequest = (r) => {
    if (r.url().includes("/api/") && r.method() !== "GET") writes.push(`${r.method()} ${r.url()}`);
  };
  if (!accept) page.on("request", onRequest);
  page.once("dialog", async (d) => {
    message = d.message();
    await (accept ? d.accept() : d.dismiss());
  });
  await button.click();
  if (!accept) {
    await page.waitForTimeout(500);
    page.off("request", onRequest);
    expect(writes, "a cancelled action sent a request").toEqual([]);
  }
  return message;
}

module.exports = {
  ADMIN_SECRET,
  API,
  adminHeaders,
  post,
  get,
  patch,
  del,
  put,
  createParty,
  submitQuestionSet,
  approveQuestionSet,
  reviewQuestionSet,
  unhideQuestionSet,
  adminQuestionSets,
  createCandidate,
  saveAnswers,
  voterMatch,
  mergeQuestions,
  fullSetup,
  updateCandidateEmail,
  candidateTokenStatus,
  partyTokenStatus,
  MAILPIT,
  mailsTo,
  EMAIL_CHANGED_ERROR,
  uid,
  adminPartyCandidates,
  partyWithCandidates,
  clickThroughDialog,
};
