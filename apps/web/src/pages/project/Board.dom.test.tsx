// @vitest-environment jsdom
import type { Project, ProjectItem } from "@open-project/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../api";
import { expectNoAxeViolations, shimPopoverMethods } from "../../test-dom";
import { Board } from "./Board";
import type { ProjectOps } from "./ops";

// Writes go through the api module, replaced with stubs so no request is sent.
vi.mock("../../api", () => ({ moveItem: vi.fn(), setStatus: vi.fn(), setField: vi.fn(), clearField: vi.fn(), createDraft: vi.fn() }));

shimPopoverMethods();

const STATUS = { id: "F_STATUS", options: [{ id: "s_todo", name: "Todo" }, { id: "s_done", name: "Done" }] };

function issue(id: string, title: string, statusId: string | null): ProjectItem {
  const status = STATUS.options.find((o) => o.id === statusId) ?? null;
  return {
    id,
    status,
    content: { type: "ISSUE", id: `I_${id}`, number: 7, title, url: "https://github.com/acme/app/issues/7", state: "OPEN", repository: "acme/app", labels: [], milestone: null },
    assignees: [{ id: "U1", login: "octocat" }],
    fields: status ? [{ fieldId: "F_STATUS", name: "Status", dataType: "SINGLE_SELECT", value: status.id, display: status.name }] : [],
  };
}

const ITEMS = [issue("A", "First", "s_todo"), issue("B", "Second", "s_todo"), issue("C", "Third", "s_done")];
const PROJECT: Project = {
  id: "PVT_1",
  number: 1,
  title: "Roadmap",
  url: "https://github.com/orgs/acme/projects/1",
  closed: false,
  public: false,
  owner: "acme",
  status: STATUS,
  fields: [{ id: "F_STATUS", name: "Status", dataType: "SINGLE_SELECT", options: STATUS.options }],
  items: ITEMS,
};

const run = vi.fn<ProjectOps["run"]>();
const openItem = vi.fn<ProjectOps["openItem"]>();
const ops: ProjectOps = { run, openItem };

beforeEach(() => {
  vi.resetAllMocks();
  run.mockImplementation(async (_done, write) => (await write(), null));
});
afterEach(cleanup);

function renderBoard() {
  return render(<Board project={PROJECT} items={ITEMS} group="status" ops={ops} pendingTitles={{}} projectPublic={false} />);
}

/**
 * Picks an item from a card's actions menu (a Zubra dropdown-menu), as a person does: opens it with its button and
 * clicks the item. The component's own `itemselect` is what reaches the board: Zubra stops a same-named event that
 * the component didn't fire, so a test can't fake it from outside.
 */
function pick(cardTitle: string, itemName: string) {
  const card = screen.getByRole("article", { name: cardTitle });
  fireEvent.click(within(card).getByRole("button", { name: `Actions for ${cardTitle}` }));
  fireEvent.click(within(card).getByRole("menuitem", { name: itemName, hidden: true }));
}

/**
 * Drops a card on a column. kanban-column reads the card id from the drag data and works out where among the
 * cards it landed from the pointer; jsdom has no layout, so every drop lands after the column's last card.
 */
function dropOn(columnName: string, itemId: string) {
  const section = screen.getByRole("region", { name: columnName });
  const dataTransfer = { types: ["application/x-card"], getData: (type: string) => (type === "application/x-card" ? itemId : ""), dropEffect: "none" };
  fireEvent.dragOver(section, { dataTransfer });
  fireEvent.drop(section, { dataTransfer, clientY: 0 });
}

describe("Board", () => {
  it("shows a column's limit, and marks a column over it", async () => {
    render(
      <Board project={PROJECT} items={ITEMS} group="status" ops={ops} pendingTitles={{}} projectPublic={false} limits={[
        { fieldId: "F_STATUS", optionId: "s_todo", limit: 1 },
        { fieldId: "F_STATUS", optionId: "s_done", limit: 5 },
      ]} />,
    );
    const todo = await screen.findByRole("region", { name: "Todo" });
    expect(within(todo).getByText("over the limit of 1")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Done" })).getByText("limit 5")).toBeTruthy();
  });

  it("shows each column as a labelled Zubra kanban-column with its heading and count, and passes axe", async () => {
    const { container } = renderBoard();
    const todo = await screen.findByRole("region", { name: "Todo" });
    expect(todo.closest("kanban-column")).not.toBeNull();
    expect(within(todo).getByRole("heading", { name: "Todo" })).toBeTruthy();
    expect(within(todo).getAllByRole("article").map((a) => a.getAttribute("aria-labelledby") && a.textContent)).toHaveLength(2);
    expect(screen.getByRole("region", { name: "No status" })).toBeTruthy();
    await expectNoAxeViolations(container);
  });

  it("puts the actions menu on every card, named for the card", async () => {
    renderBoard();
    expect(await screen.findByRole("button", { name: "Actions for First" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Actions for Third" })).toBeTruthy();
  });

  it("moves a card to another column from the menu, as the signed-in person", async () => {
    renderBoard();
    await screen.findByRole("button", { name: "Actions for First" });
    pick("First", "Move to Done");
    await waitFor(() => expect(api.setStatus).toHaveBeenCalledWith("PVT_1", "A", "F_STATUS", "s_done"));
    expect(run).toHaveBeenCalledWith('Moved "First" to Done', expect.any(Function), { itemId: "A", control: "actions" });
  });

  it("moves a card down inside its column from the menu", async () => {
    renderBoard();
    await screen.findByRole("button", { name: "Actions for First" });
    pick("First", "Move down");
    await waitFor(() => expect(api.moveItem).toHaveBeenCalledWith("PVT_1", "A", "B"));
  });

  it("opens the editor from the menu", async () => {
    renderBoard();
    await screen.findByRole("button", { name: "Actions for Second" });
    pick("Second", "Edit…");
    expect(openItem).toHaveBeenCalledWith("B");
  });

  it("sets the field and the position when a card is dropped in another column", async () => {
    renderBoard();
    await screen.findByRole("region", { name: "Done" });
    dropOn("Done", "A");
    await waitFor(() => expect(api.moveItem).toHaveBeenCalledWith("PVT_1", "A", "C"));
    expect(api.setStatus).toHaveBeenCalledWith("PVT_1", "A", "F_STATUS", "s_done");
  });

  it("does nothing when a card is dropped where it already is", async () => {
    renderBoard();
    await screen.findByRole("region", { name: "Todo" });
    dropOn("Todo", "B");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(run).not.toHaveBeenCalled();
  });

  it("adds a draft straight into a column: creates it, then sets that column's status", async () => {
    vi.mocked(api.createDraft).mockResolvedValue({ id: "PVTI_new" } as ProjectItem);
    renderBoard();
    fireEvent.click(await screen.findByRole("button", { name: "Add a draft to Done" }));
    const form = screen.getByRole("form", { name: "Add a draft to Done" });
    fireEvent.change(within(form).getByLabelText("Draft title for Done"), { target: { value: "Ship it" } });
    fireEvent.submit(form);
    await waitFor(() => expect(api.setStatus).toHaveBeenCalledWith("PVT_1", "PVTI_new", "F_STATUS", "s_done"));
    expect(api.createDraft).toHaveBeenCalledWith("PVT_1", "Ship it", "", undefined);
    expect(run).toHaveBeenCalledWith('Draft "Ship it" added to Done', expect.any(Function));
  });

  it("adds a draft to No status with the create alone", async () => {
    vi.mocked(api.createDraft).mockResolvedValue({ id: "PVTI_new" } as ProjectItem);
    renderBoard();
    fireEvent.click(await screen.findByRole("button", { name: "Add a draft to No status" }));
    const form = screen.getByRole("form", { name: "Add a draft to No status" });
    fireEvent.change(within(form).getByLabelText("Draft title for No status"), { target: { value: "Idea" } });
    fireEvent.submit(form);
    await waitFor(() => expect(api.createDraft).toHaveBeenCalled());
    expect(api.setStatus).not.toHaveBeenCalled();
  });
});
