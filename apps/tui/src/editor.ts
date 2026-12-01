import stringWidth from 'string-width';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const characters = (text: string) => Array.from(segmenter.segment(text), (part) => part.segment);
export type Draft = { text: string; cursor: number; folds?: { start: number; end: number; lines: number }[] };
export const empty: Draft = { text: '', cursor: 0 };

export function edit(draft: Draft, inserted: string, move = 0, remove = false): Draft {
  const parts = characters(draft.text);
  const next = Math.min(parts.length, Math.max(0, draft.cursor + move));
  if (move && !remove)
    return { ...draft, cursor: next, folds: draft.folds?.filter((f) => next <= f.start || next >= f.end) };
  const start = Math.min(draft.cursor, next);
  const prefix = parts.slice(0, start).join('') + inserted;
  const end = Math.max(next, draft.cursor);
  const text = prefix + parts.slice(end).join('');
  const cursor = characters(prefix).length;
  const delta = characters(text).length - parts.length;
  const folds = draft.folds?.flatMap((f) => {
    if (f.end <= start) return [f];
    if (f.start >= end) return [{ ...f, start: f.start + delta, end: f.end + delta }];
    return [];
  });
  return { text, cursor, folds };
}

export function paste(draft: Draft, text: string) {
  const result = edit(draft, text);
  const lines = text.split('\n').length;
  if (lines >= 8) result.folds = [...(result.folds ?? []), { start: draft.cursor, end: result.cursor, lines }];
  return result;
}

export function visibleDraft(draft: Draft, width: number, height: number) {
  const parts = characters(draft.text);
  parts.push(' ');
  const rows: { before: string; cursor: string; after: string }[] = [];
  let row = { before: '', cursor: '', after: '' },
    columns = 0,
    cursorRow = 0;
  const folded = new Map(draft.folds?.map((f) => [f.start, f]));
  for (let index = 0; index < parts.length; index++) {
    const fold = folded.get(index);
    const part = fold ? `［已粘贴 ${fold.lines} 行］` : parts[index]!;
    const char =
      part === '\n'
        ? index === draft.cursor
          ? ' '
          : ''
        : part === '\t'
          ? ' '.repeat(Math.min(width, 4 - (columns % 4)))
          : part;
    const cells = stringWidth(char);
    if (columns && columns + cells > width) {
      rows.push(row);
      row = { before: '', cursor: '', after: '' };
      columns = 0;
    }
    if (index === draft.cursor) {
      cursorRow = rows.length;
      row.cursor = char;
    } else if (index < draft.cursor) row.before += char;
    else row.after += char;
    columns += cells;
    if (fold) index = fold.end - 1;
    if (part === '\n') {
      rows.push(row);
      row = { before: '', cursor: '', after: '' };
      columns = 0;
    }
  }
  rows.push(row);
  const start = Math.max(0, cursorRow - height + 1);
  return rows.slice(start, start + height);
}
