/**
 * Keyboard behaviour for the listbox that replaced `<select>`.
 *
 * A native select is a great deal more than a styled box: it moves with the
 * arrows, jumps with Home and End, and selects by typed prefix. Replacing the
 * element to control how the popup looks means owning all of that, and losing
 * any of it is a regression a person feels immediately even if they could not
 * name it.
 *
 * The logic is separated from the component because it is the part with edges -
 * wrapping, empty lists, a prefix matching nothing - and those are worth
 * testing without a DOM.
 */

/** How long a typed prefix accumulates before the next keystroke starts over. */
export const TYPEAHEAD_RESET_MS = 900;

/**
 * Where the highlight lands for a navigation key, or `null` if the key is not
 * one.
 *
 * Movement wraps, which is what a native select on Windows does. `current` may
 * be -1 for "nothing highlighted yet", and both arrows then enter the list at
 * the end nearest the key pressed.
 */
export function nextOptionIndex(current: number, count: number, key: string): number | null {
  if (count <= 0) return null;

  switch (key) {
    case "ArrowDown":
      return current < 0 ? 0 : (current + 1) % count;
    case "ArrowUp":
      return current < 0 ? count - 1 : (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * The option a typed prefix selects, searching from just after `from` and
 * wrapping once, or `null` when nothing matches.
 *
 * Searching from the *next* index is what makes repeatedly pressing the same
 * letter walk through the options beginning with it, rather than sticking on
 * the first.
 */
export function typeaheadIndex(
  labels: readonly string[],
  prefix: string,
  from: number
): number | null {
  const needle = prefix.trim().toLowerCase();
  if (needle === "" || labels.length === 0) return null;

  // A repeated single character walks; a longer prefix re-matches in place, so
  // that typing "co" does not skip the "Collect..." the "c" just landed on.
  const start = needle.length === 1 ? from + 1 : from;

  for (let step = 0; step < labels.length; step += 1) {
    const index = (((start + step) % labels.length) + labels.length) % labels.length;
    if (labels[index]?.toLowerCase().startsWith(needle) === true) return index;
  }
  return null;
}

/**
 * Whether a key should be treated as typeahead input.
 *
 * Single printable characters only, and never with a modifier held: Ctrl+V is
 * not the letter v, and treating it as one moves the highlight while the person
 * is trying to do something else entirely.
 */
export function isTypeaheadKey(event: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  return [...event.key].length === 1 && event.key !== " ";
}
