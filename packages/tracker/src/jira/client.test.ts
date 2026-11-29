import { describe, expect, it } from "vitest";
import { TrackerError } from "../types";
import { normalizeBaseUrl } from "./client";
import { createJiraAdapter } from "./index";
import { fakeFetch, rejectionOf, thrownBy } from "./testing";

const CONFIG = { baseUrl: "https://acme.atlassian.net", email: "bot@example.com", apiToken: "token-xyz", webhookSecret: "s" };

describe("normalizeBaseUrl", () => {
  it("refuses plain http for a real host", () => {
    const error = thrownBy(() => normalizeBaseUrl("http://acme.atlassian.net"));
    expect(error).toBeInstanceOf(TrackerError);
    expect(error).toMatchObject({ message: "Jira base URL must use https", status: null });
  });

  it("refuses a value with no scheme", () => {
    expect(thrownBy(() => normalizeBaseUrl("acme.atlassian.net"))).toMatchObject({
      message: "Jira base URL must use https",
    });
  });

  it("refuses a host that only starts with localhost", () => {
    expect(thrownBy(() => normalizeBaseUrl("http://localhost.example.com"))).toMatchObject({
      message: "Jira base URL must use https",
    });
  });

  it("accepts http on localhost and 127.0.0.1, for tests", () => {
    expect(normalizeBaseUrl("http://localhost:8080")).toBe("http://localhost:8080");
    expect(normalizeBaseUrl("http://127.0.0.1/")).toBe("http://127.0.0.1");
  });

  it("strips trailing slashes", () => {
    expect(normalizeBaseUrl("https://acme.atlassian.net//")).toBe("https://acme.atlassian.net");
  });

  it("refuses an https value with no host", () => {
    expect(thrownBy(() => normalizeBaseUrl("https://"))).toMatchObject({
      message: "Jira base URL is not a valid URL",
    });
  });
});

describe("the HTTP helper", () => {
  it("throws TrackerError with the status and no reply body on a refusal", async () => {
    const { fetchFn } = fakeFetch(() => ({ status: 500, text: "ticket secret text" }));
    const adapter = createJiraAdapter(CONFIG, fetchFn);
    const error = await rejectionOf(adapter.getTicket("10042"));
    expect(error).toBeInstanceOf(TrackerError);
    expect(error).toMatchObject({ status: 500, message: "Jira GET issue failed" });
    expect((error as Error).message).not.toContain("secret");
  });

  it("refuses a 403 the same way, without naming the URL", async () => {
    const { fetchFn } = fakeFetch(() => ({ status: 403 }));
    const adapter = createJiraAdapter(CONFIG, fetchFn);
    const error = await rejectionOf(adapter.comment("10042", "hello"));
    expect(error).toMatchObject({ status: 403, message: "Jira POST comment failed" });
    expect((error as Error).message).not.toContain("10042");
  });

  it("throws TrackerError with no status when the network fails, and does not repeat the cause", async () => {
    const { fetchFn } = fakeFetch(() => new Error("connect failed for ticket title Secret"));
    const adapter = createJiraAdapter(CONFIG, fetchFn);
    const error = await rejectionOf(adapter.getTicket("10042"));
    expect(error).toMatchObject({ status: null, message: "Jira GET issue failed" });
  });

  it("throws TrackerError with no status for a reply that is not JSON", async () => {
    const { fetchFn } = fakeFetch(() => ({ text: "<html>not json</html>" }));
    const adapter = createJiraAdapter(CONFIG, fetchFn);
    expect(await rejectionOf(adapter.getTicket("10042"))).toMatchObject({ status: null });
  });

  it("sends a JSON content type only with a body, and a timeout signal on every call", async () => {
    const { fetchFn, calls } = fakeFetch(() => ({ status: 201, json: {} }));
    const adapter = createJiraAdapter(CONFIG, fetchFn);
    await adapter.comment("10042", "hi");
    await adapter.selfAccountId();
    expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
    expect(calls[1]?.headers.get("content-type")).toBeNull();
    for (const call of calls) expect(call.signal).toBeInstanceOf(AbortSignal);
  });

  it("encodes the ticket id in the path", async () => {
    const { fetchFn, calls } = fakeFetch(() => ({ status: 404 }));
    const adapter = createJiraAdapter(CONFIG, fetchFn);
    await adapter.getTicket("../10042");
    expect(calls[0]?.url).toContain("/rest/api/3/issue/..%2F10042?");
  });
});
