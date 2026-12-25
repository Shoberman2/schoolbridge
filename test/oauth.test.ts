import { createServer as createHttpServer } from "node:http";
import { createServer, Server, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasOAuth, type OAuthTokens } from "../src/providers/canvasAuth.js";

function tokens(overrides: Partial<OAuthTokens> = {}): OAuthTokens {
  return {
    clientId: "cid",
    clientSecret: "secret",
    accessToken: "old-access",
    refreshToken: "refresh-1",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...overrides,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("CanvasOAuth", () => {
  it("returns the cached token without refreshing when not expired", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const oauth = new CanvasOAuth("https://canvas.example.edu", tokens(), () => {});
    expect(await oauth.getAccessToken()).toBe("old-access");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refreshes an expired token and persists the result", async () => {
    const fetchSpy = vi.fn(async (url: string, init: any) => {
      expect(url).toBe("https://canvas.example.edu/login/oauth2/token");
      const body = init.body as URLSearchParams;
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("refresh-1");
      return {
        ok: true,
        json: async () => ({ access_token: "new-access", expires_in: 3600 }),
      } as any;
    });
    vi.stubGlobal("fetch", fetchSpy);
    const persisted: OAuthTokens[] = [];
    const oauth = new CanvasOAuth(
      "https://canvas.example.edu",
      tokens({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
      (t) => persisted.push(t)
    );
    expect(await oauth.getAccessToken()).toBe("new-access");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].accessToken).toBe("new-access");
    expect(persisted[0].refreshToken).toBe("refresh-1"); // preserved when Canvas omits it
    // Subsequent calls use the fresh token without another refresh.
    expect(await oauth.getAccessToken()).toBe("new-access");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("surfaces a helpful error when refresh is rejected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 400, text: async () => "invalid_grant" }) as any)
    );
    const oauth = new CanvasOAuth(
      "https://canvas.example.edu",
      tokens({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
      () => {}
    );
    await expect(oauth.getAccessToken()).rejects.toThrow(/auth login/);
  });

  it("revokes with a fresh token, and only says so when Canvas agrees", async () => {
    const used: string[] = [];
    let answer = () => Response.json({});
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: any) => {
      if (init.method === "POST") return Response.json({ access_token: "new-access", expires_in: 3600 });
      used.push(init.headers.Authorization);
      return answer();
    }));
    const expired = () => new CanvasOAuth("https://canvas.example.edu", tokens({ expiresAt: new Date(Date.now() - 1000).toISOString() }), () => {});
    expect(await expired().revoke()).toBe(true);
    answer = () => Response.json({ forward_url: "https://login.example.edu/logout" });
    expect(await expired().revoke()).toBe(true);
    for (const other of [
      () => Response.json({}, { status: 401 }),
      () => new Response("<h1>Sign in</h1>", { headers: { "content-type": "text/html" } }),
      () => new Response(null, { status: 204 }),
      ...[{ error: "login_required" }, { message: "Sign in" }, [], null, "ok"].map((body) => () => Response.json(body)),
    ]) {
      answer = other;
      expect(await expired().revoke()).toBe(false);
    }
    expect(new Set(used)).toEqual(new Set(["Bearer new-access"]));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await expired().revoke()).toBe(false);
  });

  it("does not take a page that Canvas's answer leads to for Canvas agreeing", async () => {
    // A real redirect, on this computer, to a page that answers what Canvas would.
    const server = createHttpServer((req, res) => {
      if (req.url === "/login/oauth2/token") res.writeHead(302, { location: "/login" }).end();
      else res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const later = new Date(Date.now() + 3_600_000).toISOString();
    expect(await new CanvasOAuth(`http://127.0.0.1:${port}`, tokens({ expiresAt: later }), () => {}).revoke()).toBe(false);
    server.close();
  });
});

describe("the sign-in page on this computer", () => {
  // Real requests to a real port on this computer; nothing leaves it.
  async function denied(query: string) {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const free = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(free));
      });
    });
    const listening = vi.spyOn(Server.prototype, "listen");
    let answer!: Promise<Response>;
    const done = CanvasOAuth.authorize({ baseUrl: "https://canvas.example.edu", clientId: "c", clientSecret: "s", port }, () => {
      answer = fetch(`http://127.0.0.1:${port}/oauth/callback?${query}`);
    });
    const problem = await done.then(() => "", (err: Error) => err.message);
    const response = await answer;
    const hosts = listening.mock.calls.map((call) => call[1] as unknown);
    listening.mockRestore();
    return { response, text: await response.text(), hosts, problem };
  }

  it("listens on this computer only, and gives Canvas's reason", async () => {
    const { response, text, hosts, problem } = await denied("error=access_denied");
    expect(hosts).toEqual(["127.0.0.1", "::1"]);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(text).toContain("access was declined (access_denied)");
    expect(problem).toBe("Canvas authorization denied: access was declined (access_denied)");
  });

  it("never repeats anything else it is sent, on the page or in the terminal", async () => {
    for (const sent of ["<script>alert(1)</script>", "x\nAuthorized as you", "\u001b[2J", "please_try_again", "constructor"]) {
      const { text, problem } = await denied(`error=${encodeURIComponent(sent)}`);
      expect(text).not.toContain(sent);
      expect(problem).toBe("Canvas authorization denied: Canvas gave no reason that schoolbridge knows");
    }
  });

  const ipv6 = Object.values(networkInterfaces()).flat().some((address) => address?.address === "::1");
  // "localhost" is one or the other, whichever the browser tries first.
  it.skipIf(!ipv6).each(["127.0.0.1", "[::1]"])("never lets another program on the port have Canvas's answer (%s)", async (address) => {
    const taken: string[] = [];
    const other = createHttpServer((req, res) => {
      taken.push(req.url!);
      res.end("not schoolbridge");
    });
    await new Promise<void>((resolve) => other.listen(0, resolve));
    const { port } = other.address() as AddressInfo;
    const sent: Promise<unknown>[] = [];
    const done = CanvasOAuth.authorize({ baseUrl: "https://canvas.example.edu", clientId: "c", clientSecret: "s", port, timeoutMs: 2_000 }, () => {
      sent.push(fetch(`http://${address}:${port}/oauth/callback?error=access_denied`));
    });
    const problem = await done.then(() => "", (err: Error) => err.message);
    await Promise.all(sent);
    other.close();
    expect(taken).toEqual([]);
    // Linux doesn't give out the port at all. macOS gives it to whoever asks for the exact address.
    expect(problem).toMatch(/EADDRINUSE|\(access_denied\)/);
  });

  it.skipIf(!ipv6)("does not start when another program has one of the two addresses", async () => {
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, "::1", resolve));
    const { port } = other.address() as AddressInfo;
    const asked = vi.fn();
    await expect(CanvasOAuth.authorize({ baseUrl: "https://canvas.example.edu", clientId: "c", clientSecret: "s", port }, asked)).rejects.toThrow(/EADDRINUSE/);
    expect(asked).not.toHaveBeenCalled();
    // And it lets go of the address it had.
    await new Promise<void>((resolve, reject) => {
      const probe = createServer().on("error", reject).listen(port, "127.0.0.1", () => probe.close(() => resolve()));
    });
    other.close();
  });
});
