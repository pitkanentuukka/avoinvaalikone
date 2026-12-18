// @ts-check
// Browser tests for the admin panel's party and link actions (#265, part 1):
// the candidate list, deleting a party, a new party token, changing one
// candidate's link or everyone's, and emailing everyone their link. Outcomes
// are checked through the API (old tokens stop working) and Mailpit (what
// was and wasn't emailed). The stack needs Mailpit (--profile dev), as CI has.
const { test, expect } = require("@playwright/test");
const {
  ADMIN_SECRET,
  API,
  adminHeaders,
  createParty,
  createCandidate,
  updateCandidateEmail,
  candidateTokenStatus,
  partyTokenStatus,
  mailsTo,
} = require("../helpers");

const EMAIL_CHANGED =
  "Ehdokkaan sähköpostiosoite on muuttunut. Lataa sivu uudelleen ja tarkista osoite ennen kuin vaihdat linkin.";

let counter = 0;
function uid() {
  return `${Date.now().toString(36)}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

/** A party with candidates, each with a unique address. */
async function partyWithCandidates(request, names) {
  const id = uid();
  const party = await createParty(request, `UIA Puolue ${id}`, null);
  if (!party.id) throw new Error(`party creation failed: ${JSON.stringify(party)}`);
  const candidates = [];
  for (const name of names) {
    const c = await createCandidate(request, party, { name: `${name} ${id}`, email: `uia-${uid()}@test.fi` });
    if (!c.token) throw new Error(`registration failed: ${JSON.stringify(c)}`);
    candidates.push(c);
  }
  // Wait for the sign-up emails, so later counts and statuses start settled.
  for (const c of candidates) {
    await expect.poll(async () => (await adminCandidates(request, party)).find((x) => x.id === c.id)?.last_email_status,
      { message: `sign-up email to ${c.email}`, timeout: 15_000 }).toBe("sent");
  }
  return { party, candidates };
}

/** The party's candidates as the admin API lists them, with tokens. */
async function adminCandidates(request, party) {
  const res = await request.get(`${API}/admin/parties/${party.id}/candidates`, { headers: adminHeaders() });
  return res.json();
}

async function currentToken(request, party, candidate) {
  return (await adminCandidates(request, party)).find((c) => c.id === candidate.id).token;
}

/** Emails to `candidate` that carry `token` in their link. */
async function linkMails(request, candidate, token) {
  return (await mailsTo(request, candidate.email)).filter((m) => m.text?.includes(`candidateToken=${token}`));
}

async function openAdmin(page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Ylläpito" }).click();
  await page.getByPlaceholder("Ylläpidon salasana").fill(ADMIN_SECRET);
  await page.getByRole("button", { name: "Kirjaudu" }).click();
  await expect(page.getByText("Ylläpidon hallintapaneeli")).toBeVisible();
}

/** The party's card under "Puolueet ja tunnisteet". */
function partyCard(page, party) {
  return page.locator("section")
    .filter({ has: page.getByRole("heading", { level: 3, name: "Puolueet ja tunnisteet" }) })
    .locator(":scope > div")
    .filter({ hasText: party.name });
}

/** A candidate's link field in the opened candidate list. */
function linkField(card, candidate) {
  return card.getByRole("textbox", { name: `Henkilökohtainen linkki: ${candidate.name}`, exact: true });
}

/** A candidate's block: their details, link field and "Vaihda linkki". */
function candidateBlock(card, candidate) {
  return linkField(card, candidate).locator("../..");
}

async function openCandidateList(page, party) {
  const card = partyCard(page, party);
  await card.getByRole("button", { name: "Näytä ehdokkaat ja linkit" }).click();
  await expect(card.getByRole("button", { name: "Piilota ehdokkaat" })).toBeVisible();
  return card;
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

/** Long enough for a fire-and-forget email to have reached Mailpit. */
const MAIL_SETTLE_MS = 2_000;

test.describe("Admin UI: parties and links", () => {
  test("the candidate list shows each candidate's link and email status", async ({ page, request }) => {
    const { party, candidates } = await partyWithCandidates(request, ["UIA Aino", "UIA Bertta"]);

    await openAdmin(page);
    const card = await openCandidateList(page, party);
    for (const c of candidates) {
      await expect(linkField(card, c)).toHaveValue(`http://localhost/?candidateToken=${c.token}`);
      const block = candidateBlock(card, c);
      await expect(block.getByText(c.email)).toBeVisible();
      await expect(block.getByText(/^Sähköposti lähetetty /)).toBeVisible();
    }

    await card.getByRole("button", { name: "Piilota ehdokkaat" }).click();
    await expect(linkField(card, candidates[0])).toHaveCount(0);
  });

  test("deleting a party asks first: cancel keeps it, accept deletes it and its candidates", async ({ page, request }) => {
    const { party, candidates: [candidate] } = await partyWithCandidates(request, ["UIA Poistuva"]);

    await openAdmin(page);
    const card = partyCard(page, party);
    const deleteButton = card.getByRole("button", { name: "Poista", exact: true });

    expect(await clickThroughDialog(page, deleteButton, false)).toContain("Kaikki puolueen ehdokkaat ja vastaukset poistetaan");
    await expect(card).toBeVisible();
    expect(await partyTokenStatus(request, party.token)).toBe(200);

    await clickThroughDialog(page, deleteButton, true);
    await expect(card).toHaveCount(0);
    expect(await partyTokenStatus(request, party.token)).toBe(404);
    expect(await candidateTokenStatus(request, candidate.token)).toBe(404);
    expect((await request.get(`${API}/candidates/${candidate.id}`)).status()).toBe(404);
  });

  test("a new party token retires the old portal link", async ({ page, request }) => {
    const { party, candidates: [candidate] } = await partyWithCandidates(request, ["UIA Pysyvä"]);

    await openAdmin(page);
    const card = partyCard(page, party);
    await expect(card.getByText(party.token, { exact: true })).toBeVisible();
    const message = await clickThroughDialog(page, card.getByRole("button", { name: "Luo uusi puoluetunniste" }), true);
    expect(message).toContain("Vanha puolueportaalin linkki lakkaa toimimasta");
    await expect(card.getByText(party.token, { exact: true })).toHaveCount(0);

    const newToken = (await card.locator("code").textContent())?.trim();
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(party.token);
    expect(await partyTokenStatus(request, party.token)).toBe(404);
    // Candidates' own links are untouched.
    expect(await candidateTokenStatus(request, candidate.token)).toBe(200);

    const portal = await page.context().newPage();
    await portal.goto(`/?partyToken=${newToken}`);
    await expect(portal.getByRole("heading", { name: "Puolueportaali" })).toBeVisible();
    await expect(portal.getByText(candidate.name)).toBeVisible();
  });

  test("changing one candidate's link emails the new one", async ({ page, request }) => {
    const { party, candidates: [target, other] } = await partyWithCandidates(request, ["UIA Vaihtuva", "UIA Muu"]);

    await openAdmin(page);
    const card = await openCandidateList(page, party);
    const block = candidateBlock(card, target);
    const message = await clickThroughDialog(page, block.getByRole("button", { name: "Vaihda linkki" }), true);
    expect(message).toContain(`Uusi linkki lähetetään osoitteeseen ${target.email}`);
    await expect(block.getByText("Linkki vaihdettu ja uusi lähetetty ehdokkaalle.")).toBeVisible();

    const newToken = await currentToken(request, party, target);
    expect(newToken).not.toBe(target.token);
    await expect(linkField(card, target)).toHaveValue(`http://localhost/?candidateToken=${newToken}`);
    expect(await candidateTokenStatus(request, target.token)).toBe(404);
    expect(await candidateTokenStatus(request, newToken)).toBe(200);
    await expect.poll(async () => (await linkMails(request, target, newToken)).length, { timeout: 15_000 }).toBe(1);
    // The other candidate keeps their link.
    expect(await candidateTokenStatus(request, other.token)).toBe(200);
  });

  test("changing a link is refused when the address changed after the list was loaded", async ({ page, request }) => {
    const { party, candidates: [candidate] } = await partyWithCandidates(request, ["UIA Muuttunut"]);

    await openAdmin(page);
    const card = await openCandidateList(page, party);
    const block = candidateBlock(card, candidate);
    await expect(block.getByText(candidate.email)).toBeVisible();

    // Whoever holds a leaked link could change the address to their own.
    const changed = `uia-uusi-${uid()}@test.fi`;
    await updateCandidateEmail(request, candidate, changed);

    const message = await clickThroughDialog(page, block.getByRole("button", { name: "Vaihda linkki" }), true);
    expect(message).toContain(candidate.email);
    await expect(page.getByText(EMAIL_CHANGED)).toBeVisible();
    // Nothing was changed or sent, and the reloaded list shows the new address.
    expect(await candidateTokenStatus(request, candidate.token)).toBe(200);
    await expect(block.getByText(changed)).toBeVisible();
    await page.waitForTimeout(MAIL_SETTLE_MS);
    expect(await mailsTo(request, changed)).toEqual([]);
  });

  test("changing everyone's links emails nothing", async ({ page, request }) => {
    const { party, candidates } = await partyWithCandidates(request, ["UIA Eka", "UIA Toka"]);

    await openAdmin(page);
    const card = await openCandidateList(page, party);
    const message = await clickThroughDialog(page, card.getByRole("button", { name: "Vaihda kaikkien linkit" }), true);
    expect(message).toContain("Uusia linkkejä ei lähetetä automaattisesti");
    await expect(card.getByText(/^2 linkkiä vaihdettu\./)).toBeVisible();

    const now = await adminCandidates(request, party);
    for (const c of candidates) {
      const newToken = now.find((x) => x.id === c.id).token;
      expect(newToken).not.toBe(c.token);
      await expect(linkField(card, c)).toHaveValue(`http://localhost/?candidateToken=${newToken}`);
      expect(await candidateTokenStatus(request, c.token)).toBe(404);
    }
    // Still only the sign-up email each, with any token or none.
    await page.waitForTimeout(MAIL_SETTLE_MS);
    for (const c of candidates) {
      expect(await mailsTo(request, c.email)).toHaveLength(1);
    }
  });

  test("emailing everyone their link sends each candidate one email", async ({ page, request }) => {
    const { party, candidates } = await partyWithCandidates(request, ["UIA Kolmas", "UIA Neljäs"]);
    const before = await Promise.all(candidates.map(async (c) => (await mailsTo(request, c.email)).length));

    await openAdmin(page);
    const card = await openCandidateList(page, party);
    const send = card.getByRole("button", { name: "Lähetä kaikille henkilökohtainen linkki" });
    const message = await clickThroughDialog(page, send, true);
    expect(message).toContain("henkilökohtainen linkki sähköpostitse");
    await expect(card.getByText("2 linkkiä lähetetään.", { exact: true })).toBeVisible();
    await expect(send).toBeDisabled();

    for (const [i, c] of candidates.entries()) {
      await expect.poll(async () => (await mailsTo(request, c.email)).length, { timeout: 15_000 }).toBe(before[i] + 1);
      const [newest] = await mailsTo(request, c.email);
      expect(newest.text).toContain(`candidateToken=${c.token}`);
    }
    await page.waitForTimeout(MAIL_SETTLE_MS);
    for (const [i, c] of candidates.entries()) {
      expect(await mailsTo(request, c.email)).toHaveLength(before[i] + 1);
    }
  });
});
