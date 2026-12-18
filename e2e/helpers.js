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
};
