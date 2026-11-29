import type { RepoInfo } from "@open-project/core";
import { describe, expect, it } from "vitest";
import { promoteTarget } from "./view-model";

function repo(nameWithOwner: string): RepoInfo {
  return { nameWithOwner, visibility: "PRIVATE" } as unknown as RepoInfo;
}

// The list holds the owner's first 100 repositories; repo-150 is not among them.
const listed = Array.from({ length: 100 }, (_, i) => repo(`org/repo-${i + 1}`));

describe("promoteTarget", () => {
  it("uses a typed repository that is not in the loaded list, once its lookup has answered", () => {
    const typed = repo("org/repo-150");
    expect(promoteTarget({ repos: listed, choice: "", manual: "org/repo-150", manualRepo: typed })).toEqual({ target: "org/repo-150", selected: typed });
  });

  it("is not ready while the typed repository's lookup has not answered", () => {
    expect(promoteTarget({ repos: listed, choice: "org/repo-1", manual: "org/repo-150", manualRepo: null })).toEqual({ target: "org/repo-150", selected: null });
  });

  it("ignores a lookup answer for a different name than the one typed now", () => {
    expect(promoteTarget({ repos: listed, choice: "", manual: "org/repo-151", manualRepo: repo("org/repo-150") }).selected).toBeNull();
  });

  it("uses the list choice when nothing is typed", () => {
    expect(promoteTarget({ repos: listed, choice: "org/repo-2", manual: "  ", manualRepo: null })).toEqual({ target: "org/repo-2", selected: listed[1] });
  });
});
