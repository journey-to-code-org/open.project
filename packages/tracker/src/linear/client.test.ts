import { describe, expect, it } from "vitest";
import { TrackerError } from "../types";
import { linearLookup, linearRequest } from "./client";
import { data, errorOf, fakeLinear } from "./testing";

const query = "query Issue($id: String!) { issue(id: $id) { id } }";

describe("linearRequest", () => {
  it("sends the raw key with no Bearer prefix, to the GraphQL endpoint, on every call", async () => {
    const { fetch, calls } = fakeLinear({ Issue: [data({ issue: null }), data({ issue: null })] });
    await linearRequest(fetch, "lin_api_raw_key", query, { id: "a" });
    await linearRequest(fetch, "lin_api_raw_key", query, { id: "b" });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toBe("https://api.linear.app/graphql");
      expect(call.authorization).toBe("lin_api_raw_key");
      expect(call.init?.method).toBe("POST");
      expect(call.init?.redirect).toBe("error");
      expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(calls[1]?.variables).toEqual({ id: "b" });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ query, variables: { id: "a" } });
  });

  it("returns the data object", async () => {
    const { fetch } = fakeLinear({ Issue: [data({ issue: { id: "x" } })] });
    expect(await linearRequest(fetch, "k", query, { id: "x" })).toEqual({ issue: { id: "x" } });
  });

  it("a non-2xx answer throws its status, and never the response text", async () => {
    const { fetch } = fakeLinear({ Issue: [{ status: 401, raw: "Authentication failed for ENG-12 secret echo" }] });
    const err = await errorOf(linearRequest(fetch, "k", query, {}));
    expect(err).toBeInstanceOf(TrackerError);
    expect(err).toMatchObject({ message: "Linear request failed", status: 401 });
    expect(String((err as Error).message)).not.toContain("ENG-12");
  });

  it("an answer with errors and no data throws without the GraphQL messages", async () => {
    const { fetch } = fakeLinear({ Issue: [{ body: { errors: [{ message: "Issue ENG-12 is private" }] } }] });
    const err = await errorOf(linearRequest(fetch, "k", query, {}));
    expect(err).toMatchObject({ message: "Linear returned an error", status: null });
    expect(String((err as Error).message)).not.toContain("private");
  });

  it("an answer with a data object and errors returns the data", async () => {
    const { fetch } = fakeLinear({ Issue: [{ body: { data: { issue: null }, errors: [{ message: "partial" }] } }] });
    expect(await linearRequest(fetch, "k", query, {})).toEqual({ issue: null });
  });

  it("a 2xx answer with no data object throws", async () => {
    const { fetch } = fakeLinear({ Issue: [{ body: {} }] });
    expect(await errorOf(linearRequest(fetch, "k", query, {}))).toMatchObject({ message: "Linear returned an error" });
  });

  it("a 2xx answer that is not JSON throws without the body", async () => {
    const { fetch } = fakeLinear({ Issue: [{ raw: "<html>ENG-12</html>" }] });
    const err = await errorOf(linearRequest(fetch, "k", query, {}));
    expect(err).toMatchObject({ message: "Linear returned an invalid response", status: null });
    expect(String((err as Error).message)).not.toContain("ENG-12");
  });

  it("a transport failure throws a fixed message, without the host or the cause", async () => {
    const failing = (async () => {
      throw new TypeError("getaddrinfo ENOTFOUND api.linear.app");
    }) as unknown as typeof fetch;
    const err = await errorOf(linearRequest(failing, "k", query, {}));
    expect(err).toMatchObject({ message: "Linear request failed", status: null });
    expect(String((err as Error).message)).not.toContain("ENOTFOUND");
  });

  it("a timeout is reported as a timeout", async () => {
    const timingOut = (async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }) as unknown as typeof fetch;
    expect(await errorOf(linearRequest(timingOut, "k", query, {}))).toMatchObject({
      message: "Linear request timed out",
      status: null,
    });
  });
});

describe("linearLookup", () => {
  const lookupQuery = "query Issue($id: String!) { issue(id: $id) { id } }";

  it("resolves the data object unchanged when the entity is found", async () => {
    const { fetch } = fakeLinear({ Issue: [data({ issue: { id: "x" } })] });
    expect(await linearLookup(fetch, "k", lookupQuery, { id: "x" })).toEqual({ issue: { id: "x" } });
  });

  it("resolves the data object, not null, when it holds issue null", async () => {
    const { fetch } = fakeLinear({ Issue: [data({ issue: null })] });
    expect(await linearLookup(fetch, "k", lookupQuery, { id: "x" })).toEqual({ issue: null });
  });

  it("resolves null when data is null and an error says not found", async () => {
    const { fetch } = fakeLinear({
      Issue: [{ body: { data: null, errors: [{ message: "Entity not found: Issue" }] } }],
    });
    expect(await linearLookup(fetch, "k", lookupQuery, { id: "x" })).toBeNull();
  });

  it("matches the not-found message in any letter case", async () => {
    const { fetch } = fakeLinear({
      Issue: [
        { body: { data: null, errors: [{ message: "Issue Not Found" }] } },
        { body: { data: null, errors: [{ message: "ENTITY NOT FOUND" }] } },
      ],
    });
    expect(await linearLookup(fetch, "k", lookupQuery, { id: "a" })).toBeNull();
    expect(await linearLookup(fetch, "k", lookupQuery, { id: "b" })).toBeNull();
  });

  it("still throws for data null with any other error, and never includes its message", async () => {
    const { fetch } = fakeLinear({
      Issue: [{ body: { data: null, errors: [{ message: "Issue ENG-12 is private" }] } }],
    });
    const err = await errorOf(linearLookup(fetch, "k", lookupQuery, { id: "x" }));
    expect(err).toMatchObject({ message: "Linear returned an error", status: null });
    expect(String((err as Error).message)).not.toContain("private");
  });

  it("keeps linearRequest throwing for a not-found answer, so the other callers see no change", async () => {
    const { fetch } = fakeLinear({ Issue: [{ body: { data: null, errors: [{ message: "Entity not found" }] } }] });
    const err = await errorOf(linearRequest(fetch, "k", lookupQuery, { id: "x" }));
    expect(err).toMatchObject({ message: "Linear returned an error", status: null });
    expect(String((err as Error).message)).not.toContain("not found");
  });
});
