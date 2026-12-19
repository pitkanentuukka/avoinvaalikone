// Display helpers for match scores, which run from −100 (opposite answers on
// every question) to +100 (the same answers); 0 means no information or as
// much agreement as disagreement (#259). Kept free of Vite-only syntax so the
// unit tests can import it under Node.

// "+60", "−40" (typographic minus) or "0".
export function formatMatch(score) {
  if (score > 0) return `+${score}`;
  if (score < 0) return `−${-score}`;
  return "0";
}

// Colour band for a score: "good", "mixed" or "poor".
export function matchTone(score) {
  if (score >= 50) return "good";
  if (score >= 0) return "mixed";
  return "poor";
}

// Where the filled part of a bar centred on zero sits, as percentages of the
// bar's width: it grows right from the middle for a positive score, left for a
// negative one.
export function scoreBarSegment(score) {
  const clamped = Math.max(-100, Math.min(100, score));
  const width = Math.abs(clamped) / 2;
  return { left: clamped < 0 ? 50 - width : 50, width };
}
