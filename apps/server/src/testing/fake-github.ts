// A GitHubPort for tests (DESIGN.md 4.4 and 3.4). Access questions default to "no access" (fail closed).
// Methods that need a real GitHub answer throw "not implemented" unless a test passes an override.
import type { GitHubPort } from "../ports";

const unset = (name: string) => async () => {
  throw new Error(`not implemented: fake GitHubPort.${name}`);
};

export function createFakeGitHubPort(overrides: Partial<GitHubPort> = {}): GitHubPort {
  return {
    authorizeUrl: (state: string) => `https://github.com/login/oauth/authorize?state=${state}`,
    completeLogin: unset("completeLogin") as GitHubPort["completeLogin"],
    forUser: unset("forUser") as GitHubPort["forUser"],
    installationIdForOwner: async () => null,
    viewerCanRead: async () => false,
    contentReadable: async () => false,
    projectReadable: async () => false,
    ...overrides,
  };
}
