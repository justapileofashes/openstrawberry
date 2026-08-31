import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Clock } from "lucide-react";

import { formatClock, HOURS, QUARTER_MINUTES } from "../shared/calendar.js";
import { usePopover } from "./usePopover.js";

/**
 * A time field with its own two-column popover.
 *
 * Hours down one side, quarter hours down the other. Quarter hours rather than
 * sixty minutes because a schedule this application can only honour while it is
 * open does not need a precision it cannot keep - and four rows are read at a
 * glance where sixty are a scroll.
 *
 * The value is minutes since midnight, which is what the schedule already
 * stores; the `hh:mm` string never becomes the source of truth.
 */
export function TimeField({
  minuteOfDay,
  label,
  disabled = false,
  onChange
}: {
  readonly minuteOfDay: number;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onChange: (minuteOfDay: number) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  // Portalled, for the same reason as the others: the workflow form scrolls.
  const placement = usePopover({ open, triggerRef, panelRef: popRef });

  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;

  useEffect(() => {
    if (!open) return;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && hostRef.current?.contains(target) === true) return;
      // Portalled out of the host, so the panel needs its own check.
      if (target instanceof Node && popRef.current?.contains(target) === true) return;
      setOpen(false);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  /*
   * The chosen row is scrolled into view when the popover opens rather than on
   * every render: the hour column is a day long, and a schedule at nine in the
   * evening would otherwise open showing midnight.
   */
  const hourColumn = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    hourColumn.current?.querySelector("[data-chosen]")?.scrollIntoView({ block: "center" });
  }, [open]);

  return (
    <div className="dt-host" ref={hostRef}>
      <button
        type="button"
        className="dt-trigger"
        ref={triggerRef}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-label={`${label}, ${formatClock(minuteOfDay)}`}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="dt-value">{formatClock(minuteOfDay)}</span>
        <Clock size={13} strokeWidth={1.6} aria-hidden="true" />
      </button>

      {open &&
        !disabled &&
        createPortal(
          <div
            className="dt-pop dt-pop-time glass"
            id={popId}
            role="dialog"
            aria-label={label}
            ref={popRef}
            style={{
              top: placement?.top ?? 0,
              left: placement?.left ?? 0,
              visibility: placement === null ? "hidden" : undefined
            }}
          >
          <div className="dt-col" ref={hourColumn} role="listbox" aria-label="Hour">
            {HOURS.map((value) => (
              <button
                key={value}
                type="button"
                role="option"
                aria-selected={value === hour}
                className="dt-slot"
                data-chosen={value === hour ? "" : undefined}
                onClick={() => onChange(value * 60 + minute)}
              >
                {String(value).padStart(2, "0")}
              </button>
            ))}
          </div>

          <div className="dt-col" role="listbox" aria-label="Minute">
            {QUARTER_MINUTES.map((value) => (
              <button
                key={value}
                type="button"
                role="option"
                aria-selected={value === minute}
                className="dt-slot"
                data-chosen={value === minute ? "" : undefined}
                onClick={() => onChange(hour * 60 + value)}
              >
                {String(value).padStart(2, "0")}
              </button>
            ))}
          </div>
          </div>,
          document.body
        )}
    </div>
  );
}
