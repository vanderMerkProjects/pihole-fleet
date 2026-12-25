import type { SyncJob } from './types.js';

// What a job's settings part still needs before it can copy anything, or null.
// A teleporter job ignores that part, which the form may have left on.
export function settingsPartProblem(job: Pick<SyncJob, 'mode' | 'source' | 'settings'>): { field: 'source' | 'include'; message: string } | null {
  if (job.mode === 'teleporter' || !job.settings.enabled) return null;
  if (!job.settings.source && (job.mode === 'two-way' || !job.source)) {
    return { field: 'source', message: 'Choose the instance to copy settings from.' };
  }
  if (!job.settings.include.length) {
    return { field: 'include', message: 'Add at least one setting to copy, such as dns.upstreams or dns.*, or turn off copying settings.' };
  }
  return null;
}
