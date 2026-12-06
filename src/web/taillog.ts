import type { LogTail } from '../shared/types.js';

// A line on the Tail log files page. Keys are counted here, not taken from
// Pi-hole's line numbers, which start over when FTL restarts.
export interface ShownLine {
  key: number;
  timestamp: number;
  message: string;
  prio: string | null;
  // A note from this page (FTL restarted, lines missed), not a log line.
  note?: true;
}

export interface TailView {
  lines: ShownLine[];
  nextKey: number;
}

export const EMPTY_TAIL: TailView = { lines: [], nextKey: 0 };

// The page keeps at most this many lines; older ones scroll out.
export const MAX_LINES = 5000;

// Adds a tail answer's lines to the view, with a note where the log started
// over or lines were missed, and drops the oldest lines beyond `max`.
export function appendTail(view: TailView, tail: LogTail, max = MAX_LINES): TailView {
  let key = view.nextKey;
  const added: ShownLine[] = [];
  const note = (message: string) => {
    added.push({ key: key++, timestamp: tail.lines[0]?.timestamp ?? 0, message, prio: null, note: true });
  };
  if (tail.restarted) note('FTL restarted; the log starts over.');
  if (tail.skipped > 0) {
    note(`${String(tail.skipped)} line${tail.skipped === 1 ? '' : 's'} left Pi-hole’s buffer before they could be read.`);
  }
  for (const l of tail.lines) added.push({ key: key++, timestamp: l.timestamp, message: l.message, prio: l.prio });
  if (!added.length) return view;
  const lines = [...view.lines, ...added];
  return { lines: lines.length > max ? lines.slice(lines.length - max) : lines, nextKey: key };
}

// Colours for FTL's priorities; anything else is shown plain.
const PRIO_CLASS = new Map([
  ['EMERG', 'bad'],
  ['ALERT', 'bad'],
  ['CRIT', 'bad'],
  ['ERR', 'bad'],
  ['ERROR', 'bad'],
  ['WARNING', 'warn'],
  ['WARN', 'warn'],
  ['DEBUG', 'debug'],
]);

export function prioClass(prio: string | null): string {
  return (prio && PRIO_CLASS.get(prio.toUpperCase())) ?? '';
}
