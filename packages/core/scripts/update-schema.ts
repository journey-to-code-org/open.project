// Refreshes packages/core/schema/github.graphql from GitHub's live introspection.
// Usage: npm run schema:update -w @open-project/core   (needs GITHUB_TOKEN, or a logged-in `gh`)
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { buildClientSchema, getIntrospectionQuery, printSchema } from "graphql";

const token = process.env.GITHUB_TOKEN?.trim() || execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
const res = await fetch("https://api.github.com/graphql", {
  method: "POST",
  headers: { authorization: `bearer ${token}`, "content-type": "application/json", "user-agent": "open-project-schema-sync" },
  body: JSON.stringify({ query: getIntrospectionQuery() }),
});
const body = (await res.json()) as { data?: unknown; errors?: { message: string }[] };
if (!res.ok || body.errors || !body.data) throw new Error(`Introspection failed: ${res.status} ${JSON.stringify(body.errors ?? body)}`);

const sdl = printSchema(buildClientSchema(body.data as Parameters<typeof buildClientSchema>[0]));
writeFileSync(new URL("../schema/github.graphql", import.meta.url), `${sdl}\n`);
console.log(`Wrote ${sdl.length} bytes of schema to packages/core/schema/github.graphql`);
