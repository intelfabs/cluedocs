import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ContextMenu } from "../components/ContextMenu";
import {
  anchorContextMenuToTrigger,
  isEditableTextTarget,
  positionContextMenu,
  resolveContextMenuTrigger,
  type ContextMenuModel,
} from "../contextMenu";
import "../styles.css";

function menu(overrides: Partial<ContextMenuModel> = {}): ContextMenuModel {
  return {
    key: 1,
    kind: "branch",
    investigationId: "inv-1",
    stageId: "stage-child",
    x: 120,
    y: 90,
    restoreFocus: null,
    ...overrides,
  };
}

describe("context menu target predicates", () => {
  it("allows native editing only for real text-entry controls", () => {
    const { container } = render(
      <div>
        <input id="text" />
        <input id="search" type="search" />
        <input id="password" type="password" />
        <input id="email" type="email" />
        <input id="url" type="url" />
        <input id="tel" type="tel" />
        <input id="number" type="number" />
        <input id="readonly" readOnly defaultValue="read only" />
        <input id="disabled" disabled defaultValue="disabled" />
        <textarea id="textarea" defaultValue="notes" />
        <textarea id="textarea-readonly" readOnly defaultValue="notes" />
        <input id="checkbox" type="checkbox" />
        <input id="radio" type="radio" />
        <input id="file" type="file" />
        <select id="select">
          <option>One</option>
        </select>
        <button id="button">Button</button>
        <label id="label" htmlFor="text">
          Label
        </label>
        <p id="prose">Selectable prose is not an editor.</p>
        <div id="editable" contentEditable suppressContentEditableWarning>
          <span id="editable-child">Editable words</span>
        </div>
        <div id="not-editable" contentEditable="false" suppressContentEditableWarning>
          <span id="not-editable-child">Not editable</span>
        </div>
        <div id="editable-with-button" contentEditable suppressContentEditableWarning>
          <button id="button-inside-editor">Button</button>
        </div>
      </div>,
    );
    for (const id of [
      "text",
      "search",
      "password",
      "email",
      "url",
      "tel",
      "number",
      "readonly",
      "textarea",
      "textarea-readonly",
      "editable",
      "editable-child",
    ]) {
      expect(isEditableTextTarget(container.querySelector(`#${id}`)), id).toBe(true);
    }
    for (const id of [
      "disabled",
      "checkbox",
      "radio",
      "file",
      "select",
      "button",
      "label",
      "prose",
      "not-editable",
      "not-editable-child",
      "button-inside-editor",
    ]) {
      expect(isEditableTextTarget(container.querySelector(`#${id}`)), id).toBe(false);
    }
  });

  it("resolves only the nearest valid opt-in row and ignores disabled or empty targets", () => {
    const { container } = render(
      <div>
        <div className="tree-row">
          <button className="tree-root-button">All documents</button>
        </div>
        <div className="tree-row" data-context-menu="branch" data-stage-id="stage-parent">
          <button className="tree-step-button">
            <span id="parent-query">parent</span>
          </button>
        </div>
        <div className="tree-row" data-context-menu="branch" data-stage-id="stage-child">
          <button className="tree-step-button" disabled>
            <span id="child-query">child</span>
          </button>
        </div>
        <div className="tree-row" data-context-menu="branch" data-stage-id="   ">
          <button className="tree-step-button">
            <span id="empty-id">empty</span>
          </button>
        </div>
        <button
          className="sidebar-item investigation-item"
          data-context-menu="saved-search"
          data-investigation-id="inv-saved"
        >
          <span id="saved-label">Saved search</span>
        </button>
        <button
          className="sidebar-item investigation-item"
          data-context-menu="saved-search"
          data-investigation-id="inv-disabled"
          disabled
        >
          Disabled saved search
        </button>
        <input id="editor" defaultValue="text" />
      </div>,
    );

    expect(resolveContextMenuTrigger(container.querySelector("#parent-query"))).toMatchObject({
      kind: "branch",
      id: "stage-parent",
    });
    expect(resolveContextMenuTrigger(container.querySelector("#parent-query"))?.restoreFocus).toBe(
      container.querySelector("#parent-query")?.closest("button"),
    );
    expect(resolveContextMenuTrigger(container.querySelector("#child-query"))).toBeNull();
    expect(resolveContextMenuTrigger(container.querySelector("#empty-id"))).toBeNull();
    expect(resolveContextMenuTrigger(container.querySelector(".tree-root-button"))).toBeNull();
    expect(resolveContextMenuTrigger(container.querySelector("#saved-label"))).toMatchObject({
      kind: "saved-search",
      id: "inv-saved",
      investigationId: "inv-saved",
    });
    expect(resolveContextMenuTrigger(container.querySelectorAll("button")[2])).toBeNull();
    expect(resolveContextMenuTrigger(container.querySelector("#editor"))).toBeNull();
  });

  it("clamps and flips a measured menu inside the viewport", () => {
    const size = { width: 200, height: 44 };
    const viewport = { width: 800, height: 600 };
    expect(positionContextMenu({ x: 100, y: 120 }, size, viewport)).toEqual({
      left: 100,
      top: 120,
    });
    expect(positionContextMenu({ x: 790, y: 120 }, size, viewport)).toEqual({
      left: 590,
      top: 120,
    });
    expect(positionContextMenu({ x: 100, y: 590 }, size, viewport)).toEqual({
      left: 100,
      top: 546,
    });
    const corner = positionContextMenu({ x: 799, y: 599 }, size, viewport);
    expect(corner.left).toBeGreaterThanOrEqual(8);
    expect(corner.top).toBeGreaterThanOrEqual(8);
    expect(corner.left + size.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(corner.top + size.height).toBeLessThanOrEqual(viewport.height - 8);
    expect(positionContextMenu({ x: 10, y: 10 }, { width: 1200, height: 900 }, viewport)).toEqual({
      left: 8,
      top: 8,
    });
  });

  it("anchors a keyboard menu to the row bounds", () => {
    const target = document.createElement("div");
    target.getBoundingClientRect = () =>
      ({ left: 20, top: 100, width: 180, height: 30, right: 200, bottom: 130 }) as DOMRect;
    expect(anchorContextMenuToTrigger(target)).toEqual({ x: 38, y: 130 });
  });
});

describe("ContextMenu", () => {
  it("renders one accessible destructive item through document.body, focuses it, and invokes it", () => {
    const onAction = vi.fn();
    const onClose = vi.fn();
    const { container } = render(
      <div data-testid="app-root">
        <ContextMenu menu={menu()} onAction={onAction} onClose={onClose} />
      </div>,
    );
    const menuNode = screen.getByRole("menu", { name: "Branch actions" });
    expect(container.contains(menuNode)).toBe(false);
    expect(menuNode.parentElement).toBe(document.body);
    expect(menuNode).toHaveClass("context-menu");
    expect(menuNode.querySelector(".lucide-trash2")).not.toBeNull();
    const item = screen.getByRole("menuitem", { name: "Delete branch…" });
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    expect(item).toHaveFocus();
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
      fireEvent.keyDown(item, { key });
      expect(item).toHaveFocus();
    }
    fireEvent.click(item);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("uses saved-search naming and invokes from Enter or Space with one item", () => {
    const onAction = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(
      <ContextMenu
        menu={menu({ kind: "saved-search", stageId: undefined })}
        onAction={onAction}
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("menu", { name: "Saved search actions" })).toBeInTheDocument();
    const item = screen.getByRole("menuitem", { name: "Delete saved search…" });
    fireEvent.keyDown(item, { key: "Enter" });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <ContextMenu
        menu={menu({ key: 2, kind: "saved-search", stageId: undefined })}
        onAction={onAction}
        onClose={onClose}
      />,
    );
    const second = screen.getByRole("menuitem", { name: "Delete saved search…" });
    second.focus();
    fireEvent.keyDown(second, { key: " " });
    expect(onAction).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes without action for Escape, Tab, window blur, resize, and ancestor scroll", () => {
    const onClose = vi.fn();
    render(
      <div data-testid="sidebar-scroller">
        <ContextMenu menu={menu()} onAction={vi.fn()} onClose={onClose} />
      </div>,
    );
    const item = screen.getByRole("menuitem");
    act(() => {
      fireEvent.keyDown(item, { key: "Escape" });
    });
    expect(onClose).toHaveBeenLastCalledWith(true);
    act(() => {
      fireEvent.keyDown(item, { key: "Tab" });
    });
    expect(onClose).toHaveBeenLastCalledWith(true);
    act(() => {
      fireEvent.scroll(screen.getByTestId("sidebar-scroller"));
    });
    expect(onClose).toHaveBeenLastCalledWith(true);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(onClose).toHaveBeenLastCalledWith(true);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(onClose).toHaveBeenLastCalledWith(true);
    expect(onClose).toHaveBeenCalledTimes(5);
  });

  it("ignores pointer-down inside the menu but closes on outside pointer-down", () => {
    const onAction = vi.fn();
    const onClose = vi.fn();
    render(
      <div>
        <button data-testid="outside-button">Outside</button>
        <div data-testid="outside-plain">Plain background</div>
        <ContextMenu menu={menu()} onAction={onAction} onClose={onClose} />
      </div>,
    );
    const item = screen.getByRole("menuitem");
    fireEvent.pointerDown(item);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(item);
    expect(onAction).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(screen.getByTestId("outside-plain"));
    expect(onClose).toHaveBeenLastCalledWith(true);
    fireEvent.pointerDown(screen.getByTestId("outside-button"));
    expect(onClose).toHaveBeenLastCalledWith(false);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("measures and clamps the fixed portal menu to the viewport on open", () => {
    const previousWidth = window.innerWidth;
    const previousHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
    try {
      render(
        <ContextMenu
          menu={menu({ x: 795, y: 595 })}
          onAction={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      const menuNode = screen.getByRole("menu");
      const left = Number.parseFloat(menuNode.style.left);
      const top = Number.parseFloat(menuNode.style.top);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(top).toBeGreaterThanOrEqual(8);
      // jsdom gives zero-sized layout, so the component's measured fallback is 208x46.
      expect(left).toBeLessThanOrEqual(800 - 8 - 208);
      expect(top).toBeLessThanOrEqual(600 - 8 - 46);
      expect(menuNode).toHaveStyle({ position: "fixed" });
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previousWidth });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: previousHeight });
    }
  });
});
