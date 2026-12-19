const fs = require("fs");
const path = require("path");

// Issue #185: a failed GET /api/question-sets (after the API client's own
// retry, or a 429) left the voter on an empty quiz with the error and no way
// to retry but a reload, and the NGO form cached [] on any error, showing "no
// approved sets" until the page was reloaded. The loading functions are run
// from App.jsx's own source with the API and state setters injected, as in
// tokenViewLoad.test.js; no DOM is needed to see which state they choose.

const SOURCE = fs.readFileSync(path.join(__dirname, "../../vaalikone-frontend/src/App.jsx"), "utf8");

function componentSource(view) {
  const start = SOURCE.indexOf(`function ${view}(`);
  if (start < 0) throw new Error(`${view} not found`);
  const next = SOURCE.indexOf("\nfunction ", start + 1);
  return SOURCE.slice(start, next < 0 ? undefined : next);
}

// The text of `async function <name>()` up to `end`, which is left out, or
// with `through`, kept (the function's own closing brace).
function extract(view, name, end, { through = false } = {}) {
  const component = componentSource(view);
  const start = component.indexOf(`async function ${name}()`);
  const stop = component.indexOf(end, start);
  if (start < 0 || stop < 0) throw new Error(`${name} not found in ${view}`);
  return component.slice(start, through ? stop + end.length : stop);
}

function run(code, name, deps) {
  const fn = new Function(...Object.keys(deps), `${code}\nreturn ${name}();`);
  return fn(...Object.values(deps));
}

const t = { networkError: "Verkkovirhe", requestFailed: (s) => `Pyyntö epäonnistui (${s})` };
const errorText = (err) => err.message;
const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
const SETS = [{ id: "s1", ngoName: "Järjestö", title: "Sarja", questions: [{ id: "q1", statement: "Väite" }] }];

function setters(state, keys) {
  return Object.fromEntries(keys.map((k) => [`set${k}`, (v) => { state[k] = typeof v === "function" ? v(state[k]) : v; }]));
}

describe("VoterView", () => {
  const load = (getQuestionSets, consent = false) => {
    const state = {};
    const deps = {
      api: { getQuestionSets },
      t,
      errorText,
      loadConsent: () => consent,
      loadSavedAnswers: () => ({ answers: {}, weights: {}, sets: null }),
      ...setters(state, ["QuestionSets", "SelectedSetIds", "Step", "Error", "LoadError", "VoterAnswers", "Weights"]),
    };
    return run(extract("VoterView", "load", "\n    load();"), "load", deps).then(() => state);
  };

  test.each([[429], [503], ["network"]])("a failed load (%s) offers a retry instead of an empty quiz", async (kind) => {
    const err = kind === "network" ? Object.assign(new Error("Verkkovirhe"), { network: true }) : httpError(kind);
    const state = await load(() => Promise.reject(err));
    expect(state.Step).toBe("load-failed");
    // The error itself, so its text follows a language switch.
    expect(state.LoadError).toBe(err);
    expect(state.QuestionSets).toBeUndefined();
  });

  test.each([[false, "consent"], [true, "select"]])("a successful load (consent %s) goes on to %s", async (consent, step) => {
    const state = await load(() => Promise.resolve(SETS), consent);
    expect(state.Step).toBe(step);
    expect(state.QuestionSets).toEqual(SETS);
  });

  // The text from the start of `marker` to the first line closing it at
  // `indent` (a function or if body).
  const block = (source, marker, indent = "  ") => {
    const start = source.indexOf(marker);
    if (start < 0) throw new Error(`${marker} not found`);
    return source.slice(start, source.indexOf(`\n${indent}}`, start));
  };

  test("a retry clears the error and loads again", () => {
    const voter = componentSource("VoterView");
    // The load effect reruns on each attempt...
    const effect = block(voter, "useEffect(() => {\n    async function load()");
    expect(voter.slice(voter.indexOf(effect) + effect.length)).toMatch(/^\n  \}, \[attempt\]\);/);
    // ...and the failed step's retry starts a new one, clearing the error.
    expect(block(voter, 'if (step === "load-failed")')).toMatch(/onRetry=\{retryLoad\}/);
    const retry = block(voter, "function retryLoad()");
    expect(retry).toMatch(/setLoadError\(null\)/);
    expect(retry).toMatch(/setAttempt\(/);
  });
});

describe("NgoView approved sets", () => {
  const load = (getQuestionSets, initial = {}) => {
    const state = { ApprovedSets: null, ...initial };
    const deps = {
      api: { getQuestionSets },
      t,
      errorText,
      ...setters(state, ["ApprovedSets", "ApprovedLoading", "ApprovedError"]),
    };
    return run(extract("NgoView", "loadApproved", "\n  }\n", { through: true }), "loadApproved", deps).then(() => state);
  };

  test.each([[429], [503], ["network"]])("a failed load (%s) caches nothing and shows the error", async (kind) => {
    const err = kind === "network" ? Object.assign(new Error("Verkkovirhe"), { network: true }) : httpError(kind);
    const state = await load(() => Promise.reject(err));
    expect(state.ApprovedSets).toBeNull();
    expect(state.ApprovedError).toBe(err);
    expect(state.ApprovedLoading).toBe(false);
  });

  test("a later success replaces the error", async () => {
    const state = await load(() => Promise.resolve(SETS), { ApprovedError: "old" });
    expect(state.ApprovedSets).toEqual(SETS);
    expect(state.ApprovedError).toBeNull();
  });

  test("the panel offers a retry for the error, and reopening it after a failure loads again", () => {
    const ngo = componentSource("NgoView");
    expect(ngo).toMatch(/approvedError && <ErrorBanner message=\{errorText\(approvedError, t\)\} onRetry=\{loadApproved\}/);
    const start = ngo.indexOf("function openApproved()");
    const open = ngo.slice(start, ngo.indexOf("\n  }", start));
    // Only a stored list skips the request; a failure stores none.
    expect(open).toMatch(/if \(approvedSets === null && !approvedLoading\) loadApproved\(\)/);
  });
});
