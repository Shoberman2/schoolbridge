import { randomBytes } from "node:crypto";
import { createServer, type RequestListener, type Server } from "node:http";

/**
 * Canvas OAuth2 (authorization-code) support, so third-party apps can request
 * API permission through Canvas's consent screen instead of asking students to
 * hand-copy access tokens.
 *
 * Prerequisite: the institution's Canvas admin creates a Developer Key for the
 * app (Admin → Developer Keys) with redirect URI http://localhost:<port>/oauth/callback,
 * yielding the client id and secret used here. Flow reference:
 * https://developerdocs.instructure.com/services/canvas/oauth2
 */
export interface OAuthTokens {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  /** ISO timestamp when accessToken expires; null = unknown (refresh on 401 only). */
  expiresAt: string | null;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  user?: { id?: number; name?: string };
}

/**
 * Why Canvas refused a sign-in, in our own words. The answer arrives on this computer, where any program or
 * web page can send one while the sign-in waits, so nothing it says is repeated on the page or in the terminal.
 */
const REFUSALS = new Map([
  ["access_denied", "access was declined (access_denied)"],
  ["invalid_scope", "the school's Developer Key requires scopes, which schoolbridge doesn't ask for (invalid_scope)"],
  ["unauthorized_client", "the Developer Key isn't allowed for this school (unauthorized_client)"],
  ["client_not_allowed_for_user", "this Canvas account isn't allowed to use the Developer Key (client_not_allowed_for_user)"],
]);
const reasonFrom = (error: string) => REFUSALS.get(error) ?? "Canvas gave no reason that schoolbridge knows";

export class CanvasOAuth {
  private readonly base: string;

  constructor(
    baseUrl: string,
    private tokens: OAuthTokens,
    /** Called after every token refresh so the new tokens survive the process. */
    private readonly persist: (tokens: OAuthTokens) => void
  ) {
    this.base = baseUrl.replace(/\/+$/, "");
  }

  private expired(): boolean {
    if (!this.tokens.expiresAt) return false;
    // Refresh a minute early so in-flight requests don't race expiry.
    return Date.now() > new Date(this.tokens.expiresAt).getTime() - 60_000;
  }

  async getAccessToken(): Promise<string> {
    if (this.expired()) await this.refresh();
    return this.tokens.accessToken;
  }

  async refresh(): Promise<void> {
    const res = await fetch(`${this.base}/login/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: this.tokens.clientId,
        client_secret: this.tokens.clientSecret,
        refresh_token: this.tokens.refreshToken,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Canvas OAuth refresh failed (${res.status}). Re-authorize with: schoolbridge auth login …${
          body ? ` — ${body.slice(0, 200)}` : ""
        }`
      );
    }
    const data = (await res.json()) as TokenResponse;
    this.tokens = {
      ...this.tokens,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? this.tokens.refreshToken,
      expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000).toISOString() : null,
    };
    this.persist(this.tokens);
  }

  /**
   * Revoke this session with Canvas. True only when Canvas said so: an access token lasts an hour, and
   * Canvas refuses an expired one and keeps the session, so one that is about to expire is renewed first.
   */
  async revoke(): Promise<boolean> {
    try {
      const res = await fetch(`${this.base}/login/oauth2/token`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${await this.getAccessToken()}` },
        redirect: "manual",
      });
      // Canvas agrees with an empty JSON object, with at most an address to go on to. A school's sign-in page
      // answers 200 too, at once or after a redirect, and is not Canvas agreeing.
      const body: unknown = res.ok ? await res.json() : null;
      return body?.constructor === Object && Object.keys(body).every((key) => key === "forward_url");
    } catch {
      return false;
    }
  }

  /**
   * Run the full browser consent flow: start a localhost callback server,
   * hand the consent URL to `onAuthUrl` (print it / open a browser), wait for
   * Canvas to redirect back with a code, and exchange it for tokens.
   */
  static async authorize(
    opts: { baseUrl: string; clientId: string; clientSecret: string; port?: number; timeoutMs?: number },
    onAuthUrl: (url: string) => void
  ): Promise<{ tokens: OAuthTokens; userName: string | null }> {
    const base = opts.baseUrl.replace(/\/+$/, "");
    const port = opts.port ?? 8765;
    const redirectUri = `http://localhost:${port}/oauth/callback`;
    const state = randomBytes(16).toString("hex");

    const servers: Server[] = [];
    let timer: NodeJS.Timeout | undefined;
    const code = await new Promise<string>((resolve, reject) => {
      const answer: RequestListener = (req, res) => {
        const url = new URL(req.url ?? "/", `http://localhost:${port}`);
        if (url.pathname !== "/oauth/callback") {
          res.writeHead(404).end();
          return;
        }
        const refused = url.searchParams.get("error");
        const error = refused && reasonFrom(refused);
        const gotCode = url.searchParams.get("code");
        const ok = !error && gotCode && url.searchParams.get("state") === state;
        res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8" });
        res.end(
          ok
            ? "<h2>schoolbridge is connected 🎒</h2><p>You can close this tab and return to the terminal.</p>"
            : `<h2>Authorization failed</h2><p>${error ?? "state mismatch"} — return to the terminal and try again.</p>`
        );
        if (ok) resolve(gotCode);
        else reject(new Error(`Canvas authorization ${error ? `denied: ${error}` : "failed (state mismatch)"}`));
      };
      timer = setTimeout(
        () => reject(new Error("Timed out waiting for Canvas authorization (5 minutes)")),
        opts.timeoutMs ?? 300_000
      );
      timer.unref();
      const listen = async () => {
        // This computer only: nobody else on the network can reach the sign-in or cut it off. On both of
        // its addresses, because "localhost" can mean either: a program that has the one left out would
        // be sent Canvas's answer.
        for (const host of ["127.0.0.1", "::1"]) {
          const server = createServer(answer);
          servers.push(server);
          await new Promise<void>((listening) => {
            server.on("error", (err: NodeJS.ErrnoException) => {
              // A computer without IPv6 only has the first.
              if (host === "::1" && (err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT")) listening();
              else reject(err);
            });
            server.listen(port, host, listening);
          });
        }
        onAuthUrl(
          `${base}/login/oauth2/auth?${new URLSearchParams({
            client_id: opts.clientId,
            response_type: "code",
            redirect_uri: redirectUri,
            state,
          })}`
        );
      };
      listen().catch(reject);
    }).finally(() => {
      clearTimeout(timer);
      for (const server of servers) server.close();
    });

    const res = await fetch(`${base}/login/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: opts.clientId,
        client_secret: opts.clientSecret,
        redirect_uri: redirectUri,
        code,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Canvas token exchange failed (${res.status})${body ? `: ${body.slice(0, 300)}` : ""}`);
    }
    const data = (await res.json()) as TokenResponse;
    if (!data.access_token || !data.refresh_token) {
      throw new Error(
        "Canvas returned no refresh token — the Developer Key may be misconfigured (it must allow the authorization_code flow)."
      );
    }
    return {
      tokens: {
        clientId: opts.clientId,
        clientSecret: opts.clientSecret,
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000).toISOString() : null,
      },
      userName: data.user?.name ?? null,
    };
  }
}
