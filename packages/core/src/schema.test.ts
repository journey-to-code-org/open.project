import { readFileSync } from "node:fs";
import { buildSchema, parse, validate } from "graphql";
import { describe, expect, it } from "vitest";
import * as documents from "./documents";

// Snapshot of GitHub's public GraphQL schema. Refresh with `npm run schema:update -w @open-project/core`.
const schema = buildSchema(readFileSync(new URL("../schema/github.graphql", import.meta.url), "utf8"));

describe("GraphQL documents match GitHub's schema", () => {
  const operations = Object.entries(documents).flatMap(([name, value]): [string, string][] =>
    typeof value === "string" && /\b(query|mutation)\s+\w+/.test(value) ? [[name, value]] : [],
  );

  it("finds operations to check", () => {
    expect(operations.length).toBeGreaterThan(10);
  });

  for (const [name, source] of operations) {
    it(`${name} validates`, () => {
      const errors = validate(schema, parse(source)).map((e) => e.message);
      expect(errors).toEqual([]);
    });
  }
});
