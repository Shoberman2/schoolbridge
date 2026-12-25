import { createServer, Server, type AddressInfo } from "node:net";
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
    let status = 200;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: any) => {
      if (init.method === "POST") return Response.json({ access_token: "new-access", expires_in: 3600 });
      used.push(init.headers.Authorization);
      return new Response(null, { status });
    }));
    const expired = () => new CanvasOAuth("https://canvas.example.edu", tokens({ expiresAt: new Date(Date.now() - 1000).toISOString() }), () => {});
    expect(await expired().revoke()).toBe(true);
    status = 401;
    expect(await expired().revoke()).toBe(false);
    expect(used).toEqual(["Bearer new-access", "Bearer new-access"]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await expired().revoke()).toBe(false);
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
    await expect(done).rejects.toThrow("denied");
    const response = await answer;
    const host = listening.mock.calls.at(-1)![1];
    listening.mockRestore();
    return { response, text: await response.text(), host };
  }

  it("listens on this computer only, and never repeats a page's code", async () => {
    const { response, text, host } = await denied(`error=${encodeURIComponent("<script>alert(1)</script>")}`);
    expect(host).toBe("127.0.0.1");
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(text).not.toContain("<script>");
    expect(text).toContain("&#60;script&#62;");
  });
});
