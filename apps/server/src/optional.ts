/**
 * Starts an optional interface (Discord). A failure, such as a revoked token or Discord's gateway being down
 * at boot, is logged and resolves null, so webhook intake, the web app and the outbox still come up. The
 * error's name only is logged: a login error may carry the token.
 */
export async function startOptional<T>(name: string, start: () => Promise<T>, log: Pick<Console, "error">): Promise<T | null> {
  try {
    return await start();
  } catch (err) {
    log.error({ interface: name, err: err instanceof Error ? err.name : "Error" }, `${name} failed to start; continuing without it`);
    return null;
  }
}
