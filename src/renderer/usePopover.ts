import { useCallback, useEffect, useLayoutEffect, useState } from "react";

import { popoverPlacement, type PopoverPlacement } from "./popover.js";

/**
 * Keeps a portalled panel attached to its trigger.
 *
 * The panel lives at the end of `document.body` so no scroll container can clip
 * it, which means nothing keeps it beside the control any more. This hook is
 * that "nothing": it measures on open, again on the first paint once the panel
 * has a real size, and on anything that could move the trigger underneath it.
 *
 * Scroll is listened for in the capture phase, because the container that moves
 * is an inner one - the dialog body, the settings panel - and a bubbled scroll
 * event from those never reaches the window.
 */
export function usePopover({
  open,
  triggerRef,
  panelRef,
  align = "start"
}: {
  readonly open: boolean;
  readonly triggerRef: React.RefObject<HTMLElement | null>;
  readonly panelRef: React.RefObject<HTMLElement | null>;
  readonly align?: "start" | "end" | "stretch";
}): PopoverPlacement | null {
  const [placement, setPlacement] = useState<PopoverPlacement | null>(null);

  const measure = useCallback((): void => {
    const trigger = triggerRef.current;
    if (trigger === null) return;

    const anchor = trigger.getBoundingClientRect();
    const panel = panelRef.current?.getBoundingClientRect();

    setPlacement(
      popoverPlacement({
        anchor,
        // Before the first paint the panel has no box yet; the trigger's width
        // is the best guess for a stretched list and is corrected immediately.
        width: panel?.width === undefined || panel.width === 0 ? anchor.width : panel.width,
        height: panel?.height ?? 0,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        align
      })
    );
  }, [triggerRef, panelRef, align]);

  // Before paint, so the panel never appears at the wrong place for a frame.
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return;
    }
    measure();
  }, [open, measure]);

  useEffect(() => {
    if (!open) return;

    const panel = panelRef.current;
    // A second measurement once the panel has a real height, which is what
    // decides whether it had to flip.
    const observer = panel === null ? null : new ResizeObserver(() => measure());
    if (panel !== null && observer !== null) observer.observe(panel);

    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, measure, panelRef]);

  return placement;
}
