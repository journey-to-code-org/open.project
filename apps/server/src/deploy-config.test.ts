// The Railway definition (.railway/railway.ts) and the Dockerfile stay in step with the server: every variable the
// server reads is declared on the Railway service, migrations run before a deploy, and the health check is a real route.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRailwayContext, project } from "railway/iac";
import { describe, expect, it } from "vitest";
import program, { OPTIONAL_SETTINGS, REQUIRED_SECRETS } from "../../../.railway/railway";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (p: string) => readFileSync(root + p, "utf8");

/** Every env var name config.ts reads: env.NAME and the quoted names passed to its helpers. */
function variablesTheServerReads(): Set<string> {
  const src = read("apps/server/src/config.ts");
  const names = new Set<string>();
  for (const m of src.matchAll(/env\.([A-Z][A-Z0-9_]{2,})/g)) names.add(m[1]!);
  for (const m of src.matchAll(/"([A-Z][A-Z0-9_]{3,})"/g)) names.add(m[1]!);
  return names;
}

async function webService() {
  const def = await program(createRailwayContext(), project);
  const resources = (def.resources ?? []) as unknown as { name?: string; address?: string; deploy?: Record<string, unknown>; variables?: Record<string, unknown>; source?: Record<string, unknown> }[];
  const web = resources.find((r) => r.address === "service.web");
  return { def, resources, web };
}

describe("Railway definition", () => {
  it("declares one web service and one Postgres", async () => {
    const { def, resources, web } = await webService();
    expect(def.name).toBe("open.project");
    expect(resources.map((r) => r.address).sort()).toEqual(["database.postgres", "service.web"]);
    expect(web?.source).toMatchObject({ type: "github", repo: "journey-to-code-org/open.project", branch: "main" });
  });

  it("runs migrations before the deploy, checks /healthz, and keeps one replica", async () => {
    const { web } = await webService();
    expect(web?.deploy).toMatchObject({ preDeployCommand: ["npm run db:migrate"], healthcheckPath: "/healthz", numReplicas: 1 });
  });

  it("declares every variable the server reads, and writes no secret value", async () => {
    const { web } = await webService();
    const declared = new Set(Object.keys(web?.variables ?? {}));
    // PORT comes from Railway; the key path is for hosts with files, and Railway takes the key as a variable.
    const notOnRailway = new Set(["PORT", "GITHUB_APP_PRIVATE_KEY_PATH"]);
    const missing = [...variablesTheServerReads()].filter((n) => !notOnRailway.has(n) && !declared.has(n));
    expect(missing).toEqual([]);
    for (const name of [...REQUIRED_SECRETS, ...OPTIONAL_SETTINGS]) expect(web?.variables?.[name], name).toEqual({ type: "preserve" });
    expect(web?.variables?.DATABASE_URL).toMatchObject({ type: "reference", resource: "database.postgres", output: "DATABASE_URL" });
  });
});

describe("Dockerfile", () => {
  const dockerfile = read("Dockerfile");

  it("installs every workspace's manifest, so npm ci sees the whole workspace", () => {
    const workspaces = JSON.parse(read("package.json")).workspaces as string[];
    expect(workspaces).toEqual(["packages/*", "apps/*"]);
    for (const dir of ["apps/server", "apps/web", "packages/automation", "packages/chat", "packages/core", "packages/discord", "packages/store", "packages/sync", "packages/tracker"]) {
      expect(dockerfile).toContain(`COPY ${dir}/package.json ${dir}/`);
    }
  });

  it("starts the server directly under node and probes the same health route as Railway", () => {
    expect(dockerfile).toContain('CMD ["node", "--import", "tsx", "apps/server/src/main.ts"]');
    expect(dockerfile).toContain("/healthz");
    expect(dockerfile).toMatch(/^USER node$/m);
  });
});
