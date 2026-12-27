import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { Trash2 } from "lucide-react";
import {
  positionContextMenu,
  type ContextMenuModel,
} from "../contextMenu";

interface ContextMenuProps {
  menu: ContextMenuModel;
  onAction: () => void;
  onClose: (restoreFocus?: boolean) => void;
}

export function ContextMenu({ menu, onAction, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRef = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState({ left: menu.x, top: menu.y });

  useLayoutEffect(() => {
    const node = menuRef.current;
    if (node) {
      const rect = node.getBoundingClientRect();
      const width = rect.width || node.offsetWidth || 208;
      const height = rect.height || node.offsetHeight || 46;
      const viewportWidth =
        window.innerWidth || document.documentElement.clientWidth || width;
      const viewportHeight =
        window.innerHeight || document.documentElement.clientHeight || height;
      setPosition(
        positionContextMenu(
          { x: menu.x, y: menu.y },
          { width, height },
          { width: viewportWidth, height: viewportHeight },
        ),
      );
    }
    itemRef.current?.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    const close = (restoreFocus: boolean) => onClose(restoreFocus);
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      // Clicking another interactive control should let that control take
      // focus (and right-click another row should open its own menu).
      const target = event.target instanceof Element ? event.target : null;
      const interactive = Boolean(
        target?.closest(
          "button, a[href], input, select, textarea, [contenteditable], [tabindex]",
        ),
      );
      close(!interactive);
    };
    const onScroll = (event: Event) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      close(true);
    };
    const onBlur = () => close(true);
    const onResize = () => close(true);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
    };
  }, [onClose]);

  const label = menu.kind === "branch" ? "Branch actions" : "Saved search actions";
  const itemLabel = menu.kind === "branch" ? "Delete branch…" : "Delete saved search…";

  const handleItemKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) onAction();
      return;
    }
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      event.preventDefault();
      event.stopPropagation();
      itemRef.current?.focus({ preventScroll: true });
    }
  };

  const suppressMouseContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
  };

  return createPortal(
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      aria-label={label}
      style={{ left: position.left, top: position.top }}
      onContextMenu={suppressMouseContextMenu}
    >
      <button
        ref={itemRef}
        type="button"
        className="context-menu-item"
        role="menuitem"
        onClick={onAction}
        onKeyDown={handleItemKeyDown}
        onKeyUp={(event) => {
          if (event.key === "Enter" || event.key === " ") event.preventDefault();
        }}
      >
        <Trash2 size={15} aria-hidden="true" />
        <span>{itemLabel}</span>
      </button>
    </div>,
    document.body,
  );
}
