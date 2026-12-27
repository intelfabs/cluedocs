export type ContextMenuKind = "branch" | "saved-search";

export interface ContextMenuModel {
  key: number;
  kind: ContextMenuKind;
  investigationId: string;
  stageId?: string;
  x: number;
  y: number;
  restoreFocus: HTMLElement | null;
}

export interface ResolvedContextMenuTrigger {
  kind: ContextMenuKind;
  id: string;
  investigationId?: string;
  trigger: HTMLElement;
  restoreFocus: HTMLElement | null;
}

export interface Point {
  x: number;
  y: number;
}

export interface MenuSize {
  width: number;
  height: number;
}

const TEXT_INPUT_TYPES = new Set([
  "text",
  "search",
  "password",
  "email",
  "url",
  "tel",
  "number",
]);

const CONTEXT_MENU_GUTTER = 8;

function elementFromTarget(target: EventTarget | null): Element | null {
  if (typeof Element !== "undefined" && target instanceof Element) return target;
  if (target && typeof target === "object" && "nodeType" in target) {
    const node = target as Node;
    if (node.nodeType === Node.TEXT_NODE) return node.parentElement;
  }
  return null;
}

/**
 * True only for real text-entry controls. Read-only text inputs and textareas
 * remain editable-menu surfaces; buttons, checkboxes, radios, selects, labels,
 * file inputs, disabled controls, and ordinary prose do not.
 */
export function isEditableTextTarget(target: EventTarget | null): boolean {
  const element = elementFromTarget(target);
  if (!element) return false;

  const input = element.closest("input");
  if (input) {
    if ((input as HTMLInputElement).disabled) return false;
    const type = (input as HTMLInputElement).type.toLowerCase();
    return TEXT_INPUT_TYPES.has(type);
  }

  const textarea = element.closest("textarea");
  if (textarea) return !(textarea as HTMLTextAreaElement).disabled;

  if (element.closest("button, select, option, label")) return false;
  const editable = element.closest("[contenteditable]");
  if (!editable) return false;
  const value = (editable.getAttribute("contenteditable") ?? "").trim().toLowerCase();
  return value !== "false" && editable.getAttribute("aria-disabled") !== "true";
}

/** Resolve the nearest opt-in row from the actual event target. */
export function resolveContextMenuTrigger(
  target: EventTarget | null,
): ResolvedContextMenuTrigger | null {
  if (isEditableTextTarget(target)) return null;
  const element = elementFromTarget(target);
  if (!element) return null;
  const trigger = element.closest<HTMLElement>("[data-context-menu]");
  if (!trigger) return null;

  if (trigger.dataset.contextMenu === "branch") {
    if (!trigger.classList.contains("tree-row")) return null;
    const stageId = trigger.dataset.stageId?.trim();
    if (!stageId) return null;
    const button = trigger.querySelector<HTMLButtonElement>("button.tree-step-button");
    if (
      !button ||
      button.disabled ||
      trigger.getAttribute("aria-disabled") === "true" ||
      button.getAttribute("aria-disabled") === "true"
    ) {
      return null;
    }
    return {
      kind: "branch",
      id: stageId,
      trigger,
      restoreFocus: button,
    };
  }

  if (trigger.dataset.contextMenu === "saved-search") {
    if (trigger.tagName !== "BUTTON") return null;
    const button = trigger as HTMLButtonElement;
    const investigationId = trigger.dataset.investigationId?.trim();
    if (!investigationId || button.disabled || button.getAttribute("aria-disabled") === "true") {
      return null;
    }
    return {
      kind: "saved-search",
      id: investigationId,
      investigationId,
      trigger,
      restoreFocus: button,
    };
  }
  return null;
}

/** Anchor a keyboard-opened menu to the focused row rather than stale mouse coordinates. */
export function anchorContextMenuToTrigger(trigger: HTMLElement): Point {
  const rect = trigger.getBoundingClientRect();
  return {
    x: Math.round(rect.left + Math.min(18, Math.max(0, rect.width / 3))),
    y: Math.round(rect.bottom),
  };
}

/**
 * Keep a measured fixed-position menu fully inside the viewport. An anchor
 * that would overflow right or bottom first flips to the opposite side of the
 * anchor, then clamps to a small gutter when neither side fits.
 */
export function positionContextMenu(
  anchor: Point,
  menu: MenuSize,
  viewport: MenuSize,
  gutter = CONTEXT_MENU_GUTTER,
): { left: number; top: number } {
  const maxLeft = Math.max(gutter, viewport.width - gutter - menu.width);
  const maxTop = Math.max(gutter, viewport.height - gutter - menu.height);
  let left = anchor.x;
  let top = anchor.y;
  if (left + menu.width + gutter > viewport.width) left = anchor.x - menu.width;
  if (top + menu.height + gutter > viewport.height) top = anchor.y - menu.height;
  return {
    left: Math.round(Math.min(Math.max(gutter, left), maxLeft)),
    top: Math.round(Math.min(Math.max(gutter, top), maxTop)),
  };
}
