export function layout(
  rows: number,
  columns: number,
  editor: number,
  panel: number,
  workers: number,
  hint: boolean,
) {
  let left = Math.max(0, rows - editor - 1);
  const panelRows = Math.min(left, panel);
  left -= panelRows;
  const hintRows = Number(hint && left > 0);
  left -= hintRows;
  const workerRows = Math.min(left, columns < 56 ? Math.min(1, workers) : Math.min(3, workers));
  return { panelRows, hintRows, workerRows, liveRows: left - workerRows };
}
