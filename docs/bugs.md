# Known minor bugs

Bugs that are unlikely to happen and not serious if they do, so they are not
worth a GitHub issue for now. Revisit this list when working in the same code,
or when one turns out to be more likely or more serious than estimated. Then
file it as an issue and remove it here. When fixing one, remove its entry.

Each entry lists where it is, steps to reproduce, expected and actual
behaviour, how likely it is and how serious, and where it was found.

## Admin: an older list reload can overwrite a newer one

**Where:** `refresh()` in `AdminView` (`vaalikone-frontend/src/App.jsx`)

Every admin action reloads the party and question-set lists when it succeeds.
When two actions overlap, their reloads can finish out of order, and the
older one's response replaces the newer one's.

1. **Steps:** delete party X. While its list reload is in flight, add party Y,
   whose reload finishes first.
2. **Expected:** the list shows Y.
3. **Actual:** X's reload, answered before Y was created, lands last. Y is
   missing until the next reload.

- **Likelihood:** low. It needs two overlapping actions and reloads that finish
  out of order. Overlapping actions have been supported since #225.
- **Severity:** low. Only the display is wrong: the data is saved, and the next
  reload shows it.
- **Possible fix:** a sequence counter in `refresh()` that drops responses older
  than the latest request.
- **Found:** review of PR #236 (#225).

## Email: the log row is lost for a candidate deleted mid-send

**Where:** `deliver()` in `src/email.js` (the `email_log` insert)

Approving or publishing a set emails every candidate in the background. If
a candidate is removed (by their party, or with the whole party) while their
email is still queued or being sent, the log insert that follows fails on
the foreign key to the deleted candidate.

1. **Steps:** publish a set (or send every candidate their link from the
   admin panel) while many emails are queued in the SMTP pool; remove one
   of the candidates before their send finishes.
2. **Expected:** the attempt is recorded, or the send is skipped.
3. **Actual:** the email may go out, but the insert fails and is only logged
   ("Sähköpostilokin kirjaus epäonnistui"); there is no record of it.

- **Likelihood:** low. It needs a removal during a bulk send.
- **Severity:** low. Log noise and a missing audit row; the candidate is
  gone anyway.
- **Possible fix:** skip the log row (or log it without the candidate id)
  when the candidate no longer exists.
- **Found:** review of PR #271 (#265).

## Email: a bulk notification can carry a link rotated meanwhile

**Where:** the approve and unhide routes in `src/routes/questionSets.js`

Approval and publish notifications read every candidate's and party's
token once, then send in the background. A link rotated in between still
goes out in its old form: a candidate's answering link, or a party's
portal link.

1. **Steps:** approve or publish a set while many emails are queued; rotate
   a candidate's link (one, or the party's all) or the party token before
   that email is sent.
2. **Expected:** the email carries the current link, or none.
3. **Actual:** it carries the revoked one, which answers "invalid link".

- **Likelihood:** low. It needs a rotation during a bulk send.
- **Severity:** low. Nothing leaks (the old token no longer works); the
  candidate asks for their link again.
- **Possible fix:** read the token when each email is sent, not when the
  batch starts.
- **Found:** review of PR #271 (#265).

## Admin: text typed during a slow party creation is erased

**Where:** `addParty()` in `AdminView` (`vaalikone-frontend/src/App.jsx`)

The name and email fields stay editable while *Lisää* is running, and a
successful creation clears them.

1. **Steps:** click *Lisää* on a slow backend, then start typing the next
   party's name.
2. **Expected:** the new text is kept.
3. **Actual:** the fields are cleared when the first creation succeeds.

- **Likelihood:** low. It needs a slow backend and an admin who starts the next
  entry before the first is saved.
- **Severity:** low. The admin retypes a name, and nothing is saved wrong.
- **Possible fix:** clear the fields only if they still hold the submitted
  values, or disable them while the creation runs.
- **Found:** review of PR #236 (#225).

## Admin: error messages don't follow a language switch

**Where:** `AdminView`'s error state (`vaalikone-frontend/src/App.jsx`)

Errors are stored as translated strings when they happen, so the banner keeps
the language they were made in.

1. **Steps:** make an admin action fail, e.g. with the backend down, then
   switch the language.
2. **Expected:** the banner follows the new language.
3. **Actual:** messages such as `t.requestFailed(…)` and
   `t.adminLinksRotatedRefreshFailed` stay in the old language until the next
   action clears them.

- **Likelihood:** low. The admin rarely switches language with an error showing.
- **Severity:** cosmetic.
- **Possible fix:** store the error (or a translation key and its arguments)
  and translate it when rendering.
- **Found:** review of PR #238 (#226).

## Admin: hiding a candidate list during its reload reopens it

**Where:** `loadPartyCandidates()` in `AdminView` (`vaalikone-frontend/src/App.jsx`)

The reload stores the list without checking that it is still open, and *Piilota
ehdokkaat* stays enabled while the list is open, even during a reload.

1. **Steps:** open a party's candidates and click *Lähetä kaikille
   henkilökohtainen linkki*, then *Päivitä lähetystila*. Click *Piilota
   ehdokkaat* while the reload is still running.
2. **Expected:** the list stays hidden.
3. **Actual:** the list opens again when the reload finishes.

- **Likelihood:** low. It needs a slow request and a click within that window.
- **Severity:** cosmetic. No data or link is affected.
- **Possible fix:** for a reload (not the first open), store the list only if
  it is still open, as `refreshAfterRotation()` does; or disable *Piilota
  ehdokkaat* while the list is loading.
- **Found:** review of PR #239 (#227).

## Backend: the error handler doesn't check `res.headersSent`

**Where:** the catch-all error handler in `src/index.js`

If an error reaches the handler after a response has started, it still sets a
status and sends JSON, instead of passing the error on to Express's default
handler, which closes the connection.

1. **Steps:** a route that starts or sends a response and then calls
   `next(err)`. None does today, so this is theoretical.
2. **Expected:** the error is logged and the connection closed.
3. **Actual:** a second error, `ERR_HTTP_HEADERS_SENT`, is thrown from the handler.

- **Likelihood:** very low. No current route does this.
- **Severity:** low. One extra logged error for a response that was already
  broken.
- **Possible fix:** `if (res.headersSent) return next(err);` at the top of the
  handler.
- **Found:** review of PR #240 (#229).

## Admin: the pending card's "✓ Hyväksytty" is a button that does nothing

**Where:** the pending question rows in `AdminView` (`vaalikone-frontend/src/App.jsx`)

Each pending question shows "✓ Hyväksytty" as a `<button onClick={() => {}}>`.
It only labels the default state (every question starts accepted), but it
looks and announces itself as a control. Also, the card's "Päätä arvostelu"
and "Poista" share `loading={actionLoading === qs.id}`, so both spin while
either runs.

1. **Steps:** open a pending set in the admin panel and click "✓ Hyväksytty";
   or click "Päätä arvostelu".
2. **Expected:** "✓ Hyväksytty" is a status label (or a real toggle with
   `aria-pressed`); only the clicked button spins.
3. **Actual:** the click does nothing, and a screen reader reads it as a
   button. Both buttons spin.

- **Likelihood:** certain, but it only confuses.
- **Severity:** negligible. Nothing is saved wrong. Because "Hyväksy" matched
  this button as a substring, an e2e test passed without approving anything
  until #263.
- **Possible fix:** render the label as a `<span>`; give each button its own
  loading key.
- **Found:** review of the PR for #263.

## E2E: a long-lived local database slows the admin UI tests down

**Where:** `e2e/ui/ngo.spec.js`, `e2e/ui/admin-moderation.spec.js`, and the
duplicate picker in `AdminView`

The UI specs never clean up. `ngo.spec.js` leaves 2 pending sets per run, and
`admin-moderation.spec.js` about 12 approved questions. Every pending question
renders a picker with one option per approved question in the database, so
the admin page grows roughly as pending questions × approved questions.

1. **Steps:** run `npm run test:e2e:ui` many times against the same local
   Compose database.
2. **Expected:** the admin tests take about as long each time.
3. **Actual:** the admin page renders ever more options, and the admin tests
   slow down; eventually one may time out.

- **Likelihood:** low. Only after many local runs; CI starts with a fresh
  database.
- **Severity:** low. Only test speed; `docker compose down -v` resets it.
- **Possible fix:** have the specs delete the sets they create (admin API), or
  reject leftover `UI`/`UIM` sets in a global setup.
- **Found:** review of the PR for #263.
