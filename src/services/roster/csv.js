// CSV text <-> rows (pure, no dependency). The roster is exchanged as .csv (Google Sheets / Excel) so a manager can edit
// it without the bot: no zip, no XML, it diffs in git and every export writes the same shape. RFC 4180: quoted fields, ""
// inside them, CRLF or LF. A leading BOM is dropped.
const MAX_CELLS = 100000; // a runaway file must not hang the bot

// text -> [[cell, ...], ...] (all rows, ragged ones padded by the caller). Throws on an unterminated quote.
function parseCsv(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let cells = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
      if (++cells > MAX_CELLS) throw new Error('File quá lớn (quá nhiều ô).');
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      if (++cells > MAX_CELLS) throw new Error('File quá lớn (quá nhiều ô).');
    } else cell += ch;
  }
  if (quoted) throw new Error('File CSV bị lỗi: có dấu ngoặc kép chưa đóng.');
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

// Cell text -> a CSV field: quoted only when it has to be (comma, quote, newline, or leading/trailing space kept on purpose).
const cellOut = (v) => {
  const s = String(v ?? '');
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// rows -> text, CRLF line endings and a UTF-8 BOM so Excel opens Vietnamese correctly.
function buildCsv(rows) {
  return '\uFEFF' + rows.map((r) => r.map(cellOut).join(',')).join('\r\n') + '\r\n';
}

module.exports = { parseCsv, buildCsv, MAX_CELLS };
