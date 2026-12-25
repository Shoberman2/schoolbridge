import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { postBatch, runBatch } from "../src/deliver.js";

afterEach(() => vi.unstubAllGlobals());

it("says when the webhook refuses a batch or can't be reached", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 500 })));
  expect(await postBatch("https://x.example/hook", "{}")).toBe("HTTP 500");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connection refused"); }));
  expect(await postBatch("https://x.example/hook", "{}")).toBe("connection refused");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
  expect(await postBatch("https://x.example/hook", "{}")).toBeNull();
});

it("takes the batch along when the webhook moved, and says when it was sent to a sign-in page", async () => {
  // A real server on this computer: how redirects are followed is up to fetch, not to a made-up answer.
  const received: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push(`${req.method} ${req.url} ${body}`);
    if (req.url === "/expired") res.writeHead(302, { location: "/login" }).end();
    else if (req.url === "/moved") res.writeHead(308, { location: "/hook" }).end();
    else if (req.url === "/circle") res.writeHead(307, { location: "/circle" }).end();
    else res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  expect(await postBatch(`${base}/expired`, "batch")).toBe("HTTP 302");
  expect(received).toEqual(["POST /expired batch"]);
  expect(await postBatch(`${base}/moved`, "batch")).toBeNull();
  expect(received.at(-1)).toBe("POST /hook batch");
  expect(await postBatch(`${base}/circle`, "batch")).toBe("HTTP 307");
  server.close();
});

it("gives the batch to the command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "schoolbridge-test-"));
  const out = join(dir, "batch.json");
  runBatch(`cat > "${out}"`, "x".repeat(200_000), (problem) => { throw new Error(problem); });
  await vi.waitFor(() => expect(readFileSync(out, "utf8")).toHaveLength(200_000), 5000);
  rmSync(dir, { recursive: true });
});

it("survives a command that ends without reading the batch", async () => {
  const uncaught = vi.fn();
  process.on("uncaughtException", uncaught);
  // Far more than a pipe holds, so writing it fails once the command is gone.
  runBatch("exit 0", "x".repeat(5_000_000), () => {});
  await new Promise((resolve) => setTimeout(resolve, 500));
  process.off("uncaughtException", uncaught);
  expect(uncaught).not.toHaveBeenCalled();
});

it("says when the command fails or is stopped, and stays quiet when it works", async () => {
  const problems: string[] = [];
  runBatch("exit 3", "{}", (problem) => problems.push(problem));
  await vi.waitFor(() => expect(problems).toEqual(["exit code 3"]), 5000);
  runBatch("kill -TERM $$", "{}", (problem) => problems.push(problem));
  await vi.waitFor(() => expect(problems).toEqual(["exit code 3", "stopped by SIGTERM"]), 5000);
  runBatch("exit 0", "{}", (problem) => problems.push(problem));
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(problems).toHaveLength(2);
});
