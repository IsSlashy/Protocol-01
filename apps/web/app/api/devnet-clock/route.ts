import { appendFile } from "node:fs/promises";
import { join } from "node:path";

const names = new Set(["phantom.request", "phantom.signed", "deposit.confirmed", "depositConfirmed",
  "proofStarted", "proofComputed", "transactionSent", "confirmed", "noteReady", "failed", "balance.rendered",
  "send.click", "schedule.click"]);

export async function POST(request: Request) {
  const dir = process.env.STYX_DEVNET_CLOCK_DIR;
  if (process.env.NEXT_PUBLIC_STYX_TRIAL_CLOCK !== "1" || process.env.NODE_ENV !== "development" || !dir || request.headers.get("host") !== "127.0.0.1:4391" ||
    request.headers.get("origin") !== "http://127.0.0.1:4391") return new Response(null, {status:404});
  const body = await request.text();
  if (body.length > 256) return new Response(null, {status:400});
  try {
    const {role, at, event, value} = JSON.parse(body);
    if (!["A","B"].includes(role) || !names.has(event) || !Number.isSafeInteger(at) || Math.abs(Date.now()-at)>300000)
      return new Response(null,{status:400});
    if (value !== undefined && (typeof value !== "string" ||
        (!(event === "balance.rendered" && /^\d{1,20}\/\d{1,20}$/.test(value)) &&
        !(event === "deposit.confirmed" && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value))))) return new Response(null,{status:400});
    await appendFile(join(dir, "sender-clock.jsonl"), JSON.stringify({role, at, event, value}) + "\n");
    return new Response(null, {status:204});
  } catch { return new Response(null,{status:400}); }
}
