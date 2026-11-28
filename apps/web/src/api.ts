import type { Project, ProjectItem, ProjectSummary } from "@open-project/core";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: init?.body ? { "content-type": "application/json", ...init.headers } : init?.headers,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data as T;
}

export const api = {
  me: () => call<{ githubId: number; login: string | null }>("/api/me"),
  logout: () => call("/auth/logout", { method: "POST" }),
  projects: (owner: string) =>
    call<{ projects: ProjectSummary[]; installed: boolean }>(`/api/owners/${encodeURIComponent(owner)}/projects`),
  project: (id: string) => call<Project>(`/api/projects/${encodeURIComponent(id)}`),
  createDraft: (projectId: string, title: string, body: string) =>
    call<ProjectItem>(`/api/projects/${encodeURIComponent(projectId)}/drafts`, {
      method: "POST",
      body: JSON.stringify({ title, body }),
    }),
  promote: (projectId: string, itemId: string, repo: string) =>
    call<ProjectItem>(`/api/projects/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}/promote`, {
      method: "POST",
      body: JSON.stringify({ repo }),
    }),
  setStatus: (projectId: string, itemId: string, fieldId: string, optionId: string) =>
    call<void>(`/api/projects/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}/status`, {
      method: "PUT",
      body: JSON.stringify({ fieldId, optionId }),
    }),
};
