// Computes a single minimal prefix/suffix replacement patch so remote updates
// can be applied with Monaco's executeEdits instead of resetting the entire
// buffer (preserving cursor, selection, scroll, and undo history in most cases).
// Note: This is NOT CRDT/OT conflict-free concurrent editing.
export function computeMinimalTextDiff(current, next) {
  if (current === next) return null;

  let start = 0;
  const minLen = Math.min(current.length, next.length);

  while (start < minLen && current.charCodeAt(start) === next.charCodeAt(start)) {
    start++;
  }

  let currentEnd = current.length;
  let nextEnd = next.length;

  while (
    currentEnd > start &&
    nextEnd > start &&
    current.charCodeAt(currentEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    currentEnd--;
    nextEnd--;
  }

  return {
    startOffset: start,
    endOffset: currentEnd,
    text: next.slice(start, nextEnd)
  };
}
