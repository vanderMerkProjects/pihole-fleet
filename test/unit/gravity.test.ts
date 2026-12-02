import { describe, expect, it } from 'vitest';
import { GravityFailedError, readGravityOutput } from '../../src/server/pihole/gravity.js';

const streamed = (...chunks: string[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    })
  );

describe('gravity output', () => {
  it('passes the lines on and succeeds when gravity finishes', async () => {
    const lines: string[] = [];
    await readGravityOutput(streamed('  [i] Neutrino emissions detected\r\n  [✓] Do', 'ne\n'), (l) => lines.push(l));
    expect(lines).toEqual(['  [i] Neutrino emissions detected', '  [✓] Done']);
  });

  it('fails when Pi-hole reports a failure inside the 200 stream, even split across chunks', async () => {
    await expect(readGravityOutput(streamed('  [✗] Unable to build gravity\nGravity fa', 'iled\n'))).rejects.toBeInstanceOf(
      GravityFailedError
    );
    await expect(readGravityOutput(streamed('Gravity failed'))).rejects.toBeInstanceOf(GravityFailedError);
  });

  it('does not mistake a failed list download for a failed run', async () => {
    await expect(readGravityOutput(streamed('  [✗] Status: Download failed\n  [✓] Done\n'))).resolves.toBeUndefined();
  });
});
