// @ts-check
// Browser tests for the party portal's actions (#265, part 2): a new
// registration link, sending a candidate their link, changing it, and
// removing a candidate. The portal never sees candidates' tokens, so the
// outcomes are checked through the admin API, the candidates' own links,
// voter matching and Mailpit. The stack needs Mailpit (--profile dev).
const { test, expect } = require("@playwright/test");
const {
  API,
  adminHeaders,
  createParty,
  createCandidate,
  saveAnswers,
  submitQuestionSet,
  voterMatch,
  updateCandidateEmail,
  candidateTokenStatus,
  mailsTo,
} = require("../helpers");

const EMAIL_CHANGED =
  "Ehdokkaan sähköpostiosoite on muuttunut. Lataa sivu uudelleen ja tarkista osoite ennen kuin vaihdat linkin.";
const MAIL_SETTLE_MS = 2_000;

let counter = 0;
function uid() {
  return `${Date.now().toString(36)}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

async function partyWithCandidates(request, names) {
  const id = uid();
  const party = await createParty(request, `UIP Puolue ${id}`, null);
  if (!party.id) throw new Error(`party creation failed: ${JSON.stringify(party)}`);
  const candidates = [];
  for (const name of names) {
    const c = await createCandidate(request, party, { name: `${name} ${id}`, email: `uip-${uid()}@test.fi` });
    if (!c.token) throw new Error(`registration failed: ${JSON.stringify(c)}`);
    candidates.push(c);
  }
  // Wait for the sign-up emails, so later counts start settled.
  for (const c of candidates) {
    await expect.poll(async () => (await mailsTo(request, c.email)).length,
      { message: `sign-up email to ${c.email}`, timeout: 15_000 }).toBe(1);
  }
  return { party, candidates };
}

async function currentToken(request, party, candidate) {
  const res = await request.get(`${API}/admin/parties/${party.id}/candidates`, { headers: adminHeaders() });
  return (await res.json()).find((c) => c.id === candidate.id)?.token;
}

async function openPortal(page, party) {
  await page.goto(`/?partyToken=${party.token}`);
  await expect(page.getByRole("heading", { name: "Puolueportaali" })).toBeVisible();
}

/** A candidate's row in the portal: the innermost element with their name and buttons. */
function candidateRow(page, candidate) {
  return page.locator("div")
    .filter({ has: page.getByText(candidate.name, { exact: true }) })
    .filter({ has: page.getByRole("button", { name: "Poista" }) })
    .last();
}

/** See admin-parties.spec.js: answer the dialog in a handler set up before the click. */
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

/**
 * Submit, approve and publish a one-question set. Publishing emails every
 * candidate and party in the database, like approving does: keep it after
 * the email counts in this file, or create the candidates who are counted
 * after it.
 */
async function publishedQuestion(request) {
  const id = uid();
  const qs = await submitQuestionSet(request, { ngoName: `UIP-järjestö ${id}`, title: `UIP ${id}`, questions: [`UIP väittämä ${id}`] });
  const [q] = qs.questions;
  const headers = { ...adminHeaders(), "Content-Type": "application/json" };
  const review = await request.patch(`${API}/admin/question-sets/${qs.id}/review`,
    { data: { reviews: [{ questionId: q.id, rejected: false }] }, headers });
  expect(review.ok()).toBe(true);
  expect((await request.patch(`${API}/admin/question-sets/${qs.id}/unhide`, { headers })).ok()).toBe(true);
  return { setId: qs.id, questionId: q.id };
}

test.describe("Party portal actions", () => {
  test("a new registration link retires the old one; registered candidates keep theirs", async ({ page, request }) => {
    const { party, candidates: [candidate] } = await partyWithCandidates(request, ["UIP Rekisteröitynyt"]);
    const linkField = page.getByRole("textbox", { name: "Rekisteröitymislinkki" });

    await openPortal(page, party);
    await expect(linkField).toHaveValue(`http://localhost/?register=${party.registration_token}`);

    const rotate = page.getByRole("button", { name: "Luo uusi linkki" });
    expect(await clickThroughDialog(page, rotate, false)).toContain("Vanha linkki lakkaa toimimasta");
    await expect(linkField).toHaveValue(`http://localhost/?register=${party.registration_token}`);

    await clickThroughDialog(page, rotate, true);
    await expect(linkField).not.toHaveValue(`http://localhost/?register=${party.registration_token}`);
    const newToken = new URL(await linkField.inputValue()).searchParams.get("register");

    expect((await request.get(`${API}/candidates/register/${party.registration_token}`)).status()).toBe(404);
    expect((await request.get(`${API}/candidates/register/${newToken}`)).status()).toBe(200);
    expect(await candidateTokenStatus(request, candidate.token)).toBe(200);

    // The new link opens the sign-up form.
    const signUp = await page.context().newPage();
    await signUp.goto(`/?register=${newToken}`);
    await expect(signUp.getByRole("heading", { name: "Rekisteröidy ehdokkaaksi" })).toBeVisible();
  });

  test("sending a candidate their link emails it", async ({ page, request }) => {
    const { party, candidates: [candidate, other] } = await partyWithCandidates(request, ["UIP Lähetettävä", "UIP Toinen"]);

    await openPortal(page, party);
    const row = candidateRow(page, candidate);
    await row.getByRole("button", { name: "Lähetä linkki" }).click();
    await expect(row.getByRole("button", { name: "Linkki lähetetty" })).toBeDisabled();
    await expect(candidateRow(page, other).getByRole("button", { name: "Lähetä linkki" })).toBeEnabled();

    await expect.poll(async () => (await mailsTo(request, candidate.email)).length, { timeout: 15_000 }).toBe(2);
    const [newest] = await mailsTo(request, candidate.email);
    expect(newest.text).toContain(`candidateToken=${candidate.token}`);
    await page.waitForTimeout(MAIL_SETTLE_MS);
    expect(await mailsTo(request, other.email)).toHaveLength(1);
  });

  test("changing a candidate's link sends the new one only to their address", async ({ page, request }) => {
    const { party, candidates: [candidate, other] } = await partyWithCandidates(request, ["UIP Vaihtuva", "UIP Pysyvä"]);

    await openPortal(page, party);
    const row = candidateRow(page, candidate);
    const message = await clickThroughDialog(page, row.getByRole("button", { name: "Vaihda linkki" }), true);
    expect(message).toContain(`uusi lähetetään osoitteeseen ${candidate.email}`);
    await expect(row.getByRole("button", { name: "Linkki lähetetty" })).toBeVisible();

    const newToken = await currentToken(request, party, candidate);
    expect(newToken).not.toBe(candidate.token);
    expect(await candidateTokenStatus(request, candidate.token)).toBe(404);
    expect(await candidateTokenStatus(request, other.token)).toBe(200);
    await expect.poll(async () => (await mailsTo(request, candidate.email))
      .filter((m) => m.text?.includes(`candidateToken=${newToken}`)).length, { timeout: 15_000 }).toBe(1);
    // The party never gets to see it.
    expect(await page.content()).not.toContain(newToken);
  });

  test("changing a link is refused when the address changed after the portal loaded", async ({ page, request }) => {
    const { party, candidates: [candidate] } = await partyWithCandidates(request, ["UIP Muuttunut"]);

    await openPortal(page, party);
    const row = candidateRow(page, candidate);
    await expect(row.getByText(candidate.email, { exact: false })).toBeVisible();

    const changed = `uip-uusi-${uid()}@test.fi`;
    await updateCandidateEmail(request, candidate, changed);

    const message = await clickThroughDialog(page, row.getByRole("button", { name: "Vaihda linkki" }), true);
    expect(message).toContain(candidate.email);
    await expect(page.getByText(EMAIL_CHANGED)).toBeVisible();
    expect(await candidateTokenStatus(request, candidate.token)).toBe(200);
    await page.waitForTimeout(MAIL_SETTLE_MS);
    expect(await mailsTo(request, changed)).toEqual([]);
  });

  test("a candidate without an address can't be sent or given a new link", async ({ page, request }) => {
    const { party, candidates: [candidate] } = await partyWithCandidates(request, ["UIP Osoitteeton"]);
    // Sign-up requires an address now, so only candidates from before that
    // have none: present this one to the portal without it.
    await page.route(`**/api/candidates/party/${party.token}`, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.candidates = body.candidates.map((c) => (c.id === candidate.id ? { ...c, email: null } : c));
      await route.fulfill({ response, json: body });
    });

    await openPortal(page, party);
    const row = candidateRow(page, candidate);
    await expect(row.getByText("ei sähköpostia", { exact: false })).toBeVisible();
    await expect(row.getByRole("button", { name: "Lähetä linkki" })).toBeDisabled();
    await expect(row.getByRole("button", { name: "Vaihda linkki" })).toBeDisabled();
  });

  test("removing a candidate asks first, then drops them from the portal and voter results", async ({ page, request }) => {
    const { party, candidates: [candidate] } = await partyWithCandidates(request, ["UIP Poistettava"]);
    const { setId, questionId } = await publishedQuestion(request);
    await saveAnswers(request, candidate, { [questionId]: { value: 3, explanation: "" } });
    const matchIds = async () =>
      (await voterMatch(request, { answers: { [questionId]: 3 }, questionSetIds: [setId] })).results.map((r) => r.id);
    expect(await matchIds()).toContain(candidate.id);

    await openPortal(page, party);
    const row = candidateRow(page, candidate);
    const remove = row.getByRole("button", { name: "Poista" });
    expect(await clickThroughDialog(page, remove, false)).toContain(`Poistetaanko ehdokas ${candidate.name}?`);
    await expect(row).toBeVisible();
    expect(await candidateTokenStatus(request, candidate.token)).toBe(200);

    await clickThroughDialog(page, remove, true);
    await expect(page.getByText(candidate.name, { exact: true })).toHaveCount(0);
    expect(await candidateTokenStatus(request, candidate.token)).toBe(404);
    expect((await request.get(`${API}/candidates/${candidate.id}`)).status()).toBe(404);
    expect(await matchIds()).not.toContain(candidate.id);
  });
});
