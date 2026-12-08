import { describe, expect, test } from "vitest";

import { resolveConfigFromPersisted } from "./config.js";
import { PersistedConfigSchema } from "./persisted-config.js";

const paseoHome = "/tmp/paseo-config-apns";

describe("APNs config", () => {
  test("is absent until key path, key id and team id are all set", () => {
    const persisted = PersistedConfigSchema.parse({
      daemon: { apns: { keyPath: "/keys/AuthKey.p8", keyId: "KEY123" } },
    });
    expect(resolveConfigFromPersisted(paseoHome, persisted, { env: {} }).apns).toBeNull();
  });

  test("reads daemon.apns with the default topic and lets env override each field", () => {
    const persisted = PersistedConfigSchema.parse({
      daemon: { apns: { keyPath: "/keys/AuthKey.p8", keyId: "KEY123", teamId: "TEAM456" } },
    });
    expect(resolveConfigFromPersisted(paseoHome, persisted, { env: {} }).apns).toEqual({
      keyPath: "/keys/AuthKey.p8",
      keyId: "KEY123",
      teamId: "TEAM456",
      topic: "page.juns.paseo",
    });
    expect(
      resolveConfigFromPersisted(paseoHome, persisted, {
        env: { PASEO_APNS_KEY_ID: "ENVKEY", PASEO_APNS_TOPIC: "com.example.app" },
      }).apns,
    ).toEqual({
      keyPath: "/keys/AuthKey.p8",
      keyId: "ENVKEY",
      teamId: "TEAM456",
      topic: "com.example.app",
    });
  });
});
