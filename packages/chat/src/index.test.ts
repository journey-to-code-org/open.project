// registerChat (DESIGN.md 10.4, 10.5): one runtime for main.ts and the chat routes.
import { randomBytes } from "node:crypto";
import type { ActingGateways } from "@open-project/core";
import { MemoryStore, TokenCipher } from "@open-project/store";
import { registeredMappingCheckers, resetWorkerRegistry } from "@open-project/sync";
import { afterEach, describe, expect, it } from "vitest";
import * as chat from "./index";

afterEach(() => {
  chat.resetChatRegistry();
  resetWorkerRegistry();
});

function deps(over: Partial<chat.ChatRuntimeDeps> = {}): chat.ChatRuntimeDeps {
  return {
    store: new MemoryStore(),
    cipher: new TokenCipher(randomBytes(32).toString("hex")),
    forUser: async () => ({}) as ActingGateways,
    ...over,
  };
}

describe("registerChat", () => {
  it("exports the DESIGN.md 4.6 contract", () => {
    for (const name of ["verifySlackSignature", "validateWebhookUrl", "ChatChannels", "chatSink", "registerChat"]) {
      expect(typeof (chat as Record<string, unknown>)[name], name).toBe("function");
    }
    expect(chat.slackNotifier.platform).toBe("slack");
    expect(chat.teamsNotifier.platform).toBe("teams");
  });

  it("registers the chat mapping checker and exposes the runtime to the routes", () => {
    expect(chat.registeredChat()).toBeNull();
    const runtime = chat.registerChat(deps());
    expect(chat.registeredChat()).toBe(runtime);
    expect(runtime.channels).toBeInstanceOf(chat.ChatChannels);
    expect(registeredMappingCheckers()).toEqual([runtime.checker]);
    expect(runtime.checker.kind).toBe("chat");
  });

  it("can skip the checker registration", () => {
    chat.registerChat(deps({ registerChecker: false }));
    expect(registeredMappingCheckers()).toEqual([]);
  });

  it("resolves chat:<id> sink names and nothing else", () => {
    const runtime = chat.registerChat(deps({ registerChecker: false }));
    const id = "a".repeat(64);
    expect(runtime.sinkFor(`chat:${id}`)?.name).toBe(`chat:${id}`);
    expect(runtime.sinkFor("chat")).toBeNull();
    expect(runtime.sinkFor("live-feed")).toBeNull();
    expect(runtime.sinkFor(`discord:${id}`)).toBeNull();
  });
});
