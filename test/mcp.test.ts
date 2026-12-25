import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMcpServer } from "../src/mcp.js";
import { IcsProvider } from "../src/providers/ics.js";
import { StateStore } from "../src/state.js";

const inDays = (n: number) =>
  new Date(Date.now() + n * 86_400_000).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
const feed = (...works: string[]) =>
  [
    "BEGIN:VCALENDAR",
    ...works.flatMap((work, i) => [
      "BEGIN:VEVENT",
      `UID:event-assignment-${i + 1}`,
      `SUMMARY:${work} [Biology]`,
      `DTSTART:${inDays(3)}`,
      "END:VEVENT",
    ]),
    "END:VCALENDAR",
  ].join("\r\n");

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "schoolbridge-test-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true });
});

it("downloads the calendar once for each tool call, so the next call sees new work", async () => {
  let current = feed("Lab report");
  const download = vi.fn(async () => ({ ok: true, text: async () => current }) as any);
  vi.stubGlobal("fetch", download);

  const server = createMcpServer(new IcsProvider("https://x.example/feed.ics"), new StateStore("ics", join(home, "state.json")));
  const client = new Client({ name: "test", version: "1" });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  const call = async (name: string) => {
    const result = (await client.callTool({ name, arguments: {} })) as { content: Array<{ text: string }> };
    return JSON.parse(result.content[0].text);
  };

  expect((await call("list_upcoming_work")).map((w: { name: string }) => w.name)).toEqual(["Lab report"]);
  expect((await call("check_new_events")).baseline).toBe(true);
  expect(download).toHaveBeenCalledTimes(2);

  current = feed("Lab report", "Unit test");
  expect((await call("list_upcoming_work")).map((w: { name: string }) => w.name).sort()).toEqual(["Lab report", "Unit test"]);
  expect((await call("check_new_events")).events.map((e: { title: string }) => e.title)).toEqual(["Unit test"]);
  expect(download).toHaveBeenCalledTimes(4);
  await client.close();
});
