// Weight used for a question the voter didn't weight. The weighting UI shows
// "somewhat important" (1) as selected until the voter picks something else and
// sends only the weights the voter clicked, so a missing weight means 1.
const DEFAULT_WEIGHT = 1;

function weightFor(weights, qId) {
  return weights[qId] === undefined ? DEFAULT_WEIGHT : parseInt(weights[qId], 10);
}

/**
 * Scores one candidate against the voter on a scale from −100 to +100.
 *
 * Each question the voter answered gives an agreement from +1 (same answer)
 * through 0 (two steps apart) to −1 (opposite ends of the scale), times the
 * voter's weight factor. A question the candidate skipped gives 0, "no
 * information", but still counts toward the total, so a few agreeing answers
 * can't reach +100 (#3) and an unanswered question pulls the score toward 0
 * rather than counting as full disagreement (#259).
 *
 * @param answers          { [questionId]: voter value 0-4 }
 * @param weights          { [questionId]: weight 0-3 }, missing → DEFAULT_WEIGHT
 * @param questionIds      the voter's questions to score on
 * @param candidateAnswers { [questionId]: { value } }
 * @returns { match: −100…100, answeredCount: questions both answered }
 */
function scoreCandidate(answers, weights, questionIds, candidateAnswers) {
  let totalWeight = 0;
  let weightedScore = 0;
  let answeredCount = 0;

  for (const qId of questionIds) {
    const voterValue = parseInt(answers[qId], 10);
    if (isNaN(voterValue)) continue;

    const w = weightFor(weights, qId) + 1; // weight 0 → factor 1; weight 3 → factor 4
    totalWeight += w;
    if (!candidateAnswers[qId]) continue;

    const diff = Math.abs(voterValue - candidateAnswers[qId].value);
    const agreement = 1 - diff / 2;

    weightedScore += agreement * w;
    answeredCount++;
  }

  // Multiply before dividing: weightedScore is a multiple of 0.5, so
  // weightedScore * 100 is an exact integer and an exact half stays exact
  // ((11.5 / 20) * 100 would be 57.49999999999999).
  const match = totalWeight > 0 ? roundSymmetric((weightedScore * 100) / totalWeight) : 0;
  return { match, answeredCount };
}

// Rounds half away from zero, so mirror-image answers get mirror-image scores
// (Math.round takes 12.5 to 13 but −12.5 to −12), and never returns −0.
function roundSymmetric(x) {
  return Math.sign(x) * Math.round(Math.abs(x)) + 0;
}

// Sort order for match results: best match first, then the candidate who
// answered more of the voter's questions, then by name (and id, for namesakes)
// so equal results always come out in the same order. Ranking uses the rounded
// match the voter sees, so two candidates shown with the same score are
// ordered by coverage rather than by a difference the voter can't see.
function compareResults(a, b) {
  return b.match - a.match
    || b.answeredCount - a.answeredCount
    || a.name.localeCompare(b.name, "fi")
    || a.id.localeCompare(b.id);
}

module.exports = { DEFAULT_WEIGHT, weightFor, scoreCandidate, compareResults };
