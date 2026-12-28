// Milliseconds since a Date.now() stamp, for "was that only just now?" questions:
// a retry pause, a minimum gap, an answer still worth reusing. A stamp from the
// future means the computer's clock was set back, and then nobody knows how long
// ago it was: it counts as long ago, or the pause would last as long as the step.
export function ElapsedSince(At: number): number {
  const Elapsed = Date.now() - At;
  return Elapsed < 0 ? Infinity : Elapsed;
}
