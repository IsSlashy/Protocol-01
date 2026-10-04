/**
 * HTTP handlers of our relayer and our mirror (Node only; the Next.js routes
 * apps/web/app/api/v2/relay and /mirror call these). Principal goal (c): the
 * client IP reaches only the relayer's in-memory limiter of the current window;
 * nothing here logs or stores it. The mirror answers only by epoch number.
 */
import type { Relayer } from '../relayer/index.js';
import type { Mirror } from '../mirror/index.js';

export interface HttpReply { status: number; body: Uint8Array | string; contentType: string }

const bin = (b: Uint8Array): HttpReply => ({ status: 200, body: b, contentType: 'application/octet-stream' });
const err = (status: number, m: string): HttpReply => ({ status, body: JSON.stringify({ error: m }), contentType: 'application/json' });

export async function handleRelay(relayer: Relayer, submitterKey: Uint8Array, req: { method: string; ip: string; body?: Uint8Array }): Promise<HttpReply> {
  if (req.method === 'GET') return bin(submitterKey);
  if (req.method !== 'POST') return err(405, 'method');
  // every POST, whatever its body, gets the same fixed-size acknowledgment after the same delay
  return bin(await relayer.submit(req.ip, req.body ?? new Uint8Array()));
}

export async function handleMirror(mirror: Mirror, query: URLSearchParams): Promise<HttpReply> {
  if (query.get('last') !== null) {
    return { status: 200, body: JSON.stringify({ epoch: (await mirror.lastCompletedEpoch()).toString() }), contentType: 'application/json' };
  }
  const e = query.get('epoch');
  if (e === null || !/^\d{1,19}$/.test(e)) return err(400, 'epoch');
  try {
    return bin(await mirror.window(BigInt(e)));
  } catch {
    return err(404, 'epoch not completed');
  }
}
