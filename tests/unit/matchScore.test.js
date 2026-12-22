// Loaded with import() like apiClient.test.js: the frontend is an ES module package.
let formatMatch, matchTone, scoreBarSegment;
beforeAll(async () => {
  ({ formatMatch, matchTone, scoreBarSegment } = await import("../../vaalikone-frontend/src/matchScore.js"));
});

// Issue #259: match scores run from −100 to +100, with 0 meaning no information
// (or as much agreement as disagreement).
describe("formatMatch", () => {
  test("positive scores carry a plus sign", () => {
    expect(formatMatch(60)).toBe("+60");
    expect(formatMatch(100)).toBe("+100");
  });

  test("negative scores use a typographic minus sign", () => {
    expect(formatMatch(-40)).toBe("−40");
  });

  test("zero has no sign, even as −0", () => {
    expect(formatMatch(0)).toBe("0");
    expect(formatMatch(-0)).toBe("0");
  });
});

describe("matchTone", () => {
  test("+50 and above is good", () => {
    expect(matchTone(50)).toBe("good");
    expect(matchTone(100)).toBe("good");
  });

  test("0 up to +49 is mixed", () => {
    expect(matchTone(0)).toBe("mixed");
    expect(matchTone(49)).toBe("mixed");
  });

  test("below 0 is poor", () => {
    expect(matchTone(-1)).toBe("poor");
    expect(matchTone(-100)).toBe("poor");
  });
});

// The bar grows from the middle: right for agreement, left for disagreement.
describe("scoreBarSegment", () => {
  test("a positive score fills from the middle to the right", () => {
    expect(scoreBarSegment(60)).toEqual({ left: 50, width: 30 });
    expect(scoreBarSegment(100)).toEqual({ left: 50, width: 50 });
  });

  test("a negative score fills from the middle to the left", () => {
    expect(scoreBarSegment(-40)).toEqual({ left: 30, width: 20 });
    expect(scoreBarSegment(-100)).toEqual({ left: 0, width: 50 });
  });

  test("zero is an empty segment at the middle", () => {
    expect(scoreBarSegment(0)).toEqual({ left: 50, width: 0 });
  });

  test("out-of-range scores are clamped to the bar", () => {
    expect(scoreBarSegment(150)).toEqual({ left: 50, width: 50 });
    expect(scoreBarSegment(-150)).toEqual({ left: 0, width: 50 });
  });
});
