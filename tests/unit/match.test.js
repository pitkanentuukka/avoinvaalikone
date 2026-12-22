const { scoreCandidate, compareResults } = require("../../src/match");

const Q1 = "550e8400-e29b-41d4-a716-446655440001";
const Q2 = "550e8400-e29b-41d4-a716-446655440002";
const Q3 = "550e8400-e29b-41d4-a716-446655440003";
const ALL = [Q1, Q2, Q3];

// ─── scoreCandidate ────────────────────────────────────────────────────────────

describe("scoreCandidate", () => {
  test("identical answers on every question → +100", () => {
    const answers = { [Q1]: 4, [Q2]: 2, [Q3]: 0 };
    const cAnswers = { [Q1]: { value: 4 }, [Q2]: { value: 2 }, [Q3]: { value: 0 } };
    expect(scoreCandidate(answers, {}, ALL, cAnswers)).toEqual({ match: 100, answeredCount: 3 });
  });

  test("opposite answers on every question → −100", () => {
    const answers = { [Q1]: 0, [Q2]: 4, [Q3]: 0 };
    const cAnswers = { [Q1]: { value: 4 }, [Q2]: { value: 0 }, [Q3]: { value: 4 } };
    expect(scoreCandidate(answers, {}, ALL, cAnswers)).toEqual({ match: -100, answeredCount: 3 });
  });

  test("answers two steps apart → 0", () => {
    const answers = { [Q1]: 0, [Q2]: 4, [Q3]: 1 };
    const cAnswers = { [Q1]: { value: 2 }, [Q2]: { value: 2 }, [Q3]: { value: 3 } };
    expect(scoreCandidate(answers, {}, ALL, cAnswers)).toEqual({ match: 0, answeredCount: 3 });
  });

  test("one step apart → +50, three steps apart → −50", () => {
    expect(scoreCandidate({ [Q1]: 1 }, {}, [Q1], { [Q1]: { value: 2 } }).match).toBe(50);
    expect(scoreCandidate({ [Q1]: 1 }, {}, [Q1], { [Q1]: { value: 4 } }).match).toBe(-50);
  });

  // Issue #259: a skipped question pulls the score toward 0 ("no information")
  // instead of counting as full disagreement.
  test("a candidate who answered nothing scores 0", () => {
    const answers = { [Q1]: 0, [Q2]: 4, [Q3]: 2 };
    expect(scoreCandidate(answers, {}, ALL, {})).toEqual({ match: 0, answeredCount: 0 });
  });

  test("a skipped question counts the same as an answer two steps away", () => {
    const answers = { [Q1]: 0, [Q2]: 0, [Q3]: 4 };
    const skipped = scoreCandidate(answers, {}, ALL, { [Q1]: { value: 0 }, [Q3]: { value: 0 } });
    const neutral = scoreCandidate(answers, {}, ALL, {
      [Q1]: { value: 0 }, [Q2]: { value: 2 }, [Q3]: { value: 0 },
    });
    // (+1 + 0 − 1) / 3 = 0 either way
    expect(skipped.match).toBe(0);
    expect(neutral.match).toBe(skipped.match);
  });

  test("skipping a question the candidate disagrees on scores higher than answering it", () => {
    const answers = { [Q1]: 0, [Q2]: 0 };
    const skipped = scoreCandidate(answers, {}, [Q1, Q2], { [Q1]: { value: 0 } });
    const opposed = scoreCandidate(answers, {}, [Q1, Q2], { [Q1]: { value: 0 }, [Q2]: { value: 4 } });
    expect(skipped.match).toBe(50); // (+1 + 0) / 2
    expect(opposed.match).toBe(0); // (+1 − 1) / 2
  });

  // Issue #3: averaging only over overlapping questions let a candidate who
  // answered a single question (and agreed) score 100% and top the ranking.
  // A skipped question still counts toward the total, so it dilutes agreement.
  test("a skipped question still counts toward the total", () => {
    const answers = { [Q1]: 2, [Q2]: 2, [Q3]: 2 };
    const cAnswers = { [Q1]: { value: 2 } };
    // (+1 + 0 + 0) / 3 → 33
    expect(scoreCandidate(answers, {}, ALL, cAnswers)).toEqual({ match: 33, answeredCount: 1 });
  });

  test("a skipped question still carries the voter's weight", () => {
    const answers = { [Q1]: 2, [Q2]: 0 };
    const weights = { [Q1]: 0, [Q2]: 3 }; // factors 1 and 4
    // Candidate agrees on Q1 but skipped the question the voter cares most about:
    // (+1·1 + 0·4) / (1 + 4) = 20
    expect(scoreCandidate(answers, weights, [Q1, Q2], { [Q1]: { value: 2 } }))
      .toEqual({ match: 20, answeredCount: 1 });
  });

  test("full coverage at +83 beats one agreeing answer out of three", () => {
    const answers = { [Q1]: 2, [Q2]: 2, [Q3]: 2 };
    const few = scoreCandidate(answers, {}, ALL, { [Q1]: { value: 2 } });
    const all = scoreCandidate(answers, {}, ALL, {
      [Q1]: { value: 2 }, [Q2]: { value: 2 }, [Q3]: { value: 3 },
    });
    expect(all.match).toBe(83); // (+1 + 1 + 0.5) / 3
    expect(all.match).toBeGreaterThan(few.match);
  });

  // Math.round rounds −12.5 to −12 but 12.5 to 13, so mirror-image answers
  // would not get mirror-image scores.
  test("rounding is symmetric around 0", () => {
    const answers = { [Q1]: 2, [Q2]: 2 };
    const weights = { [Q1]: 0, [Q2]: 2 }; // factors 1 and 3, Q2 skipped
    // (±0.5·1 + 0·3) / 4 = ±12.5
    expect(scoreCandidate(answers, weights, [Q1, Q2], { [Q1]: { value: 3 } }).match).toBe(13);
    expect(scoreCandidate({ [Q1]: 1, [Q2]: 2 }, weights, [Q1, Q2], { [Q1]: { value: 4 } }).match).toBe(-13);
  });

  // (11.5 / 20) * 100 is 57.49999999999999 in floating point; dividing after
  // multiplying keeps the exact half.
  test("an exact half rounds away from zero despite floating point", () => {
    const ids = ["h1", "h2", "h3", "h4", "l1", "l2", "l3", "l4"];
    const weights = { h1: 3, h2: 3, h3: 3, h4: 3, l1: 0, l2: 0, l3: 0, l4: 0 }; // factors 4 and 1
    const answers = { h1: 2, h2: 2, h3: 2, h4: 2, l1: 0, l2: 0, l3: 0, l4: 0 };
    // +1·4 ×3, 0·4 (two steps), −0.5·1 (three steps), 0·1 ×3 → 11.5 / 20 = +57.5
    const cAnswers = {
      h1: { value: 2 }, h2: { value: 2 }, h3: { value: 2 }, h4: { value: 0 },
      l1: { value: 3 }, l2: { value: 2 }, l3: { value: 2 }, l4: { value: 2 },
    };
    expect(scoreCandidate(answers, weights, ids, cAnswers).match).toBe(58);
  });

  test("a score that rounds to zero from below is 0, not −0", () => {
    // One answer three steps away (−0.5) among 101 questions → −0.495
    const ids = Array.from({ length: 101 }, (_, i) => `q${i}`);
    const answers = Object.fromEntries(ids.map((id) => [id, 0]));
    const { match } = scoreCandidate(answers, {}, ids, { q0: { value: 3 } });
    expect(Object.is(match, 0)).toBe(true);
  });

  test("a question without a usable voter value is left out entirely", () => {
    const answers = { [Q1]: 2, [Q2]: "x" };
    expect(scoreCandidate(answers, {}, [Q1, Q2], { [Q1]: { value: 2 } }))
      .toEqual({ match: 100, answeredCount: 1 });
  });
});

// ─── compareResults ────────────────────────────────────────────────────────────

describe("compareResults", () => {
  const sorted = (results) => [...results].sort(compareResults).map((r) => r.name);

  test("higher match first", () => {
    expect(sorted([
      { name: "A", match: 50, answeredCount: 3 },
      { name: "B", match: 80, answeredCount: 1 },
    ])).toEqual(["B", "A"]);
  });

  test("negative scores rank below 0, closest to 0 first", () => {
    expect(sorted([
      { name: "A", match: -60, answeredCount: 3 },
      { name: "B", match: 0, answeredCount: 0 },
      { name: "C", match: -10, answeredCount: 3 },
    ])).toEqual(["B", "C", "A"]);
  });

  test("equal match → the candidate who answered more questions first", () => {
    expect(sorted([
      { name: "A", match: 50, answeredCount: 1 },
      { name: "B", match: 50, answeredCount: 3 },
    ])).toEqual(["B", "A"]);
  });

  test("equal match and answeredCount → alphabetical by name (Finnish collation)", () => {
    expect(sorted([
      { name: "Östman", match: 50, answeredCount: 2 },
      { name: "Aalto", match: 50, answeredCount: 2 },
      { name: "Wahlroos", match: 50, answeredCount: 2 },
    ])).toEqual(["Aalto", "Wahlroos", "Östman"]);
  });

  test("namesakes with equal match and answeredCount → ordered by id", () => {
    const results = [
      { id: "b", name: "Matti Virtanen", match: 50, answeredCount: 2 },
      { id: "a", name: "Matti Virtanen", match: 50, answeredCount: 2 },
    ];
    expect([...results].sort(compareResults).map((r) => r.id)).toEqual(["a", "b"]);
  });
});
