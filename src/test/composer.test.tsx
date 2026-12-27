import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SearchComposer } from "../components/SearchComposer";

describe("SearchComposer", () => {
  it("explains exact phrase semantics and submits with Enter", () => {
    const onSubmit = vi.fn();
    render(
      <SearchComposer
        query="social media post"
        onQueryChange={() => undefined}
        mode="exact"
        onModeChange={() => undefined}
        matchCase={false}
        onMatchCaseChange={() => undefined}
        onSubmit={onSubmit}
        primaryLabel="Find in all indexed documents"
        scopeEyebrow="First search"
        scopeTitle="All 9 searchable documents in Research"
        inputRef={createRef<HTMLInputElement>()}
      />,
    );
    expect(screen.getByText(/Whole words, in order/i)).toBeInTheDocument();
    fireEvent.submit(screen.getByRole("form", { name: "Search documents" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Find in all indexed documents" })).toBeEnabled();
  });

  it("shows the plain-language word family helper and both scope actions", () => {
    const onGlobal = vi.fn();
    render(
      <SearchComposer
        query="invit*"
        onQueryChange={() => undefined}
        mode="prefix"
        onModeChange={() => undefined}
        matchCase={false}
        onMatchCaseChange={() => undefined}
        onSubmit={() => undefined}
        onGlobalSubmit={onGlobal}
        primaryLabel="Find within these 31 documents"
        scopeEyebrow="Inside this search"
        scopeTitle="Inside 31 documents matched by “social media post”"
        inputRef={createRef<HTMLInputElement>()}
      />,
    );
    expect(screen.getByText(/Matches words starting with/i)).toBeInTheDocument();
    expect(screen.getByText(/prefix matching, not AI or semantic search/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Find within these 31 documents/i })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Search entire library" }));
    expect(onGlobal).toHaveBeenCalledTimes(1);
  });

  it("disables submit for whitespace-only queries", () => {
    render(
      <SearchComposer
        query="   "
        onQueryChange={() => undefined}
        mode="exact"
        onModeChange={() => undefined}
        matchCase={false}
        onMatchCaseChange={() => undefined}
        onSubmit={() => undefined}
        primaryLabel="Find in all indexed documents"
        scopeEyebrow="First search"
        scopeTitle="All 9 searchable documents in Research"
        inputRef={createRef<HTMLInputElement>()}
      />,
    );
    expect(screen.getByRole("button", { name: "Find in all indexed documents" })).toBeDisabled();
  });

  it("uses the plain-language placeholders with no example phrase", () => {
    const renderComposer = (mode: "exact" | "prefix") =>
      render(
        <SearchComposer
          query=""
          onQueryChange={() => undefined}
          mode={mode}
          onModeChange={() => undefined}
          matchCase={false}
          onMatchCaseChange={() => undefined}
          onSubmit={() => undefined}
          primaryLabel="Find in all indexed documents"
          scopeEyebrow="First search"
          scopeTitle="All 9 searchable documents in Research"
          inputRef={createRef<HTMLInputElement>()}
        />,
      );

    const exact = renderComposer("exact");
    const exactInput = screen.getByPlaceholderText("Type a word or phrase");
    expect(exactInput).toHaveAttribute("placeholder", "Type a word or phrase");
    expect(exactInput.getAttribute("placeholder")).not.toMatch(/e\.g\.|social media post/i);
    expect(screen.getByText(/Whole words, in order/i)).toBeInTheDocument();
    exact.unmount();

    const prefix = renderComposer("prefix");
    const prefixInput = screen.getByPlaceholderText("Type a word or word start");
    expect(prefixInput).toHaveAttribute("placeholder", "Type a word or word start");
    expect(prefixInput.getAttribute("placeholder")).not.toMatch(/e\.g\.|invit|social media post/i);
    expect(screen.getByText(/Matches words starting with/i)).toBeInTheDocument();
    expect(prefix.unmount).toBeTypeOf("function");
    prefix.unmount();
  });
});
