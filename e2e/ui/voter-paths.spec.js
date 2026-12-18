// @ts-check
// Browser tests for the voter's paths beyond the main flow (#265, part 3):
// set selection, the constituency filter, "Ohita →" and "Ohita painotus",
// the weighting step's back links, "Aloita alusta", a failed match and its
// retry, and the expanded comparison on a result card.
//
// The UI specs share one database, so the browser's set list is narrowed to
// this spec's own two sets (page.route on /api/question-sets). Matching runs
// on the real backend, and only this spec's candidates answered its
// questions, so the results hold only them.
const { test, expect } = require("@playwright/test");
const {
  API,
  adminHeaders,
  createParty,
  createCandidate,
  saveAnswers,
  submitQuestionSet,
} = require("../helpers");

let counter = 0;
function uid() {
  return `${Date.now().toString(36)}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

/**
 * Submit, approve and publish a set. Publishing emails every candidate and
 * party in the database, like approving does; no path publishes without it.
 */
async function publishedSet(request, title, statements) {
  const qs = await submitQuestionSet(request, { ngoName: `UIV-järjestö ${uid()}`, title, questions: statements });
  const headers = { ...adminHeaders(), "Content-Type": "application/json" };
  const review = await request.patch(`${API}/admin/question-sets/${qs.id}/review`,
    { data: { reviews: qs.questions.map((q) => ({ questionId: q.id, rejected: false })) }, headers });
  expect(review.ok()).toBe(true);
  expect((await request.patch(`${API}/admin/question-sets/${qs.id}/unhide`, { headers })).ok()).toBe(true);
  return qs;
}

let setA, setB, helsinki, uusimaa;
const ids = {};

test.beforeAll(async ({ request }) => {
  const id = uid();
  setA = await publishedSet(request, `UIV Sarja A ${id}`, [`UIV A1 ${id}`, `UIV A2 ${id}`]);
  setB = await publishedSet(request, `UIV Sarja B ${id}`, [`UIV B1 ${id}`]);
  [ids.a1, ids.a2] = setA.questions.map((q) => q.id);
  [ids.b1] = setB.questions.map((q) => q.id);

  const party = await createParty(request, `UIV Puolue ${id}`, null);
  helsinki = await createCandidate(request, party, {
    name: `UIV Helsinkiläinen ${id}`, constituency: "Helsingin vaalipiiri", bio: `Esittelyteksti ${id}`,
  });
  await saveAnswers(request, helsinki, {
    [ids.a1]: { value: 4, explanation: `Perustelu A1 ${id}` },
    [ids.a2]: { value: 0, explanation: "" },
    [ids.b1]: { value: 2, explanation: "" },
  });
  // Skips B1.
  uusimaa = await createCandidate(request, party, { name: `UIV Uusmaalainen ${id}`, constituency: "Uudenmaan vaalipiiri" });
  await saveAnswers(request, uusimaa, {
    [ids.a1]: { value: 3, explanation: "" },
    [ids.a2]: { value: 1, explanation: "" },
  });
});

const statement = (qs, i) => qs.questions[i].statement;

/** Open the voter view with only this spec's sets, past the consent step. */
async function openVoter(page) {
  await page.route(/\/api\/question-sets(\?|$)/, async (route) => {
    const response = await route.fetch();
    const sets = await response.json();
    await route.fulfill({ response, json: sets.filter((s) => s.id === setA.id || s.id === setB.id) });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Äänestäjä", exact: true }).click();
  await page.getByRole("button", { name: "Älä tallenna" }).click();
  await expect(page.getByRole("heading", { name: "Valitse aiheet" })).toBeVisible();
}

function setCard(page, qs) {
  return page.locator("div").filter({ has: page.getByText(qs.title, { exact: true }) })
    .filter({ hasText: "kysymystä" }).last();
}

const answerButton = (page, label) => page.getByRole("button", { name: label, exact: true });

/** The statement on screen in the answering step. */
function questionOnScreen(page, text) {
  return page.getByText(`"${text}"`, { exact: true });
}

/** Answer the questions in order, checking each one is the expected one. */
async function answerAll(page, pairs) {
  for (const [text, label] of pairs) {
    await expect(questionOnScreen(page, text)).toBeVisible();
    await answerButton(page, label).click();
  }
  await expect(page.getByRole("heading", { name: "Kuinka tärkeä kukin aihe on sinulle?" })).toBeVisible();
}

/** Click a button that sends the match, and return the request's body. */
async function submitMatch(page, buttonName) {
  const request = page.waitForRequest((r) => r.url().endsWith("/api/voter/match") && r.method() === "POST");
  await page.getByRole("button", { name: buttonName, exact: true }).click();
  return (await request).postDataJSON();
}

/** A result's Card (the nearest ancestor with the Card's rounding), header and comparison. */
function resultCard(page, candidate) {
  return page.getByText(candidate.name, { exact: true })
    .locator("xpath=ancestor::div[contains(@style, 'border-radius: 10px')][1]");
}

const ALL_THREE = () => [[statement(setA, 0), "Samaa mieltä"], [statement(setA, 1), "Eri mieltä"], [statement(setB, 0), "Neutraali"]];

test.describe("Voter paths", () => {
  test("a deselected set's questions are left out of the quiz and the results", async ({ page }) => {
    await openVoter(page);
    await setCard(page, setB).click();
    await page.getByRole("button", { name: "Aloita (2 kysymystä)" }).click();
    await answerAll(page, [[statement(setA, 0), "Samaa mieltä"], [statement(setA, 1), "Eri mieltä"]]);
    await expect(page.getByText(statement(setB, 0))).toHaveCount(0);

    const body = await submitMatch(page, "Näytä tulokset");
    expect(body.questionSetIds).toEqual([setA.id]);
    expect(Object.keys(body.answers).sort()).toEqual([ids.a1, ids.a2].sort());
    await expect(page.getByRole("heading", { name: "Tuloksesi" })).toBeVisible();
    await expect(resultCard(page, helsinki).getByText("vastannut 2/2")).toBeVisible();

    await resultCard(page, helsinki).getByText(helsinki.name, { exact: true }).click();
    await expect(resultCard(page, helsinki).getByText(statement(setA, 0), { exact: true })).toBeVisible();
    await expect(page.getByText(statement(setB, 0))).toHaveCount(0);
  });

  test("the constituency filter shows only that constituency's candidates", async ({ page }) => {
    await openVoter(page);
    await page.getByLabel("Vaalipiiri", { exact: true }).selectOption("Uudenmaan vaalipiiri");
    await page.getByRole("button", { name: "Aloita (3 kysymystä)" }).click();
    await answerAll(page, ALL_THREE());

    const body = await submitMatch(page, "Näytä tulokset");
    expect(body.constituency).toBe("Uudenmaan vaalipiiri");
    await expect(page.getByRole("heading", { name: "Tuloksesi" })).toBeVisible();
    await expect(page.getByText(uusimaa.name, { exact: true })).toBeVisible();
    await expect(page.getByText(helsinki.name, { exact: true })).toHaveCount(0);
  });

  // "Ohita painotus" is checked only to reach the results with no weight set:
  // the voter guide says it makes every question count equally, but it sends
  // whatever weights were chosen (both buttons call finishWeighting).
  test("\"Ohita →\" moves on without changing an answer; \"Ohita painotus\" shows the results", async ({ page }) => {
    await openVoter(page);
    await page.getByRole("button", { name: "Aloita (3 kysymystä)" }).click();

    // "Ohita →" appears only on a question already answered.
    await expect(questionOnScreen(page, statement(setA, 0))).toBeVisible();
    await expect(page.getByRole("button", { name: "Ohita →" })).toHaveCount(0);
    await answerButton(page, "Samaa mieltä").click();
    await page.getByRole("button", { name: "← Edellinen" }).click();
    await page.getByRole("button", { name: "Ohita →" }).click();
    await expect(questionOnScreen(page, statement(setA, 1))).toBeVisible();
    await page.getByRole("button", { name: "← Edellinen" }).click();
    await expect(answerButton(page, "Samaa mieltä")).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Ohita →" }).click();

    await answerAll(page, ALL_THREE().slice(1));
    const body = await submitMatch(page, "Ohita painotus");
    expect(body.answers).toEqual({ [ids.a1]: 3, [ids.a2]: 1, [ids.b1]: 2 });
    expect(body.weights).toEqual({});
    await expect(page.getByRole("heading", { name: "Tuloksesi" })).toBeVisible();
  });

  test("the weighting step's back links keep answers and weights", async ({ page }) => {
    await openVoter(page);
    await page.getByRole("button", { name: "Aloita (3 kysymystä)" }).click();
    await answerAll(page, ALL_THREE());
    // The weighting step numbers its statements ("1. …"), so not exact.
    const weightCard = page.locator("div").filter({ has: page.getByText(statement(setA, 0)) })
      .filter({ has: page.getByRole("button", { name: "Erittäin tärkeä" }) }).last();
    await weightCard.getByRole("button", { name: "Erittäin tärkeä" }).click();

    // Back to the questions: the last one, still answered.
    await page.getByRole("button", { name: "← Takaisin kysymyksiin" }).click();
    await expect(questionOnScreen(page, statement(setB, 0))).toBeVisible();
    await expect(answerButton(page, "Neutraali")).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Ohita →" }).click();

    // Back to the sets: everything answered, so it offers the results.
    await page.getByRole("button", { name: "Vaihda kysymyssarjoja tai vaalipiiriä" }).click();
    await expect(page.getByRole("heading", { name: "Valitse aiheet" })).toBeVisible();
    await page.getByRole("button", { name: "Jatka tuloksiin →" }).click();

    const body = await submitMatch(page, "Näytä tulokset");
    expect(body.answers).toEqual({ [ids.a1]: 3, [ids.a2]: 1, [ids.b1]: 2 });
    expect(body.weights).toEqual({ [ids.a1]: 3 });
  });

  test("\"Aloita alusta\" resets answers, weights, sets, constituency and the research opt-out", async ({ page }) => {
    await openVoter(page);
    await setCard(page, setB).click();
    await page.getByLabel("Vaalipiiri", { exact: true }).selectOption("Helsingin vaalipiiri");
    await page.getByRole("button", { name: "Aloita (2 kysymystä)" }).click();
    await answerAll(page, ALL_THREE().slice(0, 2));
    await page.getByRole("button", { name: "Erittäin tärkeä" }).first().click();
    await page.getByRole("checkbox", { name: /Älä sisällytä nimetöntä vastaussarjaani/ }).check();
    const first = await submitMatch(page, "Näytä tulokset");
    // The choices really took effect, so the reset checks below mean something.
    expect(first.weights).toEqual({ [ids.a1]: 3 });
    expect(first.constituency).toBe("Helsingin vaalipiiri");
    expect(first.questionSetIds).toEqual([setA.id]);
    expect(first.includeInResearch).toBe(false);

    await page.getByRole("button", { name: "Aloita alusta" }).click();
    await expect(page.getByRole("heading", { name: "Valitse aiheet" })).toBeVisible();
    await expect(page.getByLabel("Vaalipiiri", { exact: true })).toHaveValue("");
    // Both sets selected again, and nothing answered.
    await page.getByRole("button", { name: "Aloita (3 kysymystä)" }).click();
    await expect(questionOnScreen(page, statement(setA, 0))).toBeVisible();
    await expect(page.locator('button[aria-pressed="true"]')).toHaveCount(0);
    await answerAll(page, ALL_THREE());
    await expect(page.getByRole("checkbox", { name: /Älä sisällytä nimetöntä vastaussarjaani/ })).not.toBeChecked();

    const second = await submitMatch(page, "Näytä tulokset");
    // toEqual, not toMatchObject: a subset match would accept any weights.
    expect(second.weights).toEqual({});
    expect(second).toMatchObject({ constituency: null, includeInResearch: true });
    expect(second.questionSetIds.sort()).toEqual([setA.id, setB.id].sort());
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  test("a failed match gets its own step; the retry resends the same submission", async ({ page }) => {
    await openVoter(page);
    await page.getByRole("button", { name: "Aloita (3 kysymystä)" }).click();
    await answerAll(page, ALL_THREE());

    let failing = true;
    const bodies = [];
    await page.route("**/api/voter/match", async (route) => {
      bodies.push(route.request().postDataJSON());
      if (failing) await route.fulfill({ status: 503, contentType: "text/html", body: "<h1>503</h1>" });
      else await route.continue();
    });

    await page.getByRole("button", { name: "Näytä tulokset", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Tulosten laskeminen epäonnistui" })).toBeVisible();

    // Back to weighting keeps everything.
    await page.getByRole("button", { name: "Takaisin painotukseen" }).click();
    await expect(page.getByRole("heading", { name: "Kuinka tärkeä kukin aihe on sinulle?" })).toBeVisible();
    await page.getByRole("button", { name: "Näytä tulokset", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Tulosten laskeminen epäonnistui" })).toBeVisible();

    failing = false;
    const before = bodies.length;
    await page.getByRole("button", { name: "Yritä uudelleen" }).click();
    await expect(page.getByRole("heading", { name: "Tuloksesi" })).toBeVisible();
    await expect(page.getByText(helsinki.name, { exact: true })).toBeVisible();

    // Every attempt, including the API client's own retries, sent the same
    // submission with the same sessionId.
    expect(bodies.length).toBeGreaterThan(before);
    expect(bodies[0].sessionId).toEqual(expect.any(String));
    for (const b of bodies) expect(b).toEqual(bodies[0]);
    expect(bodies[0].answers).toEqual({ [ids.a1]: 3, [ids.a2]: 1, [ids.b1]: 2 });
  });

  test("the expanded comparison shows both answers, a skipped one and an explanation", async ({ page }) => {
    await openVoter(page);
    await page.getByRole("button", { name: "Aloita (3 kysymystä)" }).click();
    await answerAll(page, ALL_THREE());
    await submitMatch(page, "Näytä tulokset");

    const card = resultCard(page, uusimaa);
    await card.getByText(uusimaa.name, { exact: true }).click();
    const row = (text) => card.locator("div").filter({ has: page.getByText(text, { exact: true }) })
      .filter({ hasText: "Sinä:" }).last();
    await expect(row(statement(setA, 0))).toContainText("Sinä: Samaa mieltä");
    await expect(row(statement(setA, 0))).toContainText("Ehdokas: Samaa mieltä ✓");
    await expect(row(statement(setA, 1))).toContainText("Ehdokas: Eri mieltä ✓");
    await expect(row(statement(setB, 0))).toContainText("Sinä: Neutraali");
    // #260 shows this in grey; check the colour too once it is merged.
    await expect(row(statement(setB, 0))).toContainText("Ehdokas: ei vastannut");

    // The other candidate's explanation is fetched on expanding.
    const other = resultCard(page, helsinki);
    await other.getByText(helsinki.name, { exact: true }).click();
    await expect(other.getByText(/Perustelu A1/)).toBeVisible();
    await expect(other.locator("div").filter({ has: page.getByText(statement(setA, 0), { exact: true }) })
      .filter({ hasText: "Sinä:" }).last()).toContainText("Ehdokas: Täysin samaa mieltä");
  });
});
