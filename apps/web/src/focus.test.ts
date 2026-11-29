import { describe, expect, it } from "vitest";
import { keepHeadingFocus, SETTLE_MS, type FocusEnv, type Focusable, type HeadingRoot } from "./focus";

// A tiny fake DOM: elements that record focus, a document whose activeElement follows focus and falls to
// body when the focused element is removed, and a mutation observer the test triggers by hand.
class FakeElement implements Focusable {
  tabIndex = 0;
  isConnected = true;
  focusCount = 0;
  constructor(
    readonly name: string,
    private readonly doc: FakeDocument,
  ) {}
  focus() {
    this.focusCount++;
    this.doc.activeElement = this;
  }
  remove() {
    this.isConnected = false;
    if (this.doc.activeElement === this) this.doc.activeElement = this.doc.body;
  }
}

class FakeDocument {
  readonly body = { name: "body" };
  activeElement: unknown = this.body;
}

function setup() {
  const doc = new FakeDocument();
  let heading: FakeElement | null = new FakeElement("loading h1", doc);
  const root: HeadingRoot & FakeElement = Object.assign(new FakeElement("main", doc), {
    querySelector: () => heading,
  });
  let onChange: () => void = () => {};
  let disconnected = false;
  let timeout: (() => void) | null = null;
  let pointer: (() => void) | null = null;
  const env: FocusEnv = {
    document: doc,
    observe(_root, run) {
      onChange = run;
      return { disconnect: () => (disconnected = true) };
    },
    onPointer(run) {
      pointer = run;
      return () => (pointer = null);
    },
    setTimeout(run, ms) {
      expect(ms).toBe(SETTLE_MS);
      timeout = run;
      return 1;
    },
    clearTimeout() {
      timeout = null;
    },
  };
  return {
    doc,
    root,
    env,
    get heading() {
      return heading;
    },
    /** The page swaps its heading for another element, as ProjectRoute, RepoPage and IssuePage do. */
    replaceHeading(next: FakeElement | null) {
      heading?.remove();
      heading = next;
      onChange();
    },
    mutate: () => onChange(),
    fireTimeout: () => timeout?.(),
    firePointer: () => pointer?.(),
    get disconnected() {
      return disconnected;
    },
  };
}

describe("keepHeadingFocus", () => {
  it("focuses the loading heading at once", () => {
    const t = setup();
    const loading = t.heading!;
    keepHeadingFocus(t.root, t.env);
    expect(t.doc.activeElement).toBe(loading);
    expect(loading.tabIndex).toBe(-1);
  });

  it("moves focus to the loaded heading when the loading heading is unmounted", () => {
    const t = setup();
    keepHeadingFocus(t.root, t.env);
    const loaded = new FakeElement("loaded h1", t.doc);
    t.replaceHeading(loaded);
    expect(t.doc.activeElement).toBe(loaded);
    expect(loaded.tabIndex).toBe(-1);
  });

  it("follows more than one swap (route loading heading, then page loading heading, then the title)", () => {
    const t = setup();
    keepHeadingFocus(t.root, t.env);
    t.replaceHeading(new FakeElement("page loading h1", t.doc));
    const title = new FakeElement("title h1", t.doc);
    t.replaceHeading(title);
    expect(t.doc.activeElement).toBe(title);
  });

  it("moves from main to a heading that appears later", () => {
    const t = setup();
    t.replaceHeading(null);
    keepHeadingFocus(t.root, t.env);
    expect(t.doc.activeElement).toBe(t.root);
    const late = new FakeElement("late h1", t.doc);
    t.replaceHeading(late);
    expect(t.doc.activeElement).toBe(late);
  });

  it("leaves focus alone once the person has moved it", () => {
    const t = setup();
    keepHeadingFocus(t.root, t.env);
    const button = new FakeElement("button", t.doc);
    button.focus();
    t.replaceHeading(new FakeElement("loaded h1", t.doc));
    expect(t.doc.activeElement).toBe(button);
    expect(t.disconnected).toBe(true);
  });

  it("stops on a pointer press, on the settle timeout, and when the caller stops it", () => {
    for (const end of ["pointer", "timeout", "stop"] as const) {
      const t = setup();
      const stop = keepHeadingFocus(t.root, t.env);
      if (end === "pointer") t.firePointer();
      if (end === "timeout") t.fireTimeout();
      if (end === "stop") stop();
      expect(t.disconnected).toBe(true);
      const loaded = new FakeElement("loaded h1", t.doc);
      t.replaceHeading(loaded);
      expect(loaded.focusCount).toBe(0);
    }
  });
});
