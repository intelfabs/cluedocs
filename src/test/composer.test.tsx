import { createRef } from "react";
import type { ComponentProps } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SearchComposer } from "../components/SearchComposer";
import type { SearchMode } from "../types";

type ComposerProps = ComponentProps<typeof SearchComposer>;

const globalScope: ComposerProps["scope"] = { kind: "global", searchable: 9 };

function setup(overrides: Partial<ComposerProps> = {}) {
  const onSubmit = vi.fn();
  const onQueryChange = vi.fn();
  const onModeChange = vi.fn();
  const onMatchCaseChange = vi.fn();
  const onGlobalSubmit = vi.fn();
  const onCancelEdit = vi.fn();
  const buildProps = (next: Partial<ComposerProps> = {}): ComposerProps => ({
    query: "social media post",
    onQueryChange,
    mode: "exact",
    onModeChange,
    matchCase: false,
    onMatchCaseChange,
    onSubmit,
    onGlobalSubmit,
    primaryLabel: "Find in all indexed documents",
    scope: globalScope,
    onCancelEdit,
    disabled: false,
    busy: false,
    inputRef: createRef<HTMLInputElement>(),
    ...overrides,
    ...next,
  });

  const view = render(<SearchComposer {...buildProps()} />);
  return {
    ...view,
    onSubmit,
    onQueryChange,
    onModeChange,
    onMatchCaseChange,
    onGlobalSubmit,
    onCancelEdit,
    rerenderWith: (next: Partial<ComposerProps> = {}) => {
      view.rerender(<SearchComposer {...buildProps(next)} />);
      return view;
    },
  };
}

function form() {
  return screen.getByRole("form", { name: "Search documents" });
}

describe("SearchComposer", () => {
  it("renders one compact toolbar with a static chip for global scope", () => {
    setup({ query: "", scope: globalScope });

    expect(
      screen.getByText("All 9 documents").closest(".composer-scope-chip"),
    ).toHaveClass("composer-scope-chip", "is-static");
    expect(
      screen.queryByRole("button", { name: /All 9 documents/ }),
    ).not.toBeInTheDocument();

    const input = screen.getByLabelText("Search query");
    expect(input).toHaveAttribute("id", "query-input");
    expect(input).toHaveAttribute("placeholder", "Type a word or phrase");
    expect(input).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText(/Ctrl\s*K/i)).not.toBeInTheDocument();

    const submit = screen.getByRole("button", {
      name: "Find in all indexed documents",
    });
    expect(submit).toBeDisabled();
    expect(submit).toHaveClass("composer-submit");
    expect(submit).toHaveAttribute("title", "Find in all indexed documents");
    expect(screen.getByRole("button", { name: "Exact phrase" })).toBeEnabled();
  });

  it("opens an accurate scope popover and closes it on outside click or Escape", () => {
    const view = setup({
      query: "",
      scope: {
        kind: "documents",
        count: 1,
        query: "speech",
        searchable: 9,
      },
      primaryLabel: "Find within this 1 document",
    });

    const trigger = screen.getByRole("button", { name: "Inside 1 document" });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    let dialog = screen.getByRole("dialog", { name: "Search scope" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls", dialog.id);
    expect(trigger).toHaveClass("is-open");

    const selected = within(dialog).getByRole("button", {
      name: /Inside 1 document/,
    });
    expect(selected).toHaveAttribute("aria-current", "true");
    expect(selected).toHaveClass("is-selected");
    expect(within(dialog).getByText("Matched by “speech”")).toBeInTheDocument();
    expect(
      within(dialog).getByText("All 9 searchable documents"),
    ).toBeInTheDocument();

    fireEvent.pointerDown(document.body);
    expect(
      screen.queryByRole("dialog", { name: "Search scope" }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    dialog = screen.getByRole("dialog", { name: "Search scope" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Search scope" }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    view.rerenderWith({
      scope: {
        kind: "documents",
        count: 31,
        query: "social media post",
        searchable: 1,
      },
      primaryLabel: "Find within these 31 documents",
    });
    const pluralTrigger = screen.getByRole("button", {
      name: "Inside 31 documents",
    });
    fireEvent.click(pluralTrigger);
    dialog = screen.getByRole("dialog", { name: "Search scope" });
    expect(
      within(dialog).getByText("Matched by “social media post”"),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText("All 1 searchable document"),
    ).toBeInTheDocument();
  });

  it("runs the existing global action from the scope popover and respects its disabled rules", () => {
    const view = setup({
      query: "social media post",
      scope: {
        kind: "documents",
        count: 31,
        query: "social media post",
        searchable: 50,
      },
      primaryLabel: "Find within these 31 documents",
    });

    const trigger = screen.getByRole("button", {
      name: "Inside 31 documents",
    });
    const openScopeMenu = () => {
      if (!screen.queryByRole("dialog", { name: "Search scope" })) {
        fireEvent.click(trigger);
      }
      return screen.getByRole("dialog", { name: "Search scope" });
    };

    fireEvent.click(trigger);
    let dialog = openScopeMenu();
    let globalButton = within(dialog).getByRole("button", {
      name: /Search entire library/,
    });
    expect(globalButton).toBeEnabled();
    fireEvent.click(globalButton);
    expect(view.onGlobalSubmit).toHaveBeenCalledTimes(1);
    expect(view.onSubmit).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", { name: "Search scope" }),
    ).not.toBeInTheDocument();

    view.rerenderWith({ query: "   " });
    dialog = openScopeMenu();
    globalButton = within(dialog).getByRole("button", {
      name: /Search entire library/,
    });
    expect(globalButton).toBeDisabled();
    fireEvent.click(globalButton);
    expect(view.onGlobalSubmit).toHaveBeenCalledTimes(1);

    view.rerenderWith({ query: "letter", busy: true });
    expect(
      screen.getByRole("button", { name: /Search entire library/ }),
    ).toBeDisabled();
    fireEvent.click(
      screen.getByRole("button", { name: /Search entire library/ }),
    );
    expect(view.onGlobalSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Searching…");

    view.rerenderWith({
      query: "letter",
      busy: false,
      disabled: true,
      disabledMessage: "Locked while indexing.",
    });
    expect(
      screen.queryByRole("dialog", { name: "Search scope" }),
    ).not.toBeInTheDocument();
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(
      screen.queryByRole("dialog", { name: "Search scope" }),
    ).not.toBeInTheDocument();
    expect(view.onGlobalSubmit).toHaveBeenCalledTimes(1);
  });

  it("keeps zero-match scopes accurate while disabling narrowing", () => {
    setup({
      query: "zzzznotfound",
      scope: {
        kind: "documents",
        count: 0,
        query: "zzzznotfound",
        searchable: 9,
      },
      primaryLabel: "No documents to narrow inside",
    });

    const trigger = screen.getByRole("button", { name: "Inside 0 documents" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Search scope" });
    expect(
      within(dialog).getByRole("button", { name: /Inside 0 documents/ }),
    ).toHaveTextContent("Matched by “zzzznotfound”");
    expect(
      within(dialog).getByRole("button", { name: /Search entire library/ }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "No documents to narrow inside" }),
    ).toBeDisabled();
  });

  it("offers mode and match-case options in a popover with complete helper copy", () => {
    const view = setup({ query: "invit*", mode: "prefix" });

    const trigger = screen.getByRole("button", { name: "Word family" });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByText(/Matches words starting with/i),
    ).not.toBeInTheDocument();

    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", {
      name: "Search mode and options",
    });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveClass("is-open");
    expect(within(dialog).getByText("Search mode")).toBeInTheDocument();

    const exact = within(dialog).getByRole("radio", { name: "Exact phrase" });
    const family = within(dialog).getByRole("radio", { name: "Word family" });
    expect(exact).not.toBeChecked();
    expect(family).toBeChecked();

    const exactDescription = document.getElementById(
      exact.getAttribute("aria-describedby") ?? "",
    );
    expect(exactDescription).toHaveTextContent(
      "Whole words, in order. Ignores letter case and whitespace differences, but not plurals, word endings, or hyphens.",
    );
    const familyDescription = document.getElementById(
      family.getAttribute("aria-describedby") ?? "",
    );
    expect(familyDescription).toHaveTextContent(
      "Matches words starting with invit",
    );
    expect(familyDescription).toHaveTextContent(
      "invite, invited, inviting, invitation",
    );
    expect(familyDescription).toHaveTextContent(
      "This is prefix matching, not AI or semantic search.",
    );

    fireEvent.click(exact);
    expect(view.onModeChange).toHaveBeenCalledWith("exact");

    const matchCase = within(dialog).getByRole("checkbox", {
      name: "Match case",
    });
    expect(matchCase).not.toBeChecked();
    expect(
      document.getElementById(matchCase.getAttribute("aria-describedby") ?? ""),
    ).toHaveTextContent("Distinguish uppercase from lowercase.");
    fireEvent.click(matchCase);
    expect(view.onMatchCaseChange).toHaveBeenCalledWith(true);
    expect(dialog).toBeInTheDocument();

    view.rerenderWith({ mode: "exact", matchCase: true, query: "letter*" });
    const updatedTrigger = screen.getByRole("button", {
      name: /Exact phrase.*match case on/i,
    });
    expect(updatedTrigger).toHaveTextContent("Exact phrase");
    expect(updatedTrigger).toHaveAttribute(
      "title",
      "Search mode and options · Match case on",
    );
    expect(screen.getByText("Aa")).toHaveClass("composer-aa");

    const stillOpen = screen.getByRole("dialog", {
      name: "Search mode and options",
    });
    expect(
      within(stillOpen).getByRole("radio", { name: "Exact phrase" }),
    ).toBeChecked();
    expect(
      within(stillOpen).getByRole("checkbox", { name: "Match case" }),
    ).toBeChecked();
    const updatedFamily = within(stillOpen).getByRole("radio", {
      name: "Word family",
    });
    expect(
      document.getElementById(updatedFamily.getAttribute("aria-describedby") ?? ""),
    ).toHaveTextContent("Matches words starting with letter");

    fireEvent.keyDown(stillOpen, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Search mode and options" }),
    ).not.toBeInTheDocument();
    expect(updatedTrigger).toHaveFocus();

    fireEvent.click(updatedTrigger);
    expect(
      screen.getByRole("dialog", { name: "Search mode and options" }),
    ).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(
      screen.queryByRole("dialog", { name: "Search mode and options" }),
    ).not.toBeInTheDocument();
  });

  it("submits with Enter and blocks empty, whitespace, busy, and zero-match submits", () => {
    const view = setup({
      primaryLabel: "Find within these 31 documents",
      scope: {
        kind: "documents",
        count: 31,
        query: "social media post",
        searchable: 50,
      },
    });

    const input = screen.getByLabelText("Search query");
    const submit = screen.getByRole("button", {
      name: "Find within these 31 documents",
    });
    expect(submit).toBeEnabled();
    expect(submit).toHaveAttribute("title", "Find within these 31 documents");

    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    expect(view.onSubmit).toHaveBeenCalledTimes(1);
    fireEvent.submit(form());
    expect(view.onSubmit).toHaveBeenCalledTimes(2);

    view.rerenderWith({ query: "   " });
    expect(submit).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    fireEvent.submit(form());
    expect(view.onSubmit).toHaveBeenCalledTimes(2);

    view.rerenderWith({ query: "letter", busy: true });
    expect(
      screen.getByRole("button", { name: "Find within these 31 documents" }),
    ).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Searching…");
    expect(form().querySelector(".composer-submit .spin")).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    fireEvent.submit(form());
    expect(view.onSubmit).toHaveBeenCalledTimes(2);

    view.rerenderWith({
      query: "letter",
      busy: false,
      scope: {
        kind: "documents",
        count: 0,
        query: "zzzznotfound",
        searchable: 50,
      },
      primaryLabel: "No documents to narrow inside",
    });
    expect(
      screen.getByRole("button", { name: "No documents to narrow inside" }),
    ).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    fireEvent.submit(form());
    expect(view.onSubmit).toHaveBeenCalledTimes(2);
  });

  it("shows the clear control for a non-empty query and focuses the toolbar only for input focus", () => {
    const view = setup({ query: "social", scope: globalScope });
    const input = screen.getByLabelText("Search query");
    const root = form();

    expect(root).not.toHaveClass("is-input-focused");
    fireEvent.focus(input);
    expect(root).toHaveClass("is-input-focused");

    const clear = screen.getByRole("button", { name: "Clear search query" });
    fireEvent.click(clear);
    expect(view.onQueryChange).toHaveBeenCalledWith("");
    expect(input).toHaveFocus();
    fireEvent.blur(input);
    expect(root).not.toHaveClass("is-input-focused");

    view.rerenderWith({ query: "" });
    expect(
      screen.queryByRole("button", { name: "Clear search query" }),
    ).not.toBeInTheDocument();

    view.rerenderWith({
      query: "kept",
      disabled: true,
      disabledMessage: "Locked while indexing.",
    });
    expect(
      screen.getByRole("button", { name: "Clear search query" }),
    ).toBeDisabled();
  });

  it("shows the editing note, static scope chip, and working Cancel edit action", () => {
    const view = setup({
      query: "social media post",
      scope: { kind: "editing", count: 12 },
      primaryLabel: "Update this search",
    });

    expect(
      screen.getByText("Same scope · 12 documents").closest(".composer-scope-chip"),
    ).toHaveClass("composer-scope-chip", "is-static");
    expect(
      screen.queryByRole("button", { name: /Same scope/ }),
    ).not.toBeInTheDocument();
    expect(form()).toHaveClass("is-editing");
    expect(
      screen.getByRole("button", { name: "Update this search" }),
    ).toBeEnabled();

    const note = screen.getByText(
      /Recomputes this search and its descendants/i,
    );
    expect(note).toHaveTextContent(
      "Other branches stay untouched, and Undo restores the previous results.",
    );
    expect(note).toHaveClass("composer-note-text");
    const describedBy = screen
      .getByLabelText("Search query")
      .getAttribute("aria-describedby")
      ?.split(" ") ?? [];
    expect(
      describedBy.some((id) =>
        document.getElementById(id)?.textContent?.includes("Recomputes"),
      ),
    ).toBe(true);
    expect(form().querySelector(".composer-note-icon")).not.toBeNull();

    const cancel = screen.getByRole("button", { name: "Cancel edit" });
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    expect(view.onCancelEdit).toHaveBeenCalledTimes(1);

    view.rerenderWith({ busy: true });
    expect(screen.getByRole("button", { name: "Cancel edit" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Searching…");

    view.rerenderWith({
      busy: false,
      scope: { kind: "editing", count: 1 },
    });
    expect(screen.getByText("Same scope · 1 document")).toBeInTheDocument();
  });

  it("keeps disabled feedback visible below the row and prevents disabled triggers from opening", () => {
    const message =
      "Indexing is in progress. Search becomes available as soon as this refresh finishes.";
    const view = setup({
      query: "",
      scope: {
        kind: "documents",
        count: 5,
        query: "post",
        searchable: 9,
      },
      primaryLabel: "Find within these 5 documents",
      disabled: true,
      disabledMessage: message,
    });

    const root = form();
    const disabledMessage = screen.getByText(message);
    expect(disabledMessage).toBeVisible();
    expect(disabledMessage).toHaveClass("composer-disabled-message");

    const input = screen.getByLabelText("Search query");
    expect(input).toBeDisabled();
    expect(input).toHaveAttribute("aria-describedby", disabledMessage.id);
    expect(document.getElementById(disabledMessage.id)).toBe(disabledMessage);

    const scopeTrigger = screen.getByRole("button", {
      name: "Inside 5 documents",
    });
    expect(scopeTrigger).toBeDisabled();
    fireEvent.click(scopeTrigger);
    expect(
      screen.queryByRole("dialog", { name: "Search scope" }),
    ).not.toBeInTheDocument();

    const modeTrigger = screen.getByRole("button", { name: "Exact phrase" });
    expect(modeTrigger).toBeDisabled();
    fireEvent.click(modeTrigger);
    expect(
      screen.queryByRole("dialog", { name: "Search mode and options" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Find within these 5 documents" }),
    ).toBeDisabled();

    fireEvent.submit(root);
    expect(view.onSubmit).not.toHaveBeenCalled();

    view.rerenderWith({ disabled: false, disabledMessage: undefined });
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Inside 5 documents" }),
    ).toBeEnabled();
  });

  it("uses the word-family placeholder without an example phrase in the field", () => {
    const view = setup({
      query: "",
      mode: "exact" as SearchMode,
      scope: globalScope,
    });
    const exactInput = screen.getByPlaceholderText("Type a word or phrase");
    expect(exactInput).toHaveAttribute("placeholder", "Type a word or phrase");
    expect(exactInput.getAttribute("placeholder")).not.toMatch(
      /e\.g\.|social media post/i,
    );

    view.rerenderWith({ mode: "prefix", query: "" });
    const prefixInput = screen.getByPlaceholderText(
      "Type a word or word start",
    );
    expect(prefixInput).toHaveAttribute(
      "placeholder",
      "Type a word or word start",
    );
    expect(prefixInput.getAttribute("placeholder")).not.toMatch(
      /e\.g\.|invit|social media post/i,
    );
  });
});
