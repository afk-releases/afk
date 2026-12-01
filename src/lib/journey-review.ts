import type { JourneyStepMark } from "./domain/journeys";

/**
 * What each step of a journey's new recording is against the recording last
 * accepted (AFK-1862, board *Inbox: a changed journey to accept*): as it was,
 * changed, or added. Steps are the test's own named steps, so they are
 * matched by title, in order (their longest common run). Between two steps
 * that match, a new step standing where an old one went is *changed*, and
 * any beyond the old ones there is *added*. Nothing accepted yet marks
 * nothing, since there is nothing to have changed since.
 */
export function stepMarks(steps: readonly string[], accepted: readonly string[] | null): JourneyStepMark[] {
  if (accepted === null) return steps.map(() => null);
  const n = steps.length;
  const m = accepted.length;
  // lcs[i][j]: the longest common run of steps[i..] and accepted[j..].
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = steps[i] === accepted[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const marks: JourneyStepMark[] = new Array(n).fill(null);
  let i = 0;
  let j = 0;
  let gone = 0;
  let fresh: number[] = [];
  const settle = () => {
    fresh.forEach((at, k) => (marks[at] = k < gone ? "changed" : "added"));
    fresh = [];
    gone = 0;
  };
  while (i < n || j < m) {
    if (i < n && j < m && steps[i] === accepted[j]) {
      settle();
      i++;
      j++;
    } else if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) {
      gone++;
      j++;
    } else {
      fresh.push(i);
      i++;
    }
  }
  settle();
  return marks;
}
