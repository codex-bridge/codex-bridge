import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";

let attempted = false;
let readOnly = false;
try {
  const { values } = parseArgs({ options: {
    context: { type: "string" }, path: { type: "string" }, caption: { type: "string" }, "request-id": { type: "string" }, help: { type: "boolean" }
  } });
  readOnly = values.help === true;
  if (!values.context || !readOnly && (!values.path || !values["request-id"])) {
    throw new Error("Expected --context with --help, or --context, --path and --request-id; optional --caption.");
  }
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
  if (readOnly) url.pathname += "/instructions";
  attempted = true;
  const response = await fetch(url, { method: readOnly ? "GET" : "POST", redirect: "error",
    signal: AbortSignal.timeout(readOnly ? 10_000 : 180_000),
    headers: { authorization: `Bearer ${context.token}`, "x-bridge-codex-thread-id": callerThreadId,
      ...(readOnly ? {} : { "content-type": "application/json" }) },
    body: readOnly ? undefined : JSON.stringify({ path: resolve(values.path), caption: values.caption, requestId: values["request-id"] }) });
  const result = await response.json();
  if (readOnly && response.ok && typeof result.instructions !== "string") throw new Error("Invalid file delivery instructions response.");
  process.stdout.write(`${readOnly && response.ok ? result.instructions : JSON.stringify(result)}\n`);
  if (!response.ok) process.exitCode = 1;
} catch (error) {
  const failure = readOnly ? "Could not retrieve file delivery instructions. No file was sent."
    : "Bridge request failed; outcome may be unknown. Do not retry with a new request ID.";
  process.stderr.write(`${attempted ? failure : error.message}\n`);
  process.exitCode = 1;
}
