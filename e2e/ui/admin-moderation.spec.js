// @ts-check
// Browser tests for the admin panel's question-set moderation (#263): the
// pending review, staged sets, deleting a published set and the merge tool.
// Each test makes its own uniquely named sets and checks the outcome through
// the API, the voter view or the NGO's email, not only the admin list.
//
// The stack must run as CI runs it: with Mailpit (`docker compose --profile
// dev up`) and a NODE_ENV other than production, which Compose defaults to
// when .env doesn't set one. In production mode the micro-cache serves the
// set list from before a change; the beforeAll below checks both.
const { test, expect } = require("@playwright/test");
const {
  ADMIN_SECRET,
  get,
  submitQuestionSet,
  reviewQuestionSet,
  unhideQuestionSet,
  adminQuestionSets,
  createParty,
  createCandidate,
  saveAnswers,
} = require("../helpers");

const MAILPIT = "http://localhost:8025/api/v1";
const DELETE_CONFIRM = "Haluatko varmasti poistaa tämän kysymyssarjan? Tätä toimintoa ei voi peruuttaa.";

let counter = 0;
/** A short id unique to this run, for set titles and statements. */
function uid() {
  return `${Date.now().toString(36)}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

/** Submit a set whose title and statements carry a fresh id. */
async function newSet(request, label, statements, extra = {}) {
  const id = uid();
  const qs = await submitQuestionSet(request, {
    ngoName: `UIM-järjestö ${id}`,
    title: `UIM ${label} ${id}`,
    questions: statements.map((s) => `${s} ${id}`),
    ...extra,
  });
  if (!qs.id) throw new Error(`submit failed: ${JSON.stringify(qs)}`);
  return qs;
}

async function findSet(request, id) {
  return (await adminQuestionSets(request)).find((s) => s.id === id);
}

async function openAdmin(page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Ylläpito" }).click();
  await page.getByPlaceholder("Ylläpidon salasana").fill(ADMIN_SECRET);
  await page.getByRole("button", { name: "Kirjaudu" }).click();
  await expect(page.getByText("Ylläpidon hallintapaneeli")).toBeVisible();
}

/** The admin panel's section under the given heading. */
function section(page, heading) {
  return page.locator("section").filter({ has: page.getByRole("heading", { level: 3, name: heading }) });
}

/** A set's card in a section: the cards are the section's direct children. */
function setCard(page, heading, title) {
  return section(page, heading).locator(":scope > div").filter({ hasText: title });
}

/** A question's row of buttons in a set card, found by its statement. */
function questionRow(card, statement) {
  return card.getByText(statement, { exact: true }).locator("..");
}

/**
 * Click a button that opens a confirmation dialog, answer it, and return its
 * message. click() doesn't return while the dialog is open, so the handler
 * must answer it (#261); without a dialog the message stays undefined.
 */
async function clickThroughDialog(page, button, accept) {
  let message;
  page.once("dialog", async (d) => {
    message = d.message();
    await (accept ? d.accept() : d.dismiss());
  });
  await button.click();
  return message;
}

/** The text of the newest email to `address`, waiting for it to arrive. */
async function latestMailTo(request, address) {
  let id;
  await expect.poll(async () => {
    const res = await request.get(`${MAILPIT}/search`, { params: { query: `to:"${address}"`, limit: "1" } });
    id = (await res.json()).messages?.[0]?.ID;
    return id;
  // Generous: on a long-lived local database, each publish elsewhere emails
  // every candidate, and this email may queue behind them in the SMTP pool.
  }, { message: `no email to ${address}`, timeout: 30_000 }).toBeTruthy();
  const res = await request.get(`${MAILPIT}/message/${id}`);
  return (await res.json()).Text;
}

/** Ids of the sets voters can see. */
async function publicSetIds(request) {
  const { body } = await get(request, "/question-sets");
  return body.map((s) => s.id);
}

test.describe("Admin UI: question-set moderation", () => {
  test.beforeAll(async ({ request }) => {
    const mailpit = await request.get(`${MAILPIT}/info`).catch(() => null);
    if (!mailpit?.ok()) {
      throw new Error("Mailpit is not reachable at localhost:8025: start the stack with `docker compose --profile dev up -d`");
    }
    await request.get("http://localhost:3000/api/question-sets");
    const second = await request.get("http://localhost:3000/api/question-sets");
    if (second.headers()["x-micro-cache"]) {
      throw new Error("The backend's micro-cache is on (NODE_ENV=production): set NODE_ENV=development in .env, or run with NODE_ENV=test, and restart the stack");
    }
  });

  test.describe("pending sets", () => {
    test("rejecting a question with a reason removes it and emails the reason", async ({ page, request }) => {
      const ngoEmail = `uim-${uid()}@test.fi`;
      const qs = await newSet(request, "Hylkäys", ["UIM hylättävä", "UIM säilyvä"], { ngoEmail });
      const [rejectQ, keepQ] = qs.questions;
      const reason = `Ei kuulu eduskunnalle ${uid()}`;

      await openAdmin(page);
      const card = setCard(page, "Odottaa hyväksyntää", qs.title);
      await questionRow(card, rejectQ.statement).getByRole("button", { name: "Hylkää" }).click();
      await expect(questionRow(card, rejectQ.statement).getByRole("button", { name: "✗ Hylätty" })).toBeVisible();
      await card.getByRole("textbox", { name: `Hylkäämisen syy: ${rejectQ.statement}` }).fill(reason);
      await card.getByRole("button", { name: "Päätä arvostelu" }).click();

      // Approved but hidden, without the rejected question.
      await expect(setCard(page, "Odottaa julkaisua", qs.title)).toBeVisible();
      const after = await findSet(request, qs.id);
      expect(after.status).toBe("approved");
      expect(after.hidden).toBe(true);
      expect(after.questions.map((q) => q.statement)).toEqual([keepQ.statement]);

      // The email lists accepted questions first, then the rejected ones.
      const mail = await latestMailTo(request, ngoEmail);
      const [acceptedPart, rejectedPart] = mail.split("Hylätyt kysymykset (1):");
      expect(rejectedPart, "the email has no rejected section").toBeDefined();
      expect(acceptedPart).toContain(`"${keepQ.statement}"`);
      expect(acceptedPart).not.toContain(rejectQ.statement);
      expect(rejectedPart).toMatch(new RegExp(`1\\. "${rejectQ.statement}"\\s+Syy: ${reason}`));
    });

    test("an edited statement keeps its id and is published in the new wording", async ({ page, request }) => {
      const qs = await newSet(request, "Muokkaus", ["UIM muokattava", "UIM ennallaan"]);
      const [editQ, plainQ] = qs.questions;
      const edited = `UIM muokattu sanamuoto ${uid()}`;

      await openAdmin(page);
      const card = setCard(page, "Odottaa hyväksyntää", qs.title);
      await questionRow(card, editQ.statement).getByRole("button", { name: "Muokkaa" }).click();
      await card.getByRole("textbox", { name: `Muokkaa väittämää: ${editQ.statement}` }).fill(edited);
      await card.getByRole("button", { name: "Päätä arvostelu" }).click();
      await expect(setCard(page, "Odottaa julkaisua", qs.title)).toBeVisible();

      // The question keeps its id, so candidates' answers stay attached to it.
      const after = await findSet(request, qs.id);
      expect(after.questions).toEqual([
        expect.objectContaining({ id: editQ.id, statement: edited }),
        expect.objectContaining({ id: plainQ.id, statement: plainQ.statement }),
      ]);

      await unhideQuestionSet(request, qs.id);
      const { body: published } = await get(request, "/question-sets");
      const voterSet = published.find((s) => s.id === qs.id);
      expect(voterSet.questions.map((q) => q.statement)).toEqual([edited, plainQ.statement]);
    });

    test("a duplicate is linked to the existing question instead of copied", async ({ page, request }) => {
      const existing = await newSet(request, "Olemassa", ["UIM alkuperäinen"]);
      await reviewQuestionSet(request, existing);
      const [existingQ] = existing.questions;

      const qs = await newSet(request, "Kaksoiskappale", ["UIM kaksoiskappale", "UIM oma"]);
      const [dupQ, ownQ] = qs.questions;

      await openAdmin(page);
      const card = setCard(page, "Odottaa hyväksyntää", qs.title);
      const picker = card.getByRole("combobox", { name: `Merkitse kaksoiskappaleeksi: ${dupQ.statement}` });
      const option = `${existing.ngo_name}: ${existingQ.statement}`;

      // "Peru" undoes the choice.
      await picker.selectOption({ label: option });
      const merging = card.getByText(`Yhdistetään: "${existingQ.statement}"`);
      await expect(merging).toBeVisible();
      await questionRow(card, dupQ.statement).getByRole("button", { name: "Peru" }).click();
      await expect(merging).toHaveCount(0);

      await picker.selectOption({ label: option });
      await expect(merging).toBeVisible();
      await card.getByRole("button", { name: "Päätä arvostelu" }).click();
      await expect(setCard(page, "Odottaa julkaisua", qs.title)).toBeVisible();

      const sets = await adminQuestionSets(request);
      const after = sets.find((s) => s.id === qs.id);
      expect(after.questions.map((q) => q.id)).toEqual([existingQ.id, ownQ.id]);
      // No copy: the duplicate's statement is in no set any more.
      const everyStatement = sets.flatMap((s) => s.questions.map((q) => q.statement));
      expect(everyStatement).not.toContain(dupQ.statement);
      expect(everyStatement.filter((s) => s === existingQ.statement)).toHaveLength(2);
    });

    test("rejecting every question rejects the set", async ({ page, request }) => {
      const qs = await newSet(request, "Kokonaan hylätty", ["UIM hylätty yksi", "UIM hylätty kaksi"]);

      await openAdmin(page);
      const card = setCard(page, "Odottaa hyväksyntää", qs.title);
      for (const q of qs.questions) {
        await questionRow(card, q.statement).getByRole("button", { name: "Hylkää" }).click();
      }
      await card.getByRole("button", { name: "Päätä arvostelu" }).click();

      await expect(setCard(page, "Hylätyt", qs.title)).toBeVisible();
      await expect(card).toHaveCount(0);
      const after = await findSet(request, qs.id);
      expect(after.status).toBe("rejected");
      expect(after.questions).toEqual([]);
    });
  });

  test.describe("staged sets", () => {
    test("adding a statement", async ({ page, request }) => {
      const qs = await newSet(request, "Lisäys", ["UIM ensimmäinen"]);
      await reviewQuestionSet(request, qs);
      const added = `UIM lisätty ${uid()}`;

      await openAdmin(page);
      const card = setCard(page, "Odottaa julkaisua", qs.title);
      const addButton = card.getByRole("button", { name: "Lisää väittämä" });
      await expect(addButton).toBeDisabled();
      await card.getByRole("textbox", { name: `Uusi väittämä kysymyssarjaan: ${qs.title}` }).fill(added);
      await addButton.click();

      await expect(card.getByText(added, { exact: true })).toBeVisible();
      const after = await findSet(request, qs.id);
      expect(after.questions.map((q) => q.statement)).toEqual([qs.questions[0].statement, added]);
    });

    test("removing a statement", async ({ page, request }) => {
      const qs = await newSet(request, "Poisto", ["UIM poistettava", "UIM jäävä"]);
      await reviewQuestionSet(request, qs);
      const [removeQ, keepQ] = qs.questions;

      await openAdmin(page);
      const card = setCard(page, "Odottaa julkaisua", qs.title);
      // The row's own "Poista": removing a statement asks for no confirmation,
      // so a dialog here would mean the set's delete button was hit.
      page.once("dialog", (d) => d.dismiss());
      await questionRow(card, removeQ.statement).getByRole("button", { name: "Poista" }).click();

      await expect(card.getByText(removeQ.statement, { exact: true })).toHaveCount(0);
      const after = await findSet(request, qs.id);
      expect(after.questions.map((q) => q.id)).toEqual([keepQ.id]);
    });

    test("publishing shows the set to voters", async ({ page, request, browser }) => {
      const qs = await newSet(request, "Julkaisu", ["UIM julkaistava"]);
      await reviewQuestionSet(request, qs);

      // Staged sets are hidden from voters until published.
      expect(await publicSetIds(request)).not.toContain(qs.id);

      await openAdmin(page);
      const card = setCard(page, "Odottaa julkaisua", qs.title);
      await card.getByRole("button", { name: "Julkaise" }).click();
      await expect(setCard(page, "Hyväksytyt", qs.title)).toBeVisible();
      await expect(card).toHaveCount(0);

      // A fresh context, so no cached set list from before publishing.
      const voterContext = await browser.newContext();
      try {
        const voter = await voterContext.newPage();
        await voter.goto("/");
        await voter.getByRole("button", { name: "Äänestäjä" }).click();
        await voter.getByRole("button", { name: "Älä tallenna" }).click();
        await expect(voter.getByText("Valitse aiheet")).toBeVisible();
        await expect(voter.getByText(qs.title, { exact: true })).toBeVisible();
      } finally {
        await voterContext.close();
      }
    });
  });

  test.describe("published sets", () => {
    test("deleting asks first: cancel keeps the set, accept deletes it", async ({ page, request }) => {
      const qs = await newSet(request, "Poistettava sarja", ["UIM poistettavan sarjan väittämä"]);
      await reviewQuestionSet(request, qs);
      await unhideQuestionSet(request, qs.id);

      await openAdmin(page);
      const card = setCard(page, "Hyväksytyt", qs.title);
      const deleteButton = card.getByRole("button", { name: "Poista" });

      expect(await clickThroughDialog(page, deleteButton, false)).toBe(DELETE_CONFIRM);
      await expect(card).toBeVisible();
      expect(await findSet(request, qs.id)).toBeDefined();

      expect(await clickThroughDialog(page, deleteButton, true)).toBe(DELETE_CONFIRM);
      await expect(card).toHaveCount(0);
      expect(await findSet(request, qs.id)).toBeUndefined();
      const { body: published } = await get(request, "/question-sets");
      expect(published.map((s) => s.id)).not.toContain(qs.id);
    });
  });

  test.describe("merging duplicates after publishing", () => {
    test("merging needs at least two statements", async ({ page, request }) => {
      const qs = await newSet(request, "Yhdistettävät A", ["UIM yhdistettävä yksi", "UIM yhdistettävä kaksi"]);
      await reviewQuestionSet(request, qs);
      const [q1, q2] = qs.questions;

      await openAdmin(page);
      const merge = section(page, "Yhdistä kaksoiskappaleet");
      const mergeButton = merge.getByRole("button", { name: "Yhdistä valitut" });
      const hint = merge.getByText("Valitse vähintään kaksi väittämää.");

      await expect(mergeButton).toBeDisabled();
      await expect(hint).toBeVisible();
      await merge.getByRole("checkbox", { name: q1.statement, exact: true }).check();
      await expect(mergeButton).toBeDisabled();
      await expect(hint).toBeVisible();
      await merge.getByRole("checkbox", { name: q2.statement, exact: true }).check();
      await expect(mergeButton).toBeEnabled();
      await expect(hint).toHaveCount(0);
    });

    test("merging keeps the chosen statement and carries answers over", async ({ page, request }) => {
      const setA = await newSet(request, "Yhdistä A", ["UIM pudotettava"]);
      const setB = await newSet(request, "Yhdistä B", ["UIM säilytettävä"]);
      await reviewQuestionSet(request, setA);
      await reviewQuestionSet(request, setB);
      await unhideQuestionSet(request, setB.id);
      const [dropQ] = setA.questions;
      const [keepQ] = setB.questions;

      const party = await createParty(request, `UIM Puolue ${uid()}`, null);
      // Answered both: the kept question's own answer wins.
      const both = await createCandidate(request, party, { name: "UIM Molemmat" });
      await saveAnswers(request, both, {
        [dropQ.id]: { value: 4, explanation: "" },
        [keepQ.id]: { value: 0, explanation: "" },
      });
      // Answered only the dropped one: that answer moves to the kept question.
      const dropOnly = await createCandidate(request, party, { name: "UIM Pudotettu" });
      await saveAnswers(request, dropOnly, { [dropQ.id]: { value: 3, explanation: "perustelu" } });

      await openAdmin(page);
      const merge = section(page, "Yhdistä kaksoiskappaleet");
      // Selected first, so it starts as the one to keep; the radio moves it.
      await merge.getByRole("checkbox", { name: dropQ.statement, exact: true }).check();
      await merge.getByRole("checkbox", { name: keepQ.statement, exact: true }).check();
      await expect(merge.getByRole("radio", { name: `Säilytä: ${dropQ.statement}` })).toBeChecked();
      await merge.getByRole("radio", { name: `Säilytä: ${keepQ.statement}` }).check();
      await merge.getByRole("button", { name: "Yhdistä valitut" }).click();

      await expect(merge.getByRole("checkbox", { name: dropQ.statement, exact: true })).toHaveCount(0);
      await expect(merge.getByRole("checkbox", { name: keepQ.statement, exact: true })).not.toBeChecked();

      const sets = await adminQuestionSets(request);
      expect(sets.find((s) => s.id === setA.id).questions.map((q) => q.id)).toEqual([keepQ.id]);
      expect(sets.find((s) => s.id === setB.id).questions.map((q) => q.id)).toEqual([keepQ.id]);
      expect(sets.flatMap((s) => s.questions.map((q) => q.id))).not.toContain(dropQ.id);

      const answersOf = async (c) => (await get(request, `/candidates/me/${c.token}`)).body.answers;
      const bothAnswers = await answersOf(both);
      expect(Object.keys(bothAnswers)).not.toContain(dropQ.id);
      expect(bothAnswers[keepQ.id].value).toBe(0);
      const dropOnlyAnswers = await answersOf(dropOnly);
      expect(Object.keys(dropOnlyAnswers)).not.toContain(dropQ.id);
      expect(dropOnlyAnswers[keepQ.id]).toMatchObject({ value: 3, explanation: "perustelu" });
    });
  });
});
