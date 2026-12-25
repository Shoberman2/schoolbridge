import { spawn } from "node:child_process";

/** Sends one batch of events to a web address. Returns what went wrong, or null. */
export async function postBatch(url: string, payload: string): Promise<string | null> {
  try {
    for (let address = url, hops = 0; ; hops++) {
      const res = await fetch(address, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        // Only 307 and 308 take the batch along. After any other redirect it would be left behind, and a
        // sign-in page that answers 200 would count as delivered.
        redirect: "manual",
      });
      const next = res.headers.get("location");
      if ((res.status !== 307 && res.status !== 308) || !next || hops === 5) return res.ok ? null : `HTTP ${res.status}`;
      address = new URL(next, address).href;
    }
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
