// @ts-check
const { test, expect } = require("@playwright/test");
const { submitQuestionSet, ADMIN_SECRET, get, adminHeaders } = require("../helpers");

test.describe("Admin UI", () => {
  test("login with wrong password shows error", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Ylläpito" }).click();

    await page.getByPlaceholder("Ylläpidon salasana").fill("wrong-password");
    await page.getByRole("button", { name: "Kirjaudu" }).click();

    await expect(page.getByText("Virheellinen ylläpitotunniste")).toBeVisible();
  });

  test("login with correct password shows admin panel", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Ylläpito" }).click();

    await page.getByPlaceholder("Ylläpidon salasana").fill(ADMIN_SECRET);
    await page.getByRole("button", { name: "Kirjaudu" }).click();

    await expect(page.getByText("Ylläpidon hallintapaneeli")).toBeVisible();
    await expect(page.getByText("Puolueet ja tunnisteet")).toBeVisible();
  });

  test("create a party from admin panel", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Ylläpito" }).click();
    await page.getByPlaceholder("Ylläpidon salasana").fill(ADMIN_SECRET);
    await page.getByRole("button", { name: "Kirjaudu" }).click();

    await expect(page.getByText("Ylläpidon hallintapaneeli")).toBeVisible();

    const partyName = `UI Puolue ${Date.now()}`;
    await page.getByPlaceholder("Puolueen nimi").fill(partyName);
    await page.getByPlaceholder("Sihteerin sähköposti").fill("test@ui.fi");
    await page.getByRole("button", { name: "Lisää", exact: true }).click();

    // Party should appear in the list
    await expect(page.getByText(partyName)).toBeVisible();
  });

  test("approve a pending question set from admin panel", async ({ page, request }) => {
    // Create a pending question set via API
    const ts = Date.now();
    const qs = await submitQuestionSet(request, {
      ngoName: "UI Admin NGO",
      title: `UI Pending ${ts}`,
      questions: ["UI Väittämä 1"],
    });

    await page.goto("/");
    await page.getByRole("button", { name: "Ylläpito" }).click();
    await page.getByPlaceholder("Ylläpidon salasana").fill(ADMIN_SECRET);
    await page.getByRole("button", { name: "Kirjaudu" }).click();

    await expect(page.getByText("Ylläpidon hallintapaneeli")).toBeVisible();

    // Find the pending set and approve it — scroll to it first
    const titleEl = page.getByText(`UI Pending ${ts}`);
    await titleEl.scrollIntoViewIfNeeded();
    await expect(titleEl).toBeVisible();

    // Every question starts accepted, so finishing the review approves the
    // whole set. Approved sets wait for publishing, hidden from voters.
    const pendingCard = page.locator("section")
      .filter({ has: page.getByRole("heading", { name: "Odottaa hyväksyntää" }) })
      .locator(":scope > div")
      .filter({ hasText: `UI Pending ${ts}` });
    await pendingCard.getByRole("button", { name: "Päätä arvostelu" }).click();

    const stagedCard = page.locator("section")
      .filter({ has: page.getByRole("heading", { name: "Odottaa julkaisua" }) })
      .locator(":scope > div")
      .filter({ hasText: `UI Pending ${ts}` });
    await expect(stagedCard).toBeVisible();
    await expect(pendingCard).toHaveCount(0);
    const { body: sets } = await get(request, "/admin/question-sets", adminHeaders());
    expect(sets.find((s) => s.id === qs.id)).toMatchObject({ status: "approved", hidden: true });
  });
});
