/**
 * Revision marks. They live inside the `.mari` file (see mariBundle). This
 * module only describes their shape.
 */
export interface StoredHighlight {
  from: number;
  to: number;
  stateId: string;
  id: string;
}

/**
 * Marks that sit inside the words.
 *
 * One that runs past the end is left out. Putting it on the page throws, and
 * that throw stops every chapter opened after it from appearing at all.
 */
export function rangesThatFit<T extends { from: number; to: number }>(length: number, ranges: T[]): T[] {
  if (!Array.isArray(ranges)) return [];
  return ranges.filter((range) =>
    range && Number.isInteger(range.from) && Number.isInteger(range.to) &&
    range.from >= 0 && range.to > range.from && range.to <= length
  );
}
