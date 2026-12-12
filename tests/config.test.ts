import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../src/config/index.js";

const envKeys = [
  "AUDIO_TRANSCRIPTION_MODEL", "SLACK_AUDIO_TRANSCRIPTION_MODEL", "OPENAI_API_KEY",
  "WEB_ENABLED",
  "WEB_HOST",
  "WEB_PORT",
  "WEB_TLS_CERT_FILE",
  "WEB_TLS_KEY_FILE",
  "SLACK_ALLOWED_CHANNEL_IDS",
  "SLACK_APP_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_ENABLED",
  "SLACK_SOCKET_CLIENT_PING_TIMEOUT_MS",
  "SLACK_SOCKET_SERVER_PING_TIMEOUT_MS",
  "SLACK_SIGNING_SECRET",
  "BRIDGE_CALLBACK_SECRET",
  "CODEX_APP_SERVER_ARGS",
  "CODEX_TRANSPORT",
  "CODEX_DAEMON_SOCKET",
  "CODEX_APPROVAL_POLICY",
  "CODEX_EFFORT",
  "CODEX_MODEL",
  "CODEX_NETWORK_ACCESS",
  "CODEX_PERMISSION_MODE",
  "CODEX_PERSONALITY",
  "CODEX_SANDBOX_MODE",
  "CODEX_SKILL_EXTRA_ROOTS",
  "CODEX_SUMMARY",
  "CODEX_WRITABLE_ROOTS",
  "TELEGRAM_ALLOWED_CHAT_IDS",
  "TELEGRAM_BOT_TOKEN"
];

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const previous = new Map(envKeys.map((key) => [key, process.env[key]]));
  for (const key of envKeys) {
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test("audio transcription uses the shared model setting with a compatible Slack fallback", () => {
  for (const [values, expected] of [
    [{}, "gpt-4o-mini-transcribe"],
    [{ SLACK_AUDIO_TRANSCRIPTION_MODEL: "legacy-model" }, "legacy-model"],
    [{ AUDIO_TRANSCRIPTION_MODEL: "shared-model", SLACK_AUDIO_TRANSCRIPTION_MODEL: "legacy-model" }, "shared-model"]
  ] as Array<[Record<string, string>, string]>) {
    assert.equal(withEnv({ TELEGRAM_BOT_TOKEN: "test", ...values }, () => loadConfig()).audioTranscriptionModel, expected);
  }
});

test("loads Slack-only chat adapter configuration", () => {
  const config = withEnv(
    {
      SLACK_ALLOWED_CHANNEL_IDS: "C123,G456",
      SLACK_APP_TOKEN: "xapp-test",
      SLACK_BOT_TOKEN: "xoxb-test",
      BRIDGE_CALLBACK_SECRET: "callback-secret",
      SLACK_ENABLED: "true",
      SLACK_SIGNING_SECRET: "secret"
    },
    () => loadConfig()
  );

  assert.equal(config.telegramBotToken, "");
  assert.equal(config.slackEnabled, true);
  assert.equal(Object.hasOwn(config, "codexPermissionMode"), false);
  assert.equal(Object.hasOwn(config, "codexEffort"), false);
  assert.equal(config.slackBotToken, "xoxb-test");
  assert.equal(config.slackAppToken, "xapp-test");
  assert.equal(config.slackSigningSecret, "secret");
  assert.equal(config.slackSocketClientPingTimeoutMs, 15_000);
  assert.equal(config.slackSocketServerPingTimeoutMs, 45_000);
  assert.equal(config.bridgeCallbackSecret, "callback-secret");
  assert.deepEqual(config.slackAllowedChannelIds, new Set(["C123", "G456"]));
});

test("loads bounded Slack Socket Mode heartbeat timeouts", () => {
  const config = withEnv(
    {
      SLACK_ENABLED: "true",
      SLACK_APP_TOKEN: "xapp-test",
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_SIGNING_SECRET: "secret",
      SLACK_SOCKET_CLIENT_PING_TIMEOUT_MS: "20000",
      SLACK_SOCKET_SERVER_PING_TIMEOUT_MS: "60000"
    },
    () => loadConfig()
  );

  assert.equal(config.slackSocketClientPingTimeoutMs, 20_000);
  assert.equal(config.slackSocketServerPingTimeoutMs, 60_000);
});

test("rejects invalid Slack Socket Mode heartbeat timeouts", () => {
  assert.throws(
    () => withEnv({
      TELEGRAM_BOT_TOKEN: "telegram-token",
      SLACK_SOCKET_CLIENT_PING_TIMEOUT_MS: "999"
    }, () => loadConfig()),
    /SLACK_SOCKET_CLIENT_PING_TIMEOUT_MS must be between 1000 and 120000 milliseconds/
  );
});

test("ignores removed Bridge behavior variables", () => {
  const config = withEnv(
    {
      CODEX_APPROVAL_POLICY: "never",
      CODEX_EFFORT: "high",
      CODEX_MODEL: "bridge-model",
      CODEX_NETWORK_ACCESS: "true",
      CODEX_PERMISSION_MODE: "full-access",
      CODEX_PERSONALITY: "friendly",
      CODEX_SANDBOX_MODE: "dangerFullAccess",
      CODEX_SKILL_EXTRA_ROOTS: '["/tmp/skills"]',
      CODEX_SUMMARY: "detailed",
      CODEX_WRITABLE_ROOTS: '["/tmp"]',
      TELEGRAM_BOT_TOKEN: "telegram-token"
    },
    () => loadConfig()
  );

  for (const key of [
    "codexApprovalPolicy",
    "codexEffort",
    "codexModel",
    "codexNetworkAccess",
    "codexPermissionMode",
    "codexPersonality",
    "codexSandboxMode",
    "codexSkillExtraRoots",
    "codexSummary",
    "codexWritableRoots"
  ]) {
    assert.equal(Object.hasOwn(config, key), false);
  }
});

test("empty configuration directs new users to Telegram or Web only", () => {
  assert.throws(() => withEnv({}, () => loadConfig()), (error: Error) => {
    assert.match(error.message, /TELEGRAM_BOT_TOKEN/);
    assert.match(error.message, /WEB_ENABLED=true/);
    assert.doesNotMatch(error.message, /slack/i);
    return true;
  });
});

test("keeps Telegram-only configuration valid", () => {
  const config = withEnv(
    {
      TELEGRAM_ALLOWED_CHAT_IDS: "123,456",
      TELEGRAM_BOT_TOKEN: "telegram-token"
    },
    () => loadConfig()
  );

  assert.equal(config.telegramBotToken, "telegram-token");
  assert.equal(config.slackEnabled, false);
  assert.equal(config.web, undefined);
  assert.deepEqual(config.telegramAllowedChatIds, new Set(["123", "456"]));
});

test("allows Web-only startup and defaults to loopback", () => {
  const config = withEnv({ WEB_ENABLED: "true" }, () => loadConfig());
  assert.deepEqual(config.web, { host: "127.0.0.1", port: 8787 });
  assert.equal(config.telegramBotToken, "");
  assert.equal(config.slackEnabled, false);
});

test("allows explicit LAN listening without enabling chat adapters", () => {
  const config = withEnv({ WEB_ENABLED: "true", WEB_HOST: "0.0.0.0", WEB_PORT: "9090" }, () => loadConfig());
  assert.deepEqual(config.web, { host: "0.0.0.0", port: 9090 });
});

test("Web TLS is explicit, paired and does not affect disabled Web configuration", () => {
  assert.deepEqual(withEnv({ WEB_ENABLED: "true", WEB_TLS_CERT_FILE: "/cert.pem", WEB_TLS_KEY_FILE: "/key.pem" },
    () => loadConfig()).web?.tls, { certFile: "/cert.pem", keyFile: "/key.pem" });
  for (const key of ["WEB_TLS_CERT_FILE", "WEB_TLS_KEY_FILE"]) {
    assert.throws(() => withEnv({ WEB_ENABLED: "true", [key]: "/tls.pem" }, () => loadConfig()), /configured together/);
  }
  assert.equal(withEnv({ TELEGRAM_BOT_TOKEN: "test", WEB_TLS_CERT_FILE: "/unused" }, () => loadConfig()).web, undefined);
});

test("rejects invalid Web enablement and listening configuration", () => {
  assert.throws(() => withEnv({ WEB_ENABLED: "yes" }, () => loadConfig()), /WEB_ENABLED/);
  assert.throws(() => withEnv({ WEB_ENABLED: "true", WEB_HOST: "example.com" }, () => loadConfig()), /WEB_HOST/);
  for (const port of ["0", "65536", "12.5", "1e3", "abc"]) {
    assert.throws(() => withEnv({ WEB_ENABLED: "true", WEB_PORT: port }, () => loadConfig()), /WEB_PORT/);
  }
});

test("disabled Web configuration neither opens an entry nor affects chat-only startup", () => {
  const config = withEnv({ TELEGRAM_BOT_TOKEN: "test", WEB_ENABLED: "false", WEB_PORT: "bad" }, () => loadConfig());
  assert.equal(config.web, undefined);
  assert.throws(() => withEnv({ WEB_ENABLED: "false" }, () => loadConfig()), /TELEGRAM_BOT_TOKEN/);
});

test("rejects Codex configuration overrides in app-server arguments", () => {
  assert.throws(
    () => withEnv({
      CODEX_APP_SERVER_ARGS: '["app-server","-c","model=\\"bridge-model\\""]',
      TELEGRAM_BOT_TOKEN: "telegram-token"
    }, () => loadConfig()),
    /cannot override Codex configuration/
  );
});


test("Unix defaults to shared daemon, Windows to stdio, and explicit transport always wins", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    for (const [name, expected] of [["darwin", "shared-daemon"], ["linux", "shared-daemon"], ["win32", "stdio"]]) {
      Object.defineProperty(process, "platform", { ...platform, value: name });
      for (const value of [undefined, "", "  "]) {
        withEnv({ TELEGRAM_BOT_TOKEN: "fixture", CODEX_TRANSPORT: value }, () => assert.equal(loadConfig().codexTransport, expected));
      }
      for (const value of ["stdio", "shared-daemon", "websocket"]) {
        withEnv({ TELEGRAM_BOT_TOKEN: "fixture", CODEX_TRANSPORT: value }, () => assert.equal(loadConfig().codexTransport, value));
      }
    }
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("default shared mode requires removing legacy stdio arguments or explicitly selecting stdio", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    assert.throws(() => withEnv({ TELEGRAM_BOT_TOKEN: "fixture", CODEX_APP_SERVER_ARGS: '["app-server"]' }, () => loadConfig()), /only applies to stdio/);
    withEnv({ TELEGRAM_BOT_TOKEN: "fixture", CODEX_APP_SERVER_ARGS: "" }, () => assert.equal(loadConfig().codexTransport, "shared-daemon"));
    withEnv({ TELEGRAM_BOT_TOKEN: "fixture", CODEX_TRANSPORT: "stdio", CODEX_APP_SERVER_ARGS: '["app-server"]' }, () => {
      assert.deepEqual(loadConfig().codexAppServerArgs, ["app-server"]);
    });
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("shared daemon accepts only a local absolute socket override", () => {
  withEnv({ TELEGRAM_BOT_TOKEN: "fixture", CODEX_TRANSPORT: "shared-daemon", CODEX_DAEMON_SOCKET: "/tmp/control.sock" }, () => {
    const config = loadConfig();
    assert.equal(config.codexTransport, "shared-daemon");
    assert.equal(config.codexDaemonSocket, "/tmp/control.sock");
  });
  assert.throws(() => withEnv({ TELEGRAM_BOT_TOKEN: "fixture", CODEX_TRANSPORT: "shared-daemon", CODEX_DAEMON_SOCKET: "relative.sock" }, () => loadConfig()), /absolute local path/);
  assert.throws(() => withEnv({ TELEGRAM_BOT_TOKEN: "fixture", CODEX_TRANSPORT: "shared-daemon", CODEX_APP_SERVER_ARGS: '["app-server"]' }, () => loadConfig()), /only applies to stdio/);
});
