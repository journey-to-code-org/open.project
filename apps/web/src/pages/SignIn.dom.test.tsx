// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectNoAxeViolations } from "../test-dom";
import { SignIn } from "./SignIn";

afterEach(cleanup);

describe("SignIn", () => {
  it("says what open.project is, links the GitHub sign-in, and passes axe", async () => {
    const { container } = render(<SignIn error={null} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/One source of truth/);
    expect(screen.getByRole("link", { name: "Sign in with GitHub" }).getAttribute("href")).toBe("/auth/github/login");
    expect(screen.getByRole("figure", { name: /GitHub in the middle/ })).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "GitHub is the record",
      "Work where your team already is",
      "From idea to shipped",
    ]);
    expect(screen.queryByRole("alert")).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("shows why a sign-in did not finish", () => {
    render(<SignIn error="You declined the GitHub sign-in." />);
    expect(screen.getByRole("alert").textContent).toBe("You declined the GitHub sign-in.");
  });
});
