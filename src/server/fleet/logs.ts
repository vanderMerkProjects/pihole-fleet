// Following a Pi-hole log file. Pi-hole keeps the newest lines of each log in
// a ring buffer and numbers them; `nextID` asks for the lines after a number.
// It answers a number it hasn't reached yet with no lines, so after FTL
// restarts (new buffer, numbering from 0) an old cursor would wait silently
// until the new numbers caught up and then skip everything before. A new
// process id, or a nextID lower than the cursor, therefore starts the tail
// over from the new buffer.

import type { LogCursor, LogTail, PiLog } from '../../shared/types.js';

export async function tailLog(read: (nextID?: number) => Promise<PiLog>, cursor: LogCursor | null): Promise<LogTail> {
  if (!cursor) return tailOf(await read(), false, 0);
  const answer = await read(cursor.nextID);
  const newProcess = cursor.pid !== null && answer.pid !== null && answer.pid !== cursor.pid;
  if (newProcess || answer.nextID < cursor.nextID) return tailOf(await read(), true, 0);
  // Lines between the cursor and the first one returned had already left the buffer.
  const skipped = Math.max(0, answer.nextID - answer.lines.length - cursor.nextID);
  // An answer without a process id keeps the known one, so a later restart is still noticed.
  return tailOf({ ...answer, pid: answer.pid ?? cursor.pid }, false, skipped);
}

function tailOf(answer: PiLog, restarted: boolean, skipped: number): LogTail {
  return {
    lines: answer.lines,
    cursor: { nextID: answer.nextID, pid: answer.pid },
    file: answer.file,
    restarted,
    skipped,
  };
}
