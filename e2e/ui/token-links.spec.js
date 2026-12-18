// @ts-check
// Browser tests for magic-link handling (#264): the token is scrubbed from
// the address bar, kept in the tab's sessionStorage, and reopened only on a
// reload. Every other way of arriving forgets it, so the next person on a
// shared computer can't land in someone else's portal. The decision logic is
// unit-tested in tests/unit/tokenLinks.test.js; these tests cover the wiring
// in App.jsx and what only a real browser has (Navigation Timing,
// history.replaceState, per-tab sessionStorage).
const { test, expect } = require("@playwright/test");
const { createParty } = require("../helpers");

const STORAGE_KEY = "vaalikone_link";
// A page of another origin to leave the site for: a history entry of its own.
const ELSEWHERE = "data:text/html,<p>muualla</p>";

let counter = 0;
function uid() {
  return `${Date.now().toString(36)}${(++counter).toString(36)}`;
}

async function newParty(request) {
  const party = await createParty(request, `Linkkipuolue ${uid()}`, null);
  if (!party.token) throw new Error(`party creation failed: ${JSON.stringify(party)}`);
  return party;
}

/** The link the tab remembers for a reload, or null. */
function storedLink(page) {
  return page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? "null"), STORAGE_KEY);
}

async function expectHome(page) {
  await expect(page.getByPlaceholder("Linkki tai tunniste")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Puolueportaali" })).toHaveCount(0);
}

/**
 * The page was loaded by Back or Forward, not restored from the back/forward
 * cache: Playwright launches Chromium with --disable-back-forward-cache. If
 * that changes, this check fails rather than the test passing vacuously.
 * A page restored from
 * that cache would be shown as it was, which is beyond this protection by
 * design (see CLAUDE.md, Frontend).
 */
async function expectBackForwardLoad(page) {
  const loadType = await page.evaluate(() => performance.getEntriesByType("navigation")[0]?.type);
  expect(loadType).toBe("back_forward");
}

/** Open a party's portal by its link and check the token left the URL. */
async function openPortal(page, party) {
  await page.goto(`/?partyToken=${party.token}`);
  await expect(page.getByRole("heading", { name: "Puolueportaali" })).toBeVisible();
  await expect(page.getByText(party.name, { exact: true })).toBeVisible();
  await expect(page).not.toHaveURL(/partyToken|\?/);
  expect(await storedLink(page)).toEqual({ view: "party", token: party.token });
}

test.describe("Magic links: scrubbing, reload-only reopening, forgetting", () => {
  test("a party link reopens on reload only", async ({ page, request }) => {
    const party = await newParty(request);
    await openPortal(page, party);

    await page.reload();
    await expect(page.getByRole("heading", { name: "Puolueportaali" })).toBeVisible();
    await expect(page.getByText(party.name, { exact: true })).toBeVisible();

    // A fresh visit in the same tab forgets it, and so does the reload after.
    await page.goto("/");
    await expectHome(page);
    expect(await storedLink(page)).toBeNull();
    await page.reload();
    await expectHome(page);
  });

  test("a registration link reopens on reload only", async ({ page, request }) => {
    const party = await newParty(request);
    const signUp = page.getByRole("heading", { name: "Rekisteröidy ehdokkaaksi" });

    await page.goto(`/?register=${party.registration_token}`);
    await expect(signUp).toBeVisible();
    await expect(page.getByText(party.name).first()).toBeVisible();
    await expect(page).not.toHaveURL(/register=|\?/);
    expect(await storedLink(page)).toEqual({ view: "register", token: party.registration_token });

    await page.reload();
    await expect(signUp).toBeVisible();

    await page.goto("/");
    await expectHome(page);
    await expect(signUp).toHaveCount(0);
    expect(await storedLink(page)).toBeNull();
  });

  test("a link pasted on the home page is remembered for a reload", async ({ page, request }) => {
    const party = await newParty(request);
    await page.goto("/");
    await page.getByPlaceholder("Linkki tai tunniste").fill(`http://localhost/?partyToken=${party.token}`);
    await page.getByRole("button", { name: "Siirry", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Puolueportaali" })).toBeVisible();
    expect(await storedLink(page)).toEqual({ view: "party", token: party.token });

    await page.reload();
    await expect(page.getByRole("heading", { name: "Puolueportaali" })).toBeVisible();
    await expect(page.getByText(party.name, { exact: true })).toBeVisible();
  });

  test("header navigation forgets the link", async ({ page, request }) => {
    const party = await newParty(request);
    await openPortal(page, party);

    await page.getByRole("button", { name: "Etusivu", exact: true }).click();
    await expectHome(page);
    expect(await storedLink(page)).toBeNull();

    await page.reload();
    await expectHome(page);
  });

  test("Back doesn't reopen the link, and the token isn't in history", async ({ page, request }) => {
    const party = await newParty(request);
    await openPortal(page, party);

    await page.goto(ELSEWHERE);
    await page.goBack();
    // The history entry is the scrubbed address, not the one with the token.
    await expect(page).toHaveURL("/");
    await expectBackForwardLoad(page);
    await expectHome(page);
    expect(await storedLink(page)).toBeNull();

    await page.reload();
    await expectHome(page);
  });

  test("Forward doesn't reopen the link", async ({ page, request }) => {
    const party = await newParty(request);
    await page.goto(ELSEWHERE);
    await openPortal(page, party);

    // Back to a page of another origin leaves the remembered link in place,
    // so the Forward load is the one that must forget it.
    await page.goBack();
    await expect(page).toHaveURL(ELSEWHERE);
    await page.goForward();
    await expect(page).toHaveURL("/");
    await expectBackForwardLoad(page);
    await expectHome(page);
    expect(await storedLink(page)).toBeNull();
  });

  test("another tab doesn't inherit the link", async ({ page, request }) => {
    const party = await newParty(request);
    await openPortal(page, party);

    // A tab of its own in the same browser.
    const other = await page.context().newPage();
    await other.goto("/");
    await expectHome(other);
    expect(await storedLink(other)).toBeNull();

    // A tab the portal opens itself starts with a copy of its sessionStorage,
    // but its first load isn't a reload, so it forgets the copy. The init
    // script records the copy before the app runs, so the test fails rather
    // than passing vacuously if Chromium stops copying.
    await page.context().addInitScript((key) => {
      window.__linkAtStart = sessionStorage.getItem(key);
    }, STORAGE_KEY);
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      page.evaluate(() => { window.open("/", "_blank"); }),
    ]);
    await expectHome(popup);
    expect(JSON.parse(await popup.evaluate(() => window.__linkAtStart))).toEqual({ view: "party", token: party.token });
    expect(await storedLink(popup)).toBeNull();

    // The original tab still has its link.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Puolueportaali" })).toBeVisible();
  });

  test("a legacy answering link never opens the party portal", async ({ page, request }) => {
    const party = await newParty(request);
    // The tab already remembers another party's link.
    const earlier = await newParty(request);
    await openPortal(page, earlier);

    const partyRequests = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/candidates/party/")) partyRequests.push(r.url());
    });
    await page.goto(`/?view=candidate&partyToken=${party.token}&candidateId=00000000-0000-0000-0000-000000000000`);
    await expect(page.getByRole("heading", { name: "Linkki on vanhentunut" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Puolueportaali" })).toHaveCount(0);
    await expect(page).not.toHaveURL(/partyToken|candidateId|\?/);
    // Neither the legacy link nor the one remembered before it is kept.
    expect(await storedLink(page)).toBeNull();

    await page.reload();
    await expectHome(page);
    expect(partyRequests).toEqual([]);
  });

  test("a view that crashes forgets its link", async ({ page, request }) => {
    const party = await newParty(request);
    // A malformed overview makes the portal throw while rendering.
    await page.route("**/api/candidates/party/**", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));

    await page.goto(`/?partyToken=${party.token}`);
    await expect(page.getByText("Sivua ei voitu näyttää.", { exact: false })).toBeVisible();
    expect(await storedLink(page)).toBeNull();

    // With the real overview back, a remembered link would now open the portal.
    await page.unroute("**/api/candidates/party/**");
    await page.reload();
    await expectHome(page);
  });
});
