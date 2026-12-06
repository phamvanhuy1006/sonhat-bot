// The in-game member list as a .csv (pure: no Discord, no DB). Every value is plain text, so a cell like "=SUM(1)" stays text
// and never becomes a formula. Google Sheets and Excel both open it; the importer accepts it back as is.
const { HOUR, DAY, toLocalParts } = require('../utils/time');
const { buildCsv } = require('./roster/csv');

const pad2 = (n) => String(n).padStart(2, '0');

// The Vietnam wall clock is what lands in the file: toLocalParts() already shifts by the fixed +7 offset.
const dateText = (date) => {
  const p = toLocalParts(date);
  return `${pad2(p.day)}/${pad2(p.month + 1)}/${p.year}`;
};
const dateTimeText = (date) => {
  const p = toLocalParts(date);
  return `${dateText(date)} ${pad2(p.hour)}:${pad2(p.minute)}`;
};

const fold = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const UNIT = { giay: 1000, phut: 60 * 1000, gio: HOUR, ngay: DAY, tuan: 7 * DAY, thang: 30 * DAY, nam: 365 * DAY };

// The in-game "Trạng thái" text read at `at` -> { date, withTime } (when last seen), or null when the text is not one we know.
// "Online" / "Trong 1 giờ" -> at; "5 giờ trước" -> at - 5h (with the hour); "3 ngày trước" -> at - 3 days (date only).
function lastSeen(status, at) {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return null;
  const t = fold(status);
  if (!t) return null;
  if (t === 'online' || t === 'dang online' || t === 'truc tuyen' || /^trong \d+ (gio|phut)$/.test(t)) return { date: at, withTime: true };
  const ago = /^(\d+) (giay|phut|gio|ngay|tuan|thang|nam) truoc$/.exec(t);
  if (!ago) return null;
  return { date: new Date(at.getTime() - Number(ago[1]) * UNIT[ago[2]]), withTime: UNIT[ago[2]] < DAY };
}

// In-game member list (the same columns the admins import, so it can be edited and uploaded again). The days in the guild and the
// last-seen text are only true at the moment of the import, so they are turned into dates ("Vào bang từ", "Online lần cuối");
// the raw in-game columns stay at the end, dated in their header, because the importer reads them.
// members: [{ name, rank, className, daysInGuild, status, inDiscord, discordName, gameUid }]; importedAt: when the list was
// read (without it the date columns stay empty).
function buildGameRosterCsv(members, { importedAt = null } = {}) {
  const at = importedAt ? new Date(importedAt) : null;
  const atValid = !!at && !Number.isNaN(at.getTime());
  const stamp = atValid ? dateTimeText(at) : '';
  const stampShort = atValid ? `${stamp.slice(0, 5)} ${stamp.slice(-5)}` : ''; // "18/11 19:52", the form the exports used
  const header = [
    'STT',
    'Tên nhân vật',
    'Chức vụ',
    'Phái',
    'Vào bang từ (ước tính)',
    'Online lần cuối (ước tính)',
    'Discord',
    'Tên Discord',
    'ID game',
    `Ngày vào bang (số ngày, tính đến ${stampShort.split(' ')[0] || 'lúc cập nhật'})`,
    `Trạng thái (trong game lúc ${stampShort || 'cập nhật'})`,
  ];
  const rows = members.map((m, i) => {
    const days = Number(m.daysInGuild) || 0;
    // the game counts the join day as day 1 (people missing from the 17/11 list showed "1 ngày" on 18/11)
    const joined = atValid ? dateText(new Date(at.getTime() - Math.max(days - 1, 0) * DAY)) : '';
    const seen = atValid ? lastSeen(m.status, at) : null;
    return [
      i + 1,
      String(m.name ?? ''),
      m.rank || '',
      m.className || '',
      joined,
      seen ? (seen.withTime ? dateTimeText(seen.date) : dateText(seen.date)) : m.status ? 'Không rõ' : '',
      m.inDiscord ? '✔ Có' : '✘ Chưa',
      m.inDiscord && m.discordName ? String(m.discordName) : '',
      m.gameUid ? String(m.gameUid) : '',
      days,
      m.status || '',
    ];
  });
  return Buffer.from(buildCsv([header, ...rows]), 'utf8');
}

module.exports = { buildGameRosterCsv, lastSeen };
