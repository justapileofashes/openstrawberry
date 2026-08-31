import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

import { isTypeaheadKey, nextOptionIndex, TYPEAHEAD_RESET_MS, typeaheadIndex } from "./listbox.js";
import { usePopover } from "./usePopover.js";

export interface SelectOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

/**
 * A select whose list is drawn in this window.
 *
 * The closed field was already styled; the list Windows opened over it was not,
 * and no amount of CSS reaches it - `option` accepts a colour on some platforms,
 * a font on fewer, and the popup's frame on none.
 *
 * The trade is real and worth stating: a native popup can extend past the edge
 * of the window, and this one cannot. So it flips above the field when there is
 * more room up there, which is the same thing the platform does for the same
 * reason.
 */
export function SelectField<T extends string>({
  value,
  options,
  label,
  disabled = false,
  onChange
}: {
  readonly value: T;
  readonly options: readonly SelectOption<T>[];
  readonly label: string;
  readonly disabled?: boolean;
  readonly onChange: (value: T) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const hostRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const typed = useRef<{ buffer: string; at: number }>({ buffer: "", at: 0 });
  const listId = useId();

  const placement = usePopover({ open, triggerRef, panelRef: listRef, align: "stretch" });

  const selected = options.findIndex((option) => option.value === value);
  const current = options[selected];

  const close = useCallback((restoreFocus: boolean): void => {
    setOpen(false);
    setActive(-1);
    typed.current = { buffer: "", at: 0 };
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const commit = useCallback(
    (index: number): void => {
      const option = options[index];
      if (option !== undefined) onChange(option.value);
      close(true);
    },
    [close, onChange, options]
  );

  const openList = useCallback((): void => {
    setActive(selected);
    setOpen(true);
  }, [selected]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && hostRef.current?.contains(target) === true) return;
      // The list is portalled out of the host, so it needs its own check: a
      // click on an option would otherwise read as a click outside.
      if (target instanceof Node && listRef.current?.contains(target) === true) return;
      close(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [open, close]);

  // Keep the highlighted row in view when the arrows walk past the fold.
  useEffect(() => {
    if (!open || active < 0) return;
    listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (disabled) return;

    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openList();
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      commit(active < 0 ? selected : active);
      return;
    }
    if (event.key === "Tab") {
      close(false);
      return;
    }

    const moved = nextOptionIndex(active, options.length, event.key);
    if (moved !== null) {
      event.preventDefault();
      setActive(moved);
      return;
    }

    if (isTypeaheadKey(event)) {
      const now = Date.now();
      const buffer =
        now - typed.current.at > TYPEAHEAD_RESET_MS ? event.key : typed.current.buffer + event.key;
      typed.current = { buffer, at: now };

      const found = typeaheadIndex(
        options.map((option) => option.label),
        buffer,
        active
      );
      if (found !== null) setActive(found);
    }
  };

  return (
    <div className="sel-host" ref={hostRef}>
      <button
        type="button"
        ref={triggerRef}
        className="sel-trigger"
        disabled={disabled}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={label}
        onClick={() => (open ? close(false) : openList())}
        onKeyDown={onKeyDown}
      >
        <span className="sel-value">{current?.label ?? ""}</span>
        <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
      </button>

      {/*
        Portalled to the document rather than nested in the field. Every place
        this control is used sits inside something with `overflow-y: auto` - the
        provider dialog's body, the settings panel, the meetings list - and an
        absolutely-positioned panel is clipped by its scroll container. The
        native popup escaped the window entirely; this is how that is kept.
      */}
      {open &&
        createPortal(
          <div
            className="sel-list glass"
            id={listId}
            role="listbox"
            aria-label={label}
            ref={listRef}
            data-above={placement?.above === true ? "" : undefined}
            style={{
              top: placement?.top ?? 0,
              left: placement?.left ?? 0,
              width: triggerRef.current?.offsetWidth,
              maxHeight: placement?.maxHeight,
              visibility: placement === null ? "hidden" : undefined
            }}
          >
            {options.map((option, index) => (
              <div
                key={option.value}
                role="option"
                aria-selected={option.value === value}
                className="sel-option"
                data-active={index === active ? "" : undefined}
                onPointerEnter={() => setActive(index)}
                onClick={() => commit(index)}
              >
                <span>{option.label}</span>
                {option.value === value && <Check size={13} strokeWidth={2} aria-hidden="true" />}
              </div>
            ))}
          </div>,
          document.body
        )}
    </div>
  );
}
