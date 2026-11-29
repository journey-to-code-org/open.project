// Custom ids for Discord buttons and modals: "op|part|part", at most 100 characters (VERIFIED Discord limit).
// Ids carry node ids and small enums only, never secrets (DESIGN.md 8, rule 18).

export const OPS = {
  pollVote: "pv",
  discussionView: "dv",
  prApprove: "pa",
  prApproveConfirm: "pac",
  prChanges: "prc",
  prChangesModal: "prm",
  prMerge: "pm",
  prMergeConfirm: "pmc",
  discussionCreateConfirm: "dcc",
  discussionCreateModal: "dcm",
  // Added in Wave 2 (DESIGN.md 4.5 allows new members): the vote confirmation and the create cancel.
  pollVoteConfirm: "pvc",
  discussionCreateCancel: "dcx",
  // Public-write confirmations (DESIGN.md 5.0, rule 6): request changes, promote into a public repository,
  // and a draft on a public project.
  prChangesConfirm: "pcc",
  promoteConfirm: "ppc",
  draftCreateConfirm: "pdc",
} as const;

export const MAX_CUSTOM_ID_LENGTH = 100;
const SEPARATOR = "|";

/** Throws when the result is above 100 characters or when a part contains "|". */
export function encodeCustomId(op: string, ...parts: string[]): string {
  if (op.length === 0) throw new Error("custom id needs an operation");
  for (const part of [op, ...parts]) {
    if (part.includes(SEPARATOR)) throw new Error(`custom id part may not contain "${SEPARATOR}"`);
  }
  const id = [op, ...parts].join(SEPARATOR);
  if (id.length > MAX_CUSTOM_ID_LENGTH) {
    throw new Error(`custom id is ${id.length} characters; Discord allows ${MAX_CUSTOM_ID_LENGTH}`);
  }
  return id;
}

/** Returns null for an empty id or one without an operation. Unknown operations are the router's call. */
export function decodeCustomId(id: string): { op: string; parts: string[] } | null {
  if (typeof id !== "string" || id.length === 0) return null;
  const [op, ...parts] = id.split(SEPARATOR);
  if (!op) return null;
  return { op, parts };
}
