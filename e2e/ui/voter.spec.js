// @ts-check
const { test, expect } = require("@playwright/test");
const { fullSetup, createCandidate, saveAnswers } = require("../helpers");

test.describe("Voter quiz UI", () => {
  let setup;

  // Increase timeout — many questions from previous test runs may exist
  test.setTimeout(120_000);

  let ts;
  test.beforeAll(async ({ request }) => {
    ts = Date.now();
    setup = await fullSetup(request, {
      partyName: `UIVoter ${ts}`,
      title: `UI Kysymykset ${ts}`,
      candidateName: "UI Match Candidate",
      answerValues: [4, 2, 0],
    });
  });

  /** Answer all visible questions by clicking "Neutraali" until weighting step */
  async function answerAllQuestions(page) {
    while (await page.getByRole("button", { name: "Neutraali" }).isVisible().catch(() => false)) {
      await page.getByRole("button", { name: "Neutraali" }).click();
      await page.waitForTimeout(50);
    }
  }

  test("voter flow: consent -> select -> answer -> weight -> results", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Äänestäjä" }).click();

    // Step 1: GDPR consent
    await expect(page.getByText("Tallennetaanko vastauksesi?")).toBeVisible();
    await page.getByRole("button", { name: "Älä tallenna" }).click();

    // Step 2: Select question sets
    await expect(page.getByText("Valitse aiheet")).toBeVisible();

    // Start answering (all sets are pre-selected)
    await page.getByRole("button", { name: /Aloita/ }).click();

    await expect(page.locator('button[aria-pressed="false"]')).toHaveCount(5);
    await page.getByRole("button", { name: "Neutraali", exact: true }).click();
    await page.getByRole("button", { name: "← Edellinen", exact: true }).click();
    await expect(page.getByRole("button", { name: "Neutraali", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('button[aria-pressed="false"]')).toHaveCount(4);

    // Step 3: Answer all questions
    await answerAllQuestions(page);

    // Step 4: Weighting
    await expect(page.getByText("Kuinka tärkeä kukin aihe on sinulle?")).toBeVisible();
    await page.getByRole("button", { name: "Näytä tulokset" }).click();

    // Step 5: Results
    await expect(page.getByText("Tuloksesi")).toBeVisible();
    // Our candidate should appear
    await expect(page.getByText("UI Match Candidate").first()).toBeVisible();
    // Its match score (−100…+100, e.g. "+60", "−40" or "0") should be on its
    // card: name → name row → details column → card row, which holds the badge
    const cardRow = page.getByText("UI Match Candidate", { exact: true }).first().locator("xpath=../../..");
    await expect(cardRow.getByText(/^(?:[+\u2212]\d{1,3}|0)$/)).toBeVisible();
  });

  test("consent: allow storage saves to localStorage", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Äänestäjä" }).click();

    await expect(page.getByText("Tallennetaanko vastauksesi?")).toBeVisible();
    await page.getByRole("button", { name: "Salli tallennus" }).click();

    // Consent should be in localStorage
    const consent = await page.evaluate(() => localStorage.getItem("vaalikone_consent"));
    expect(consent).toBe("true");
  });

  // Clicks "Profiili" and checks the dialog's own content; the old version
  // clicked only if the card was already visible and then matched the party
  // name on the card itself, so it asserted nothing (#265).
  test("voter can view candidate profile from results", async ({ page, request }) => {
    const name = `UI Profiili ${ts}`;
    const bio = `Profiilin esittely ${ts}`;
    const candidate = await createCandidate(request, setup.party, { name, bio });
    const [q1, q2, q3] = setup.questions;
    await saveAnswers(request, candidate, {
      // No explanation: the dialog opened from the results never shows one (the
      // match response carries only values), so it couldn't be checked here.
      [q1.id]: { value: 4, explanation: "" },
      [q2.id]: { value: 0, explanation: "" },
    });

    // Only this describe's set, so the quiz is its three questions.
    await page.route(/\/api\/question-sets(\?|$)/, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: (await response.json()).filter((s) => s.id === setup.questionSet.id) });
    });
    await page.goto("/");
    await page.getByRole("button", { name: "Äänestäjä" }).click();
    await page.getByRole("button", { name: "Älä tallenna" }).click();
    await page.getByRole("button", { name: "Aloita (3 kysymystä)" }).click();
    for (const label of ["Samaa mieltä", "Neutraali", "Eri mieltä"]) {
      await page.getByRole("button", { name: label, exact: true }).click();
    }
    await page.getByRole("button", { name: "Näytä tulokset" }).click();
    await expect(page.getByText("Tuloksesi")).toBeVisible();

    const card = page.getByText(name, { exact: true }).locator("xpath=ancestor::div[contains(@style, 'border-radius: 10px')][1]");
    await card.getByRole("button", { name: "Profiili" }).click();

    const dialog = page.locator('div[style*="position: fixed"]');
    await expect(dialog.getByText(name, { exact: true })).toBeVisible();
    await expect(dialog.getByText(setup.party.name, { exact: true })).toBeVisible();
    await expect(dialog.getByText("Esittely", { exact: true })).toBeVisible();
    await expect(dialog.getByText(bio, { exact: true })).toBeVisible();
    await expect(dialog.getByText("Vastaukset", { exact: true })).toBeVisible();
    const answer = (statement) => dialog.locator("div").filter({ has: page.getByText(statement, { exact: true }) })
      .filter({ hasText: "Sinä:" }).last();
    await expect(answer(q1.statement)).toContainText("Täysin samaa mieltä");
    await expect(answer(q1.statement)).toContainText("Sinä: Samaa mieltä");
    await expect(answer(q2.statement)).toContainText("Täysin eri mieltä");
    await expect(answer(q2.statement)).toContainText("Sinä: Neutraali");
    // Only questions the candidate answered are listed.
    await expect(dialog.getByText(q3.statement, { exact: true })).toHaveCount(0);

    await dialog.getByRole("button", { name: "Sulje" }).click();
    await expect(dialog).toHaveCount(0);
  });
});
