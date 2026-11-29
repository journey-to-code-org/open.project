import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveProject } from "./resolve";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveProject", () => {
  it("asks for the project by number, not through the owner's capped project list", async () => {
    // The owner has more than 100 boards; #7 is not among the 100 most recently updated, so the list route
    // would not contain it. Only the by-number route is answered here.
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url === "/api/owners/org/projects/7") {
          return new Response(JSON.stringify({ id: "PVT_7", number: 7, title: "Old board", closed: false, owner: "org" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ projects: [], installed: true }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    const project = await resolveProject("org", 7);
    expect(project.id).toBe("PVT_7");
    expect(urls).toEqual(["/api/owners/org/projects/7"]);
  });
});
