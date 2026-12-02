// Reading the output of a gravity update (POST /api/action/gravity).
//
// Pi-hole answers 200 and streams gravity's output. When the gravity process
// fails after it has started, the status can't change any more, so FTL ends
// the stream with the line "Gravity failed" instead.

import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

const ESC = String.fromCharCode(27);
const FAILED_LINE = 'Gravity failed';

// Removes ANSI escape sequences (ESC [ params letter) and carriage returns
// from gravity output, without a control-character regex.
export function stripAnsi(line: string): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (ch === ESC && line.charAt(i + 1) === '[') {
      i += 2;
      while (i < line.length && !/[A-Za-z]/.test(line.charAt(i))) i++;
      continue;
    }
    if (ch !== '\r') out += ch;
  }
  return out;
}

// Pi-hole reported inside the stream that the gravity update failed.
export class GravityFailedError extends Error {
  constructor() {
    super('Pi-hole reported that the gravity update failed (see its gravity output)');
  }
}

// Reads the streamed output to the end, passing each non-empty line (ANSI
// codes removed) to `onLine`. Throws GravityFailedError when Pi-hole reports
// a failure in the stream; a broken stream throws its own error.
export async function readGravityOutput(res: Response, onLine?: (line: string) => void): Promise<void> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let failed = false;
  let buf = '';
  // Passes a line on; true when it is the failure report.
  const take = (raw: string): boolean => {
    const line = stripAnsi(raw).trimEnd();
    if (!line) return false;
    onLine?.(line);
    return line.trim() === FAILED_LINE;
  };
  for await (const chunk of Readable.fromWeb(res.body as NodeReadableStream)) {
    buf += decoder.decode(chunk as Uint8Array, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) failed = take(line) || failed;
  }
  failed = take(buf + decoder.decode()) || failed;
  if (failed) throw new GravityFailedError();
}
