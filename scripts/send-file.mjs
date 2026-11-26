import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";

let attempted = false;
try {
  const { values } = parseArgs({ options: {
    context: { type: "string" }, path: { type: "string" }, caption: { type: "string" }, "request-id": { type: "string" }
  } });
  if (!values.context || !values.path || !values["request-id"]) throw new Error("Expected --context, --path and --request-id; optional --caption.");
  const callerThreadId = process.env.CODEX_THREAD_ID;
  if (!callerThreadId || !/^[A-Za-z0-9_-]{1,128}$/.test(callerThreadId)) {
    throw new Error("Codex caller identity is unavailable. Run this command from the current Codex session without overriding CODEX_THREAD_ID.");
  }
  let context;
  try { context = JSON.parse(await readFile(values.context, "utf8")); }
  catch { throw new Error("Bridge file delivery context is unavailable. Use the context from the current turn."); }
  const url = new URL(context.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/api/agent/files" ||
      url.username || url.password || url.search || url.hash || typeof context.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(context.token)) {
    throw new Error("Invalid Bridge file delivery context.");
  }
  if (typeof context.threadId !== "string" || context.threadId !== callerThreadId) {
    throw new Error("File delivery context does not belong to this Codex session. Use the context from the current turn.");
  }
  attempted = true;
  const response = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(180_000),
    headers: { authorization: `Bearer ${context.token}`, "content-type": "application/json", "x-bridge-codex-thread-id": callerThreadId },
    body: JSON.stringify({ path: resolve(values.path), caption: values.caption, requestId: values["request-id"] }) });
  const result = await response.json();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!response.ok) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${attempted ? "Bridge request failed; outcome may be unknown. Do not retry with a new request ID." : error.message}\n`);
  process.exitCode = 1;
}
