import { afterEach, describe, expect, it, vi } from "vitest";
import { dismissOwnerNotices } from "./me";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dismissOwnerNotices", () => {
  it("posts the ids of the notices being dismissed as a JSON body", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await dismissOwnerNotices([3, 7]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/me/notices/dismiss",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ ids: [3, 7] }) }),
    );
  });
});
