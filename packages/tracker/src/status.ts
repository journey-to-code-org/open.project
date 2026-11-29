// Status categories (ADR 0012, D58). Names map by pattern, so a board's own column names need no configuration.
import type { StatusCategory } from "./types";

const DONE = /\b(done|complete|completed|closed|shipped|released|merged|cancell?ed)\b/i;
const IN_PROGRESS = /\b(in progress|progress|doing|active|started|review|testing|wip)\b/i;

/** Maps a GitHub Status option name, or a Jira or Linear status name, onto a category, by name pattern. */
export function categoryForStatusName(name: string): StatusCategory {
  const trimmed = name.trim().toLowerCase();
  if (trimmed === "") return "todo";
  if (DONE.test(trimmed)) return "done";
  if (IN_PROGRESS.test(trimmed)) return "in_progress";
  return "todo";
}

/** The first option whose name maps to this category, or null. */
export function optionForCategory<T extends { name: string }>(options: T[], category: StatusCategory): T | null {
  return options.find((option) => categoryForStatusName(option.name) === category) ?? null;
}
