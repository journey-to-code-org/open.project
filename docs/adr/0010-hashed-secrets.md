# 0010. Session ids and link codes are hashed; sealed values can rotate their key

**Status:** proposed (drafted 2026-11-29)

## Context

Session ids and Discord link codes were stored raw. Anyone who could read the database could use them.
Chat webhook URLs are secrets too, and the encryption key for stored GitHub tokens must be replaceable
without signing every user out at once.

## Decision

1. A session id and a link code are random values. The database stores only their SHA-256. The raw
   value exists only in the session cookie or the link URL (decision D12). Lookups hash the presented
   value and compare.
2. Migration `003_secrets_hashed.sql` deletes existing sessions and link codes. Users sign in once
   more, and unused link codes expire.
3. GitHub user tokens and chat webhook URLs are sealed with AES-256-GCM. A sealed value has a version
   prefix. New seals use `TOKEN_ENCRYPTION_KEY`. Opening tries `TOKEN_ENCRYPTION_KEY_PREVIOUS` as well,
   so the key can rotate.
4. Logs drop query strings for `/auth/github/callback` and `/auth/github/login`, never log cookie or
   authorization headers, and never log link codes or OAuth codes.
5. A sealed webhook URL never reaches `last_error`, a log or a reply. Errors stored or logged are fixed
   text with the status code.
6. A refresh of a user token is serialized per user, because refresh tokens are single use (ADR 0003).
   A failed refresh is `ReauthRequired`, and the person is asked to sign in again (decision D41).

## Consequences

- Losing `TOKEN_ENCRYPTION_KEY` with no previous key makes stored tokens unreadable. Every user then
  signs in again, and chat webhook URLs must be re-entered.
- Rotation: move the current key into `TOKEN_ENCRYPTION_KEY_PREVIOUS`, set the new key, and restart.
  The procedure and the removal of the previous key are in `docs/operations.md`.
- A database leak exposes no usable session or link code.
