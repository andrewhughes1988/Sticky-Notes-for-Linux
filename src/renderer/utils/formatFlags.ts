export interface ActiveFormatFlags {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  list: boolean;
  checklist: boolean;
}

/**
 * Returns prev when next has the same flags, so a React state update bails out. Tiptap reports
 * formats on every keystroke and selection change, almost always unchanged.
 */
export function keepIfSameFlags(
  prev: ActiveFormatFlags,
  next: ActiveFormatFlags
): ActiveFormatFlags {
  return prev.bold === next.bold &&
    prev.italic === next.italic &&
    prev.underline === next.underline &&
    prev.strike === next.strike &&
    prev.list === next.list &&
    prev.checklist === next.checklist
    ? prev
    : next;
}
