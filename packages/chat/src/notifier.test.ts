// Outbound notifiers with a fake fetch (DESIGN.md 3.10). No real webhook is called.
import { describe, expect, it, vi } from "vitest";
import { ChatSendError } from "./notifier";
import { slackNotifier } from "./slack";
import { teamsNotifier } from "./teams";

const SLACK = "https://hooks.slack.com/services/T00000000/B00000000/SECRETSECRETSECRET";
const TEAMS =
  "https://contoso.webhook.office.com/webhookb2/11111111-2222-3333-4444-555555555555@66666666-7777-8888-9999-000000000000/IncomingWebhook/0123456789abcdef0123456789abcdef/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function fakeFetch(answer: () => Response | Promise<Response>) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer()) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("slackNotifier", () => {
  it("POSTs the text as JSON once, refusing redirects and with a timeout", async () => {
    const fetchFn = fakeFetch(() => new Response("ok", { status: 200 }));
    await slackNotifier.send(SLACK, { text: "hello" }, fetchFn);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe(SLACK);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({ text: "hello" });
  });

  it("sends blocks when given", async () => {
    const fetchFn = fakeFetch(() => new Response("ok"));
    await slackNotifier.send(SLACK, { text: "t", blocks: [{ type: "divider" }] }, fetchFn);
    expect(JSON.parse((fetchFn.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ text: "t", blocks: [{ type: "divider" }] });
  });

  it("throws a ChatSendError with the status only when Slack refuses, and does not retry", async () => {
    const fetchFn = fakeFetch(() => new Response(`no_service for ${SLACK}`, { status: 404 }));
    const err = await slackNotifier.send(SLACK, { text: "x" }, fetchFn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChatSendError);
    expect((err as ChatSendError).status).toBe(404);
    expect((err as Error).message).toBe("slack webhook answered HTTP 404");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("throws fixed text without the URL or the cause when the request fails", async () => {
    const fetchFn = fakeFetch(() => {
      throw new TypeError(`fetch failed: getaddrinfo ENOTFOUND ${SLACK}`);
    });
    const err = (await slackNotifier.send(SLACK, { text: "x" }, fetchFn).catch((e: unknown) => e)) as ChatSendError;
    expect(err).toBeInstanceOf(ChatSendError);
    expect(err.message).toBe("slack webhook request failed");
    expect(err.message + String(err.cause ?? "") + (err.stack ?? "")).not.toContain("SECRET");
  });

  it("reports a timeout as fixed text", async () => {
    const fetchFn = fakeFetch(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    await expect(slackNotifier.send(SLACK, { text: "x" }, fetchFn)).rejects.toThrow("slack webhook timed out");
  });

  it("refuses a URL outside the allowlist without calling fetch", async () => {
    const fetchFn = fakeFetch(() => new Response("ok"));
    await expect(slackNotifier.send("https://evil.example/services/T/B/X", { text: "x" }, fetchFn)).rejects.toThrow("slack webhook URL is not allowed");
    await expect(slackNotifier.send(TEAMS, { text: "x" }, fetchFn)).rejects.toBeInstanceOf(ChatSendError);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("teamsNotifier", () => {
  it("POSTs one Adaptive Card attachment", async () => {
    const fetchFn = fakeFetch(() => new Response(null, { status: 202 }));
    await teamsNotifier.send(TEAMS, { text: "plain", blocks: [{ type: "RichTextBlock", inlines: [{ type: "TextRun", text: "hi" }] }] }, fetchFn);
    const init = fetchFn.mock.calls[0]![1] as RequestInit;
    expect(init.redirect).toBe("error");
    const body = JSON.parse(init.body as string);
    expect(body.type).toBe("message");
    expect(body.attachments).toHaveLength(1);
    expect(body.attachments[0].contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(body.attachments[0].content).toMatchObject({ type: "AdaptiveCard", version: "1.4", body: [{ type: "RichTextBlock" }] });
  });

  it("falls back to the text as a TextRun when no blocks are given", async () => {
    const fetchFn = fakeFetch(() => new Response(null, { status: 200 }));
    await teamsNotifier.send(TEAMS, { text: "**not bold**" }, fetchFn);
    const body = JSON.parse((fetchFn.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.attachments[0].content.body).toEqual([{ type: "RichTextBlock", inlines: [{ type: "TextRun", text: "**not bold**" }] }]);
  });

  it("throws on a refusal", async () => {
    const fetchFn = fakeFetch(() => new Response("bad", { status: 400 }));
    await expect(teamsNotifier.send(TEAMS, { text: "x" }, fetchFn)).rejects.toMatchObject({ name: "ChatSendError", status: 400 });
  });
});
