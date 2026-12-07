// npm run live-check -- --owner SANDBOX_ORG --repo SANDBOX_ORG/REPO [--pull N] [--write]
//
// Runs the GitHub GraphQL live checks (docs/live-checks.md) as the owner of LIVE_GITHUB_TOKEN. Reads only, unless
// --write is given; then it works in a throwaway project it deletes at the end. Exits 1 when a check fails.
import { createActingGateways, parseRepoGates, type GraphQLFn, type RestFn } from "@open-project/core";
import { Octokit } from "octokit";
import { formatResults, runLiveChecks, UnsafeTargetError } from "../src/live-check/checks";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] && !process.argv[i + 1]!.startsWith("--") ? process.argv[i + 1]! : null;
}

const token = process.env.LIVE_GITHUB_TOKEN?.trim();
const owner = arg("owner");
const repo = arg("repo");
const pullArg = arg("pull");
if (!token || !owner || !repo) {
  console.error("Usage: LIVE_GITHUB_TOKEN=... npm run live-check -- --owner SANDBOX_ORG --repo SANDBOX_ORG/REPO [--pull N] [--write]");
  console.error("The token needs repo and project scopes (classic) or the matching fine-grained permissions. See docs/live-checks.md.");
  process.exit(2);
}

const octokit = new Octokit({ auth: token });
const gql: GraphQLFn = (query, variables) => octokit.graphql(query, variables);
const rest: RestFn = async (route, params) => {
  const r = await octokit.request(route as "GET /", (params ?? {}) as Record<string, never>);
  return { status: r.status, data: r.data as never, headers: r.headers as Record<string, string | undefined> };
};

try {
  const me = await octokit.rest.users.getAuthenticated();
  console.log(`Running as ${me.data.login} against ${owner} and ${repo}${process.argv.includes("--write") ? ", with writes" : ", reads only"}\n`);
  const results = await runLiveChecks(
    { gw: createActingGateways({ gql, rest }), gql, login: me.data.login, now: () => new Date(), log: (l) => console.log(`  ${l}`) },
    { owner, repo, pull: pullArg ? Number(pullArg) : null, write: process.argv.includes("--write") },
    parseRepoGates(process.env.REPO_GATES),
  );
  console.log(`\n${formatResults(results)}`);
  process.exit(results.some((r) => r.outcome === "fail") ? 1 : 0);
} catch (err) {
  console.error(err instanceof UnsafeTargetError ? `Refused: ${err.message}` : err);
  process.exit(2);
}
