import { ProjectGateway, type GraphQLFn } from "@open-project/core";
import type { GitHubTokens, Store } from "@open-project/store";
import { App, Octokit } from "octokit";
import type { Config } from "./config";
import { UserTokens } from "./tokens";

type Auth = { token: string; expiresAt?: string; refreshToken?: string; refreshTokenExpiresAt?: string };

function toTokens(a: Auth): GitHubTokens {
  return {
    accessToken: a.token,
    accessTokenExpiresAt: a.expiresAt ? Date.parse(a.expiresAt) : null,
    refreshToken: a.refreshToken ?? null,
    refreshTokenExpiresAt: a.refreshTokenExpiresAt ? Date.parse(a.refreshTokenExpiresAt) : null,
  };
}

/**
 * Everything that talks to GitHub as *someone*: the App (installations) or a signed-in user.
 * Interfaces act as the user (ADR 0003); only background sinks use installation tokens.
 */
export class GitHub {
  readonly app: App;
  readonly tokens: UserTokens;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
  ) {
    this.app = new App({
      appId: config.github.appId,
      privateKey: config.github.privateKey,
      oauth: { clientId: config.github.clientId, clientSecret: config.github.clientSecret },
    });
    this.tokens = new UserTokens(store, async (refreshToken) => {
      const { authentication } = await this.app.oauth.refreshToken({ refreshToken });
      return toTokens(authentication as Auth);
    });
  }

  authorizeUrl(state: string): string {
    return this.app.oauth.getWebFlowAuthorizationUrl({
      state,
      redirectUrl: `${this.config.publicUrl}/auth/github/callback`,
    }).url;
  }

  /** Complete the OAuth web flow and persist the user. Returns their GitHub id. */
  async completeLogin(code: string): Promise<{ githubId: number; login: string }> {
    const { authentication } = await this.app.oauth.createToken({ code });
    const tokens = toTokens(authentication as Auth);
    const me = await new Octokit({ auth: tokens.accessToken }).rest.users.getAuthenticated();
    await this.store.upsertUser({ githubId: me.data.id, login: me.data.login, tokens });
    return { githubId: me.data.id, login: me.data.login };
  }

  async userOctokit(githubId: number): Promise<Octokit> {
    return new Octokit({ auth: await this.tokens.get(githubId) });
  }

  async gatewayForUser(githubId: number): Promise<ProjectGateway> {
    const octokit = await this.userOctokit(githubId);
    return new ProjectGateway(octokit.graphql as GraphQLFn);
  }

  async gatewayForInstallation(installationId: number): Promise<ProjectGateway> {
    const octokit = await this.app.getInstallationOctokit(installationId);
    return new ProjectGateway(octokit.graphql as GraphQLFn);
  }

  /** Find the App installation for an org or user, or null if open.project isn't installed there. */
  async installationIdForOwner(owner: string): Promise<number | null> {
    const lookups = [
      () => this.app.octokit.request("GET /orgs/{org}/installation", { org: owner }),
      () => this.app.octokit.request("GET /users/{username}/installation", { username: owner }),
    ];
    for (const lookup of lookups) {
      try {
        return (await lookup()).data.id;
      } catch (err) {
        if ((err as { status?: number }).status !== 404) throw err;
      }
    }
    return null;
  }
}
