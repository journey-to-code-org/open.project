import { VIEWER_ACCOUNTS } from "./account-queries";
import type { GraphQLFn } from "./types";

/** An account projects can live under: the person's own, or an organization they belong to. */
export interface ViewerAccount {
  login: string;
  kind: "user" | "organization";
}

export class AccountGateway {
  constructor(private readonly gql: GraphQLFn) {}

  /** The caller's own account first, then up to `first` organizations (default 25) as GitHub lists them. */
  async viewerAccounts(first = 25): Promise<ViewerAccount[]> {
    const data = await this.gql<{ viewer: { login: string; organizations: { nodes: ({ login: string } | null)[] } } }>(VIEWER_ACCOUNTS, {
      first: Math.min(Math.max(first, 1), 100),
    });
    const orgs = data.viewer.organizations.nodes.filter((o): o is { login: string } => !!o?.login).map((o) => ({ login: o.login, kind: "organization" as const }));
    return [{ login: data.viewer.login, kind: "user" }, ...orgs];
  }
}
