/**
 * A MOCK of the parts of X's API the X lock uses (no real X credentials exist yet): the authorize page, the token
 * endpoint (confidential client, Basic auth, PKCE S256, exact redirect URI, a code used once within 30 s), /2/users/me,
 * the revoke endpoint and the username lookup (app-only bearer). Users can be renamed and handles recycled. Every call
 * is recorded (what X would see). Shapes as docs.x.com describes them (read 2026-10-16 and 2026-10-17, pages undated).
 * Tests and the local devnet run only (scripts/xlock): never in the worker bundle.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';

export interface MockXApp { clientId: string; clientSecret: string; bearer: string; redirectUris: string[] }
export interface MockX {
  base: string;
  /** the account the browser is signed in as at X's authorize page (null: the user refuses) */
  loginAs(handle: string | null): void;
  addUser(handle: string, id: string): void;
  rename(oldHandle: string, newHandle: string): void;
  calls: { path: string; method: string; auth: 'basic' | 'bearer-app' | 'bearer-user' | 'none'; params: Record<string, string> }[];
  liveTokens(): number;
  /** a code the authorize page would give to `handle` (tests without a browser) */
  codeFor(o: { handle: string; clientId: string; redirectUri: string; challenge: string; ageMs?: number }): string;
  close(): Promise<void>;
}

const b64u = (b: Buffer) => b.toString('base64url');

export async function startMockX(o: { apps: MockXApp[]; users?: [string, string][]; port?: number }): Promise<MockX> {
  const users = new Map<string, string>((o.users ?? []).map(([h, id]) => [h.toLowerCase(), id]));
  const names = new Map<string, string>((o.users ?? []).map(([h, id]) => [id, h]));
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; userId: string; at: number; used: boolean }>();
  const tokens = new Map<string, string>();
  let signedIn: string | null = null;
  const calls: MockX['calls'] = [];
  const appByBasic = (h: string | undefined) => {
    if (!h?.startsWith('Basic ')) return null;
    const [id, secret] = Buffer.from(h.slice(6), 'base64').toString().split(':').map(decodeURIComponent);
    return o.apps.find((a) => a.clientId === id && a.clientSecret === secret) ?? null;
  };
  const issue = (x: { handle: string; clientId: string; redirectUri: string; challenge: string; ageMs?: number }) => {
    const userId = users.get(x.handle.toLowerCase());
    if (!userId) throw new Error('mock X: no such user');
    const code = b64u(randomBytes(48));
    codes.set(code, { clientId: x.clientId, redirectUri: x.redirectUri, challenge: x.challenge, userId, at: Date.now() - (x.ageMs ?? 0), used: false });
    return code;
  };
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock.x');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    const auth = req.headers.authorization;
    const json = (status: number, j: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    const params = Object.fromEntries(req.method === 'POST' ? new URLSearchParams(body) : url.searchParams);
    const app = o.apps.find((a) => auth === `Bearer ${a.bearer}`);
    calls.push({ path: url.pathname, method: req.method ?? 'GET', auth: auth?.startsWith('Basic ') ? 'basic' : app ? 'bearer-app' : auth?.startsWith('Bearer ') ? 'bearer-user' : 'none', params });
    if (url.pathname === '/i/oauth2/authorize') {
      const a = o.apps.find((x) => x.clientId === params.client_id);
      const redirect = params.redirect_uri ?? '';
      if (!a || !a.redirectUris.includes(redirect) || params.response_type !== 'code' || params.code_challenge_method !== 'S256' || !params.code_challenge || !params.state) return json(400, { error: 'invalid_request' });
      if (params.scope !== 'tweet.read users.read') return json(400, { error: 'invalid_scope' });
      const back = new URL(redirect);
      back.searchParams.set('state', params.state);
      if (!signedIn) back.searchParams.set('error', 'access_denied');
      else back.searchParams.set('code', issue({ handle: signedIn, clientId: a.clientId, redirectUri: redirect, challenge: params.code_challenge }));
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/2/oauth2/token' && req.method === 'POST') {
      const a = appByBasic(auth);
      if (!a) return json(401, { error: 'unauthorized_client' });
      const c = codes.get(params.code ?? '');
      const ok = c && !c.used && Date.now() - c.at <= 30_000 && c.clientId === a.clientId && c.redirectUri === params.redirect_uri
        && params.grant_type === 'authorization_code' && b64u(createHash('sha256').update(params.code_verifier ?? '').digest()) === c.challenge;
      if (c) c.used = true;
      if (!ok) return json(400, { error: 'invalid_request' });
      const token = b64u(randomBytes(32));
      tokens.set(token, c!.userId);
      return json(200, { token_type: 'bearer', expires_in: 7200, access_token: token, scope: 'tweet.read users.read' });
    }
    if (url.pathname === '/2/oauth2/revoke' && req.method === 'POST') {
      if (!appByBasic(auth)) return json(401, { error: 'unauthorized_client' });
      tokens.delete(params.token ?? '');
      return json(200, { revoked: true });
    }
    if (url.pathname === '/2/users/me') {
      const id = auth?.startsWith('Bearer ') ? tokens.get(auth.slice(7)) : undefined;
      if (!id) return json(401, { title: 'Unauthorized' });
      return json(200, { data: { id, name: names.get(id), username: names.get(id) } });
    }
    const m = /^\/2\/users\/by\/username\/([^/]+)$/.exec(url.pathname);
    if (m) {
      if (!app) return json(401, { title: 'Unauthorized' });
      const handle = decodeURIComponent(m[1]);
      const id = users.get(handle.toLowerCase());
      return id ? json(200, { data: { id, name: handle, username: handle } }) : json(200, { errors: [{ title: 'Not Found Error', detail: `Could not find user with username: [${handle}].` }] });
    }
    json(404, { title: 'Not Found' });
  });
  await new Promise<void>((r) => server.listen(o.port ?? 0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    loginAs: (h) => { signedIn = h; },
    addUser: (h, id) => { users.set(h.toLowerCase(), id); names.set(id, h); },
    rename(oldHandle, newHandle) {
      const id = users.get(oldHandle.toLowerCase());
      if (!id) throw new Error('mock X: no such user');
      users.delete(oldHandle.toLowerCase());
      users.set(newHandle.toLowerCase(), id);
      names.set(id, newHandle);
    },
    calls,
    liveTokens: () => tokens.size,
    codeFor: issue,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
