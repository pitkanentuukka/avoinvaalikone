// @ts-check
// Browser tests for the English UI, the About page and the in-app guides
// (#265, part 4).
const { test, expect } = require("@playwright/test");
const {
  ADMIN_SECRET,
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

test.describe("English UI", () => {
  let qs, candidate;

  test.beforeAll(async ({ request }) => {
    const id = uid();
    qs = await submitQuestionSet(request, { ngoName: `UIE NGO ${id}`, title: `UIE Set ${id}`, questions: [`UIE statement ${id}`] });
    // Publishing emails every candidate and party in the database, like
    // approving does; no path publishes without it.
    const headers = { ...adminHeaders(), "Content-Type": "application/json" };
    expect((await request.patch(`${API}/admin/question-sets/${qs.id}/review`,
      { data: { reviews: [{ questionId: qs.questions[0].id, rejected: false }] }, headers })).ok()).toBe(true);
    expect((await request.patch(`${API}/admin/question-sets/${qs.id}/unhide`, { headers })).ok()).toBe(true);
    const party = await createParty(request, `UIE Party ${id}`, null);
    candidate = await createCandidate(request, party, { name: `UIE Candidate ${id}` });
    await saveAnswers(request, candidate, { [qs.questions[0].id]: { value: 3, explanation: "" } });
  });

  test("switching to English translates the header, the home page and the voter flow", async ({ page }) => {
    // Only this spec's set, so the quiz is one question long.
    await page.route(/\/api\/question-sets(\?|$)/, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: (await response.json()).filter((s) => s.id === qs.id) });
    });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Löydä ehdokkaasi" })).toBeVisible();
    await page.getByRole("combobox", { name: "Kieli / Language" }).selectOption("en");

    for (const name of ["Home", "Voter", "NGO", "Admin", "About"]) {
      await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
    }
    await expect(page.getByRole("heading", { name: "Find your candidate" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Etusivu", exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "Voter", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Save your answers?" })).toBeVisible();
    await page.getByRole("button", { name: "Don't save" }).click();
    await expect(page.getByRole("heading", { name: "Select topics" })).toBeVisible();
    await expect(page.getByLabel("Constituency", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Start (1 questions)" }).click();

    for (const label of ["Strongly disagree", "Disagree", "Neutral", "Agree", "Strongly agree"]) {
      await expect(page.getByRole("button", { name: label, exact: true })).toBeVisible();
    }
    await page.getByRole("button", { name: "Agree", exact: true }).click();
    await expect(page.getByRole("heading", { name: "How important is each topic to you?" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Very important" })).toBeVisible();
    await page.getByRole("button", { name: "Show results" }).click();

    await expect(page.getByRole("heading", { name: "Your results" })).toBeVisible();
    await expect(page.getByText(candidate.name, { exact: true })).toBeVisible();
    const card = page.getByText(candidate.name, { exact: true })
      .locator("xpath=ancestor::div[contains(@style, 'border-radius: 10px')][1]");
    await expect(card.getByText("answered 1/1")).toBeVisible();
    await expect(page.getByRole("button", { name: "Start over" })).toBeVisible();
  });
});

test.describe("About page and guides", () => {
  test("\"Tietoa\" opens the About page", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Tietoa", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Tietoa Vaalikoneesta" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Mikä on Vaalikone?" })).toBeVisible();
  });

  /** Open a guide by its label, check its own heading renders, then close it. */
  async function checkGuide(page, label, heading) {
    const toggle = page.getByRole("button", { name: `? ${label}` });
    await expect(page.getByRole("heading", { name: heading })).toHaveCount(0);
    await toggle.click();
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
    await page.getByRole("button", { name: "? Piilota ohje" }).click();
    await expect(page.getByRole("heading", { name: heading })).toHaveCount(0);
    await expect(toggle).toBeVisible();
  }

  test("the voter's guide", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Äänestäjä", exact: true }).click();
    await page.getByRole("button", { name: "Älä tallenna" }).click();
    await checkGuide(page, "Ohje vaalikoneen käyttöön", "Ohje äänestäjälle — näin käytät vaalikonetta");
  });

  test("the organisation's guide", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Järjestö", exact: true }).click();
    await checkGuide(page, "Ohje kysymysten lähettämiseen", "Ohje järjestölle — näin lähetät kysymyksiä vaalikoneeseemme");
  });

  test("the candidate's guide", async ({ page, request }) => {
    const party = await createParty(request, `UIE Ohjepuolue ${uid()}`, null);
    await page.goto(`/?register=${party.registration_token}`);
    await expect(page.getByRole("heading", { name: "Rekisteröidy ehdokkaaksi" })).toBeVisible();
    await checkGuide(page, "Ohje vastaamiseen", "Ohje ehdokkaalle — näin vastaat vaalikoneessa");
  });

  test("the moderator's guide", async ({ page }) => {
    // The admin panel renders every set and party in the database, which on a
    // long-lived local database takes most of the default 30 s.
    test.slow();
    await page.goto("/");
    await page.getByRole("button", { name: "Ylläpito", exact: true }).click();
    await page.getByPlaceholder("Ylläpidon salasana").fill(ADMIN_SECRET);
    await page.getByRole("button", { name: "Kirjaudu" }).click();
    await checkGuide(page, "Ohje kysymysten käsittelyyn", "Ohje järjestöjen kysymysten käsittelyyn");
  });
});
