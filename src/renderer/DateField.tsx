import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";

import {
  addMonths,
  formatIsoDate,
  monthGrid,
  monthName,
  parseIsoDate,
  todayLocal,
  WEEKDAY_INITIALS
} from "../shared/calendar.js";
import { usePopover } from "./usePopover.js";

/**
 * A date field with a calendar drawn in this window.
 *
 * `input[type="date"]` opens Chromium's own calendar: light-themed, its own
 * size, its own typography, and no way to change any of it. Inside a near-black
 * workspace it arrives like a window from another application.
 *
 * The value stays `yyyy-mm-dd`, so nothing downstream of this field changed.
 */
export function DateField({
  value,
  label,
  disabled = false,
  onChange
}: {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onChange: (iso: string) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const selected = parseIsoDate(value);
  const today = todayLocal();

  // The month on show is its own state: paging through the calendar must not
  // move the person's selection, and closing and reopening should return to the
  // month their date is in rather than wherever they browsed to.
  const [shown, setShown] = useState(() => ({
    year: (selected ?? today).year,
    month: (selected ?? today).month
  }));

  const hostRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  // Portalled: the meetings list scrolls, and a scroll container clips an
  // absolutely-positioned child.
  const placement = usePopover({ open, triggerRef, panelRef: popRef });

  useEffect(() => {
    if (!open) return;
    setShown({ year: (selected ?? today).year, month: (selected ?? today).month });
    // Only when the popover opens; re-syncing on every render would fight paging.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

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

  const todayIso = formatIsoDate(today);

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
        aria-label={`${label}${value === "" ? "" : `, ${value}`}`}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="dt-value">{value === "" ? "Pick a date" : value}</span>
        <CalendarDays size={13} strokeWidth={1.6} aria-hidden="true" />
      </button>

      {open &&
        !disabled &&
        createPortal(
          <div
            className="dt-pop glass"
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
          <div className="dt-month">
            <button
              type="button"
              className="dt-step"
              aria-label="Previous month"
              onClick={() => setShown((at) => addMonths(at, -1))}
            >
              <ChevronLeft size={13} strokeWidth={1.6} aria-hidden="true" />
            </button>
            <span aria-live="polite">
              {monthName(shown.month)} {shown.year}
            </span>
            <button
              type="button"
              className="dt-step"
              aria-label="Next month"
              onClick={() => setShown((at) => addMonths(at, 1))}
            >
              <ChevronRight size={13} strokeWidth={1.6} aria-hidden="true" />
            </button>
          </div>

          <div className="dt-week" aria-hidden="true">
            {WEEKDAY_INITIALS.map((initial, index) => (
              <span key={`${initial}-${index}`}>{initial}</span>
            ))}
          </div>

          <div className="dt-grid" role="grid" aria-label={`${monthName(shown.month)} ${shown.year}`}>
            {monthGrid(shown.year, shown.month).map((cell) => (
              <button
                key={cell.iso}
                type="button"
                role="gridcell"
                className="dt-day"
                data-outside={cell.inMonth ? undefined : ""}
                data-today={cell.iso === todayIso ? "" : undefined}
                data-chosen={cell.iso === value ? "" : undefined}
                aria-selected={cell.iso === value}
                aria-label={cell.iso}
                onClick={() => {
                  onChange(cell.iso);
                  setOpen(false);
                }}
              >
                {cell.date.day}
              </button>
            ))}
          </div>
          </div>,
          document.body
        )}
    </div>
  );
}
