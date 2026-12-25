import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
