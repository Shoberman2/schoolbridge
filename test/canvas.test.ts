import { afterEach, expect, it, vi } from "vitest";
import { CanvasProvider } from "../src/providers/canvas.js";
import type { Course } from "../src/types.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const course: Course = { id: "101", name: "AP Biology", code: null, term: null, currentScore: null, currentGrade: null, url: "" };

it("asks Canvas for announcements up to now, not only for 28 days after the start", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-25T09:00:00Z") });
  const asked = vi.fn(async (_url: string) => new Response("[]", { headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", asked);
  await new CanvasProvider({ baseUrl: "https://canvas.example.edu", token: "t" }).listAnnouncements([course], 30);
  const url = new URL(asked.mock.calls[0][0]);
  expect(url.searchParams.get("start_date")).toBe("2026-11-25");
  expect(url.searchParams.get("end_date")).toBe("2026-12-26");
  expect(url.searchParams.get("context_codes[]")).toBe("course_101");
});
