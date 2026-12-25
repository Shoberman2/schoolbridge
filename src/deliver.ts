import { spawn } from "node:child_process";

/** Sends one batch of events to a web address. Returns what went wrong, or null. */
export async function postBatch(url: string, payload: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    return res.ok ? null : `HTTP ${res.status}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Runs a shell command with one batch of events on its stdin. A command that fails is reported and never ends the watch. */
export function runBatch(command: string, payload: string, onProblem: (problem: string) => void): void {
  const child = spawn(command, { shell: true, stdio: ["pipe", "inherit", "inherit"] });
  child.on("error", (err) => onProblem(err.message));
  child.on("exit", (code, signal) => {
    if (signal) onProblem(`stopped by ${signal}`);
    // Below zero means the shell itself never started, which "error" already said.
    else if (code !== null && code > 0) onProblem(`exit code ${code}`);
  });
  // A command that ends without reading its input closes the pipe while we write (EPIPE). That's its right.
  child.stdin.on("error", () => {});
  child.stdin.end(payload);
}
