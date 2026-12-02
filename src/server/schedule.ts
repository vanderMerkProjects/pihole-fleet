// Shared checks for job and backup schedules.

import { Cron } from 'croner';

// Node timers hold at most 2^31-1 ms (~24.8 days); a longer delay overflows
// and the timer fires immediately, over and over.
export const MAX_INTERVAL_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

// Returns why a cron schedule can't be used, or null when it is fine.
export function validateCron(expression: string, timezone?: string): string | null {
  if (timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      return `unknown time zone "${timezone}"`;
    }
  }
  let cron: Cron;
  try {
    cron = new Cron(expression, { timezone, paused: true });
  } catch (err) {
    return `invalid cron expression "${expression}": ${err instanceof Error ? err.message : String(err)}`;
  }
  try {
    return cron.nextRun() ? null : `cron expression "${expression}" never runs`;
  } catch (err) {
    return `cron expression "${expression}" can't be scheduled: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    cron.stop();
  }
}
