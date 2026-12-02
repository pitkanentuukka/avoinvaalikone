const fs = require("fs");
const path = require("path");

// Issue #187: the weight step offered only "Näytä tulokset" and "Ohita
// painotus"; the way back to the questions, the set selection or the
// constituency was the header navigation, which unmounts the voter view and
// loses every answer of a voter who declined browser storage. The step now
// has a way back to both, keeping the answers, and the set selection offers
// to continue once every selected question is answered, saved or not.

const SOURCE = fs.readFileSync(path.join(__dirname, "../../vaalikone-frontend/src/App.jsx"), "utf8");
const vs = SOURCE.indexOf("function VoterView(");
const VOTER = SOURCE.slice(vs, SOURCE.indexOf("\nfunction ", vs + 1));

// A function of VoterView's, run with its state setters recorded.
function runHandler(name, deps) {
  const start = VOTER.indexOf(`function ${name}()`);
  if (start < 0) throw new Error(`${name} not found`);
  const end = VOTER.indexOf("\n  }\n", start) + "\n  }".length;
  const calls = [];
  const setters = Object.fromEntries(
    ["Step", "CurrentQ", "VoterAnswers", "Weights", "Error", "SelectedSetIds", "Constituency"].map((k) => [
      `set${k}`,
      (v) => calls.push([k, v]),
    ])
  );
  const all = { ...setters, ...deps };
  new Function(...Object.keys(all), `${VOTER.slice(start, end)}\n${name}();`)(...Object.values(all));
  return calls;
}

const QUESTIONS = [{ id: "q1" }, { id: "q2" }, { id: "q3" }];

test("back to the questions opens the last question, keeping the answers", () => {
  const calls = runHandler("backToQuestions", { activeQuestions: QUESTIONS });
  expect(calls).toContainEqual(["CurrentQ", 2]);
  expect(calls).toContainEqual(["Step", "answer"]);
  expect(calls.map(([k]) => k)).not.toEqual(expect.arrayContaining(["VoterAnswers"]));
  expect(calls.map(([k]) => k)).not.toEqual(expect.arrayContaining(["Weights"]));
});

test("back to the sets opens the set selection, keeping the answers", () => {
  const calls = runHandler("backToSets", {});
  expect(calls).toContainEqual(["Step", "select"]);
  expect(calls.map(([k]) => k)).not.toEqual(expect.arrayContaining(["VoterAnswers", "Weights", "SelectedSetIds", "Constituency"]));
});

function stepJsx(step) {
  const start = VOTER.indexOf(`if (step === "${step}") {`);
  const next = VOTER.indexOf("\n  if (step === ", start + 1);
  const results = VOTER.lastIndexOf("\n  return (");
  return VOTER.slice(start, next > 0 && next < results ? next : results);
}

test("the weight step links back to the questions and the sets", () => {
  const weight = stepJsx("weight");
  expect(weight).toMatch(/onClick=\{backToQuestions\}[^>]*>\{t\.voterBackToQuestions\}/);
  expect(weight).toMatch(/onClick=\{backToSets\}[^>]*>\{t\.voterBackToSets\}/);
});

test("the set selection offers to continue once everything is answered, saved or not", () => {
  const select = stepJsx("select");
  // Not gated on hasSaved (consent): a voter who declined storage and came
  // back from the weight step has every answer in state.
  expect(select).toMatch(/\{allAnswered \? \(/);
  expect(select).not.toMatch(/hasSaved && allAnswered/);
});

test("both labels are translated", async () => {
  const { default: translations } = await import("../../vaalikone-frontend/src/translations.js");
  for (const lang of Object.keys(translations)) {
    expect(translations[lang].voterBackToQuestions).toEqual(expect.any(String));
    expect(translations[lang].voterBackToSets).toEqual(expect.any(String));
  }
});
