import { NextRequest } from "next/server";
import { getVercelOidcToken } from "@vercel/oidc";
import { POW_HEADER } from "@protocol-01/pool-core/pow";
import { SUBMISSION_BYTES } from "@protocol-01/pool-core/envelope/relayer/submission";
import { envelopeEndpoints, envelopeMirror } from "@/lib/v2/envelopeMirror";
import { envelopeMirrorReply } from "@/lib/v2/envelopeMirrorCache";
import { mirrorQuery } from "@/lib/v2/mirrorCache";

export const dynamic = "force-dynamic";
export const maxDuration = 90;
const noStore = { "cache-control": "no-store" };
const productionRelay = "https://styx-enveloppes-devnet-production.up.railway.app";
type Context = { params: Promise<{ resource: string }> };

// This deployment has its own signer and mirror. Never use the classic worker URL or credentials here.
async function forward(request: NextRequest, context: Context) {
  const { resource } = await context.params;
  const post = request.method === "POST";
  if (!post && resource === "mirror") {
    const query = mirrorQuery(request.nextUrl.searchParams);
    if (!query) return new Response(null, { status: 400, headers: noStore });
    try {
      // F5: bounded edge cache, finalized and checked windows only (lib/v2/envelopeMirrorCache.ts)
      const { primary, check } = envelopeEndpoints();
      return await envelopeMirrorReply(query, {
        primary: () => envelopeMirror(primary),
        check: check ? () => envelopeMirror(check) : undefined,
        warn: console.warn,
      });
    } catch {
      return new Response(null, { status: 503, headers: noStore });
    }
  }
  if (post ? resource !== "ohttp" : !["pow", "relay"].includes(resource)) return new Response(null, { status: 404 });
  const production = process.env.VERCEL_ENV === "production";
  const base = production ? productionRelay : process.env.STYX_ENVELOPE_WORKER_URL;
  if (!base) return new Response(null, { status: 503, headers: noStore });
  try {
    const target = new URL(base);
    if (target.protocol !== "https:" || target.username || target.password) throw new Error();
    target.pathname = "/api/v2/" + resource;
    target.search = "";
    const token = production ? await getVercelOidcToken({ audience: productionRelay }) : process.env.STYX_ENVELOPE_WORKER_TOKEN;
    if (!token) return new Response(null, { status: 503, headers: noStore });
    const headers = new Headers({ authorization: "Bearer " + token });
    let body: ArrayBuffer | undefined;
    if (post) {
      const limit = SUBMISSION_BYTES + 4096;
      if (Number(request.headers.get("content-length")) > limit) return new Response(null, { status: 413 });
      body = await request.arrayBuffer();
      if (body.byteLength > limit) return new Response(null, { status: 413 });
      headers.set("content-type", "message/ohttp-req");
      const solution = request.headers.get(POW_HEADER);
      if (solution) headers.set(POW_HEADER, solution);
    }
    const res = await fetch(target, { method: request.method, body, headers, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(60_000) });
    return new Response(res.body, { status: res.status, headers: { ...noStore, "content-type": res.headers.get("content-type") ?? "application/octet-stream" } });
  } catch {
    return new Response(null, { status: 503, headers: noStore });
  }
}

export { forward as GET, forward as POST };
