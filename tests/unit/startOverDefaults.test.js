const fs = require("fs");
const path = require("path");

// Issue #188: "Aloita alusta" reset the answers, weights and constituency but
// not the research opt-out or the selected sets, so on a shared computer the
// next voter started from the previous voter's choices. Start over now
// returns every choice to the defaults: included in research, all sets
// selected.

const SOURCE = fs.readFileSync(path.join(__dirname, "../../vaalikone-frontend/src/App.jsx"), "utf8");
const vs = SOURCE.indexOf("function VoterView(");
const VOTER = SOURCE.slice(vs, SOURCE.indexOf("\nfunction ", vs + 1));

function startOver({ approvedSets }) {
  const start = VOTER.indexOf("function startOver()");
  if (start < 0) throw new Error("startOver not found");
  const end = VOTER.indexOf("\n  }\n", start) + "\n  }".length;
  const state = { cleared: false };
  const keys = ["Step", "VoterAnswers", "Weights", "Constituency", "ExpandedCandidate", "Results", "CandidateDetails", "IncludeInResearch", "SelectedSetIds", "CurrentQ", "Error", "ProfileCandidate"];
  const deps = {
    approvedSets,
    clearSavedAnswers: () => { state.cleared = true; },
    ...Object.fromEntries(keys.map((k) => [`set${k}`, (v) => { state[k] = v; }])),
  };
  new Function(...Object.keys(deps), `${VOTER.slice(start, end)}\nstartOver();`)(...Object.values(deps));
  return state;
}

const SETS = [{ id: "s1" }, { id: "s2" }, { id: "s3" }];

test("start over includes the next voter in research again", () => {
  expect(startOver({ approvedSets: SETS }).IncludeInResearch).toBe(true);
});

test("start over selects every set again", () => {
  const state = startOver({ approvedSets: SETS });
  expect(state.SelectedSetIds).toEqual(new Set(["s1", "s2", "s3"]));
});

// Review round 1: an open candidate profile (the modal doesn't trap focus,
// so its page's buttons stay reachable) would pop up again for the next
// voter once they reach results.
test("start over closes the candidate profile and resets the quiz position", () => {
  const state = startOver({ approvedSets: SETS });
  expect(state).toMatchObject({ ProfileCandidate: null, CurrentQ: 0, Error: null });
});

test("start over still clears the answers, weights, constituency and results", () => {
  const state = startOver({ approvedSets: SETS });
  expect(state).toMatchObject({
    cleared: true,
    Step: "select",
    VoterAnswers: {},
    Weights: {},
    Constituency: "",
    ExpandedCandidate: null,
    Results: [],
    CandidateDetails: {},
  });
});

test("the results' start-over button uses it", () => {
  expect(VOTER).toMatch(/<Button variant="ghost" onClick=\{startOver\}>\{t\.voterStartOver\}<\/Button>/);
});
