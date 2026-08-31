import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Pipette } from "lucide-react";

import {
  fromHsv,
  normalizeHex,
  parseHex,
  SPECULAR_TONES,
  toHex,
  toHsv,
  type Hsv
} from "../shared/color.js";
import { useFocusTrap } from "./focus-trap.js";
import { usePopover } from "./usePopover.js";

/**
 * The colour control, with its own popover instead of the platform dialog.
 *
 * `input[type="color"]` was styled down to a neat swatch and then opened a grey
 * Win32 dialog offering sixteen basic colours and a custom-colours grid - a
 * surface with no relationship to a warm monochrome workspace, and the only
 * place in the app where clicking something themed produced something that
 * wasn't.
 *
 * The input is gone rather than hidden. A visually-hidden `input[type="color"]`
 * would still open the platform dialog on a keyboard activation, so what stands
 * in its place is a button that owns its own popover, with the value carried on
 * the button itself for assistive technology.
 */
export function ColorField({
  value,
  disabled = false,
  label,
  onChange
}: {
  readonly value: string;
  readonly disabled?: boolean;
  readonly label: string;
  readonly onChange: (hex: string) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  /*
   * Hue lives here rather than being derived on every render, because it cannot
   * always be recovered from the colour: every hue converts to the same pixel at
   * the bottom of the field. Holding it means dragging to black and back returns
   * the hue the person left, instead of snapping to red.
   */
  const [hue, setHue] = useState(() => toHsv(parseHex(value) ?? { r: 0, g: 0, b: 0 }).h);

  const hostRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  useFocusTrap(popRef);

  // Portalled: the settings panel scrolls, and a scroll container clips an
  // absolutely-positioned child. Anchored to the trigger's right edge, since
  // the control sits at the end of its row.
  const placement = usePopover({ open, triggerRef, panelRef: popRef, align: "end" });

  const hsv = useMemo<Hsv>(() => {
    const rgb = parseHex(value);
    return rgb === null ? { h: hue, s: 0, v: 0 } : toHsv(rgb, hue);
  }, [value, hue]);

  // The draft follows the value while the field is not being edited, so picking
  // a preset or dragging the field updates the text the person reads.
  useEffect(() => setDraft(value), [value]);

  const commit = useCallback(
    (next: Hsv): void => {
      setHue(next.h);
      onChange(toHex(fromHsv(next)));
    },
    [onChange]
  );

  // Escape closes, the way every other transient surface here does.
  useEffect(() => {
    if (!open) return;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && hostRef.current?.contains(target) === true) return;
      // The popover is portalled out of the host, so it needs its own check.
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
   * Pointer capture rather than window listeners: the field is inside a
   * scrollable panel, and a drag that leaves the element still belongs to it
   * until the button comes up.
   */
  const trackField = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      const box = fieldRef.current?.getBoundingClientRect();
      if (box === undefined || box.width === 0 || box.height === 0) return;

      const s = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
      const v = 1 - Math.min(1, Math.max(0, (event.clientY - box.top) / box.height));
      commit({ h: hue, s, v });
    },
    [commit, hue]
  );

  const onFieldKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const step = event.shiftKey ? 0.1 : 0.02;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step]
    };
    const move = moves[event.key];
    if (move === undefined) return;

    event.preventDefault();
    commit({
      h: hue,
      s: Math.min(1, Math.max(0, hsv.s + move[0])),
      v: Math.min(1, Math.max(0, hsv.v + move[1]))
    });
  };

  const onHexInput = (next: string): void => {
    setDraft(next);
    const normalized = normalizeHex(next);
    // Only a complete colour commits, so a half-typed value never repaints the
    // workspace to something the person is only passing through.
    if (normalized !== null) {
      const rgb = parseHex(normalized);
      if (rgb !== null) setHue(toHsv(rgb, hue).h);
      onChange(normalized);
    }
  };

  /*
   * The one native affordance worth keeping. EyeDropper is a real Chromium API
   * and picking a tone off the page being browsed is something a browser's
   * colour picker can do that a design tool's cannot. It is not in every build,
   * so the button only exists where the API does.
   */
  const eyeDropper = (
    globalThis as { EyeDropper?: new () => { open: () => Promise<{ sRGBHex: string }> } }
  ).EyeDropper;

  const pickFromScreen = async (): Promise<void> => {
    if (eyeDropper === undefined) return;
    try {
      const result = await new eyeDropper().open();
      const normalized = normalizeHex(result.sRGBHex);
      if (normalized === null) return;
      const rgb = parseHex(normalized);
      if (rgb !== null) setHue(toHsv(rgb, hue).h);
      onChange(normalized);
    } catch {
      // The person pressed Escape. Not an error, and not worth a notice.
    }
  };

  const swatch = normalizeHex(value) ?? "#000000";

  return (
    <div className="cp-host" ref={hostRef}>
      <button
        type="button"
        className="cp-trigger"
        ref={triggerRef}
        disabled={disabled}
        aria-label={`${label}, ${swatch}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="cp-swatch" style={{ background: swatch }} />
        <code>{swatch}</code>
      </button>

      {open &&
        !disabled &&
        createPortal(
          <div
            className="cp-pop glass"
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
          <div
            className="cp-field"
            ref={fieldRef}
            role="slider"
            tabIndex={0}
            aria-label="Saturation and brightness"
            aria-valuetext={`${Math.round(hsv.s * 100)}% saturation, ${Math.round(hsv.v * 100)}% brightness`}
            style={{ background: toHex(fromHsv({ h: hue, s: 1, v: 1 })) }}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              trackField(event);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) trackField(event);
            }}
            onKeyDown={onFieldKeyDown}
          >
            <span className="cp-field-white" />
            <span className="cp-field-black" />
            <span
              className="cp-field-dot"
              style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%` }}
            />
          </div>

          <input
            className="cp-hue"
            type="range"
            min={0}
            max={359}
            step={1}
            value={Math.round(hue)}
            aria-label="Hue"
            onChange={(event) => commit({ ...hsv, h: Number(event.target.value) })}
          />

          <div className="cp-row">
            <span className="cp-swatch cp-swatch-lg" style={{ background: swatch }} />
            <input
              className="cp-hex"
              value={draft}
              spellCheck={false}
              aria-label={`${label} hex value`}
              onChange={(event) => onHexInput(event.target.value)}
              onBlur={() => setDraft(swatch)}
            />
            {eyeDropper !== undefined && (
              <button
                type="button"
                className="cp-drop"
                aria-label="Pick a colour from the screen"
                onClick={() => void pickFromScreen()}
              >
                <Pipette size={14} strokeWidth={1.6} />
              </button>
            )}
          </div>

          <div className="cp-tones">
            <span className="cp-tones-head">Specular tones</span>
            <div className="cp-tones-row" role="group" aria-label="Specular tones">
              {SPECULAR_TONES.map((tone) => (
                <button
                  key={tone.hex}
                  type="button"
                  className="cp-tone"
                  style={{ background: tone.hex }}
                  aria-label={`${tone.label}, ${tone.hex}`}
                  aria-pressed={swatch === tone.hex}
                  data-active={swatch === tone.hex ? "" : undefined}
                  onClick={() => {
                    const rgb = parseHex(tone.hex);
                    if (rgb !== null) setHue(toHsv(rgb, hue).h);
                    onChange(tone.hex);
                  }}
                />
              ))}
            </div>
          </div>
          </div>,
          document.body
        )}
    </div>
  );
}
