import {
  AssigneeConflictError,
  DiscussionsDisabledError,
  GateFailedError,
  GitHubRequestError,
  GraphQLRequestError,
  GraphQLWriteBlockedError,
  HeadMovedError as CoreHeadMovedError,
  InvalidInputError,
  ListTruncatedError,
  NotFoundError,
} from "@open-project/core";
import { describe, expect, it } from "vitest";
import { RateLimitedError } from "../../ratelimit";
import { ReauthRequired } from "../../tokens";
import { HeadMovedError, ItemNotInProjectError, mapError, sanitize } from "./shared";

// One case per row of DESIGN.md 5.5.
describe("mapError (DESIGN.md 5.5)", () => {
  it("schema validation failure is 400", () => {
    expect(mapError({ validation: [{}], message: "body must have required property 'title'" })).toMatchObject({ status: 400 });
  });

  it("NotFoundError is 404 with its message", () => {
    expect(mapError(new NotFoundError("Project"))).toMatchObject({ status: 404, body: { error: "Project not found or not accessible" } });
  });

  it("DiscussionsDisabledError is 409 with the fixed text", () => {
    expect(mapError(new DiscussionsDisabledError("x"))).toMatchObject({
      status: 409,
      body: { error: "Discussions are not enabled on this repository" },
    });
  });

  it("AssigneeConflictError is 409", () => {
    expect(mapError(new AssigneeConflictError("assignees changed"))).toMatchObject({ status: 409, body: { error: "assignees changed" } });
  });

  it("a merge where the head moved is 409", () => {
    expect(mapError(new HeadMovedError())).toMatchObject({ status: 409 });
  });

  it("GateFailedError is 422 with the failing gate id", () => {
    expect(mapError(new GateFailedError("main-merge", "Only mainMergers may merge"))).toEqual({
      status: 422,
      body: { error: "Only mainMergers may merge", gate: "main-merge" },
      log: false,
    });
  });

  it("ReauthRequired is 401 with reauth true", () => {
    expect(mapError(new ReauthRequired(7))).toMatchObject({ status: 401, body: { reauth: true } });
  });

  it("a budget pause or per-user limit is 429 with Retry-After", () => {
    expect(mapError(new RateLimitedError(12))).toMatchObject({ status: 429, retryAfterSec: 12 });
  });

  it("GitHub 401 is 401 with reauth true", () => {
    expect(mapError(new GitHubRequestError(401, "Bad credentials"))).toMatchObject({ status: 401, body: { reauth: true } });
  });

  it("GitHub 403 with a retry window is 429 with Retry-After", () => {
    expect(mapError(new GitHubRequestError(403, "You have exceeded a secondary rate limit", 30))).toMatchObject({
      status: 429,
      retryAfterSec: 30,
    });
  });

  it("GitHub 403 without a retry window is 403 with GitHub's sanitised message", () => {
    expect(mapError(new GitHubRequestError(403, "Resource not accessible by integration"))).toMatchObject({
      status: 403,
      body: { error: "Resource not accessible by integration" },
    });
  });

  it("GitHub 404, 409, 422 and 429 keep their status", () => {
    expect(mapError(new GitHubRequestError(404, "Not Found"))).toMatchObject({ status: 404 });
    expect(mapError(new GitHubRequestError(409, "Conflict"))).toMatchObject({ status: 409 });
    expect(mapError(new GitHubRequestError(422, "Validation Failed"))).toMatchObject({ status: 422 });
    expect(mapError(new GitHubRequestError(429, "slow down", 60))).toMatchObject({ status: 429, retryAfterSec: 60 });
  });

  it("GitHub 405 (a merge GitHub cannot perform) is 422", () => {
    expect(mapError(new GitHubRequestError(405, "Pull Request is not mergeable"))).toMatchObject({ status: 422 });
  });

  it("any other GitHub status is 502 with a fixed message", () => {
    expect(mapError(new GitHubRequestError(500, "Internal Server Error at https://api.github.com/x"))).toEqual({
      status: 502,
      body: { error: "GitHub is unavailable" },
      log: false,
    });
  });

  it("GraphQL FORBIDDEN is 403 and NOT_FOUND is 404", () => {
    expect(mapError(new GraphQLRequestError("FORBIDDEN", "Resource not accessible", 200))).toMatchObject({ status: 403 });
    expect(mapError(new GraphQLRequestError("NOT_FOUND", "Could not resolve to a node", 200))).toMatchObject({ status: 404 });
  });

  it("a GraphQL quota exhaustion (status 429, or a secondary-limit message) is 429", () => {
    expect(mapError(new GraphQLRequestError("RATE_LIMITED", "API rate limit exceeded", 429))).toMatchObject({ status: 429, retryAfterSec: 60 });
    expect(mapError(new GraphQLRequestError(null, "You have exceeded a secondary rate limit.", 200))).toMatchObject({ status: 429 });
  });

  it("a GraphQL timeout (502 or 504) is 502", () => {
    expect(mapError(new GraphQLRequestError(null, "upstream timeout", 504))).toMatchObject({ status: 502, body: { error: "GitHub is unavailable" } });
  });

  it("any other GraphQL error is 422 with the first message, sanitised", () => {
    expect(mapError(new GraphQLRequestError("UNPROCESSABLE", "Title is too long (maximum is 256 characters)", 200))).toMatchObject({
      status: 422,
      body: { error: "Title is too long (maximum is 256 characters)" },
    });
  });

  it("a write blocked by a read gateway is an internal error", () => {
    expect(mapError(new GraphQLWriteBlockedError("mutation"))).toMatchObject({ status: 500, body: { error: "Internal error" }, log: true });
  });

  it("anything else is 500 with a fixed body, and the stack is logged rather than returned", () => {
    const out = mapError(new Error("secret db password hunter2"));
    expect(out).toEqual({ status: 500, body: { error: "Internal error" }, log: true });
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  it("Fastify client errors such as unsupported media type keep their status", () => {
    expect(mapError(Object.assign(new Error("Send the request as application/json"), { statusCode: 415 }))).toMatchObject({
      status: 415,
      body: { error: "Send the request as application/json" },
    });
  });

  it("an item outside the path's project is 404", () => {
    expect(mapError(new ItemNotInProjectError())).toMatchObject({ status: 404 });
  });

  it("core's HeadMovedError, which PullGateway.merge throws, is 409 (one class, not a server copy)", () => {
    expect(HeadMovedError).toBe(CoreHeadMovedError);
    expect(mapError(new CoreHeadMovedError())).toMatchObject({ status: 409, log: false });
  });

  it("InvalidInputError is 400 with its sanitized message", () => {
    expect(mapError(new InvalidInputError("Built-in fields cannot be renamed"))).toEqual({
      status: 400,
      body: { error: "Built-in fields cannot be renamed" },
      log: false,
    });
    expect(JSON.stringify(mapError(new InvalidInputError("see https://api.github.com/x")))).not.toContain("https://");
  });

  it("ListTruncatedError is 422 and never 500", () => {
    expect(mapError(new ListTruncatedError("Assignees", 100))).toEqual({
      status: 422,
      body: { error: "Assignees has more than 100 items; refusing to act on a partial list" },
      log: false,
    });
  });
});

describe("sanitize", () => {
  it("removes tokens, bearer values and URLs, and bounds the length", () => {
    expect(sanitize("bad token ghp_abcdef123 at https://api.github.com/x")).toBe("bad token [redacted] at [redacted]");
    expect(sanitize("Authorization: Bearer abc.def")).not.toContain("abc.def");
    expect(sanitize("x".repeat(500)).length).toBe(200);
  });

  it("falls back to fixed text for an empty message", () => {
    expect(sanitize("   ")).toBe("GitHub rejected the request");
  });
});
