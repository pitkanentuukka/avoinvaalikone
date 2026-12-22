// Issue #186: error banners weren't announced (no role="alert"), and a step
// change in the voter view left focus on a button that no longer existed, so
// a screen reader user heard nothing when, say, the match failed. Banners
// are now alerts, the loading state a status, and each voter step's heading
// takes focus when the step appears.
const fs = require("fs");
const path = require("path");
const { loadFrontend } = require("../helpers/frontendBundle");

let ui, h;
beforeAll(async () => {
  ui = await loadFrontend(`
    export * from "./App.jsx";
    export { renderToStaticMarkup } from "react-dom/server";
    export { createElement } from "react";
  `);
  h = ui.createElement;
}, 30_000);

const render = (element) => ui.renderToStaticMarkup(element);
const SOURCE = fs.readFileSync(path.join(__dirname, "../../vaalikone-frontend/src/App.jsx"), "utf8");

test("an error banner's message is an alert, its retry button outside it", () => {
  const html = render(h(ui.ErrorBanner, { message: "Verkkovirhe", onRetry: () => {} }));
  expect(html).toMatch(/<span role="alert">Verkkovirhe<\/span>/);
  expect(html.match(/role="alert"/g)).toHaveLength(1);
  expect(html).toMatch(/<\/span><button/);
});

test("the loading state is a status", () => {
  expect(render(h(ui.LoadingState, { text: "Lasketaan" }))).toMatch(/^<div[^>]*\srole="status"/);
});

test("a step heading can take focus without joining the tab order", () => {
  const html = render(h(ui.StepHeading, null, "Otsikko"));
  expect(html).toMatch(/^<h2[^>]*\stabindex="-1"[^>]*>Otsikko<\/h2>$/);
  expect(render(h(ui.StepHeading, { as: "p" }, "Väite"))).toMatch(/^<p[^>]*\stabindex="-1"/);
});

test("a step heading focuses itself when it appears", () => {
  const start = SOURCE.indexOf("function StepHeading(");
  const body = SOURCE.slice(start, SOURCE.indexOf("\n}\n", start));
  expect(body).toMatch(/useEffect\(\(\) => \{[^}]*\.focus\(/);
  expect(body).toMatch(/\}, \[\]\);/);
});

describe("every voter step announces itself", () => {
  const voter = SOURCE.slice(SOURCE.indexOf("function VoterView("), SOURCE.indexOf("\nfunction ", SOURCE.indexOf("function VoterView(") + 1));
  // The JSX each step returns: from its `if (step === …)` (or the final
  // results return) to the next step.
  const steps = {};
  const marks = [...voter.matchAll(/if \(step === "([\w-]+)"\) \{/g)];
  marks.forEach((m, i) => {
    steps[m[1]] = voter.slice(m.index, marks[i + 1]?.index ?? voter.lastIndexOf("\n  return ("));
  });
  steps.results = voter.slice(voter.lastIndexOf("\n  return ("));

  test("the steps are found", () => {
    expect(Object.keys(steps)).toEqual(expect.arrayContaining(["load-failed", "match-failed", "consent", "select", "answer", "weight", "results"]));
  });

  // Every step but the answer step (below), so a new one can't slip past.
  const headed = () => Object.keys(steps).filter((step) => step !== "answer");

  test("every step with a heading uses StepHeading", () => {
    for (const step of headed()) {
      expect({ step, heading: /<StepHeading\b/.test(steps[step]) }).toEqual({ step, heading: true });
      expect({ step, h2: /<h2\b/.test(steps[step]) }).toEqual({ step, h2: false });
    }
  });

  // Review round 1: StepHeading focuses when it mounts, and steps sharing a
  // root layout (a div, then the heading) were reconciled into one another,
  // so the heading was reused and focus stayed on <body> (consent → select,
  // back to weighting, start over, continue to results). Each step's root
  // carries a key of its own, so every step mounts afresh.
  test("each step's root element has a key of its own", () => {
    const keys = Object.entries(steps).map(([step, jsx]) => {
      const root = jsx.slice(jsx.indexOf("return (")).match(/return \(\s*<(\w+)([^>]*)>/);
      return [step, root?.[2].match(/\bkey="([\w-]+)"/)?.[1]];
    });
    for (const [step, key] of keys) expect({ step, key }).toEqual({ step, key: step });
  });

  // The answer step has no heading of its own: each question's statement
  // takes focus, so the next question is read out instead of focus staying
  // on the answer button that was pressed.
  test("answer: each question's statement takes focus", () => {
    expect(steps.answer).toMatch(/<StepHeading as="p" key=\{q\.id\}/);
  });
});
