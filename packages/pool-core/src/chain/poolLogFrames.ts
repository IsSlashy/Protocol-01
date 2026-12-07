/**
 * Audit 2026-12-04, W-2: which "Program data:" lines of a transaction's logs the pool program itself wrote.
 *
 * A transaction's log is one list for every program it runs. A line "Program data: <base64 fields>" says nothing
 * about its author. Anyone can send a transaction that names a pool account and runs a program of their own that
 * logs the bytes of a pool event (a P1V2VJS with a nullifier read from a staged proof, a P1V2DEP, a checkpoint), so a
 * reader that takes every data line would hand a forged event to the wallet.
 *
 * The runtime does mark the author: "Program <id> invoke [depth]" opens a frame and "Program <id> success" or
 * "Program <id> failed: ..." closes it. Only data lines written while the pool program's frame is the innermost open
 * one are the pool's. The program id of a frame line is matched as base58 text, so a "Program log: ..." line a
 * program prints with a text of its choice is never read as a frame line: its second word is "log:", not an id.
 *
 * Fails closed: the first line that breaks the frame structure (a depth that does not follow, a close that does not
 * match the innermost frame) or the runtime's "Log truncated" line ends the read, and what was collected up to there
 * under a consistent structure is returned. Nothing after it is trusted.
 *
 * NOT WIRED YET: chain/poolChain.ts `eventsOf` (both runtimes) still takes every data line. Switching it changes
 * what two existing test files feed as logs (bare data lines without frames), which needs the founder's go.
 */
const ENTER = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]$/;
const LEAVE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (?:success|failed: .*)$/;
const DATA = /^Program data: (.+)$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

function fromBase64(f: string): Uint8Array | null {
  if (!B64.test(f) || f.length % 4 !== 0) return null;
  try {
    return Uint8Array.from(atob(f), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The fields of the data lines `program` (base58) wrote, in log order. */
export function poolDataFields(lines: readonly string[], program: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  const stack: string[] = [];
  for (const line of lines) {
    if (line === 'Log truncated') break;
    const enter = ENTER.exec(line);
    if (enter) {
      if (Number(enter[2]) !== stack.length + 1) break;
      stack.push(enter[1]);
      continue;
    }
    const leave = LEAVE.exec(line);
    if (leave) {
      if (stack.pop() !== leave[1]) break;
      continue;
    }
    if (stack.length === 0 || stack[stack.length - 1] !== program) continue;
    const m = DATA.exec(line);
    if (!m) continue;
    const fields = m[1].split(' ').map(fromBase64);
    // one unreadable field makes the whole line not the runtime's encoding: skip the line, keep reading
    if (fields.some((f) => f === null)) continue;
    for (const f of fields) out.push(f as Uint8Array);
  }
  return out;
}
