/**
 * The read cadence of a submitted shutdown job.
 *
 * State observation uses the SSE stream, not this timer. A hidden tab reads a
 * pending shutdown job more slowly.
 */

export function pollDelayMs(activeJobs: boolean, hidden: boolean): number {
  if (hidden) return activeJobs ? 2000 : 4000;
  return activeJobs ? 500 : 1000;
}
