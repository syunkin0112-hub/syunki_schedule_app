export const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
export const HOBBY_COLORS = ['#a58aff', '#74b9ee', '#e9a9ce', '#e7be79', '#82d6ae', '#ee897d', '#82c7c0'];

export function id() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto?.getRandomValues ? globalThis.crypto.getRandomValues(new Uint8Array(16)) : Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

export function localDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function localDateTimeValue(date = new Date()) {
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

export function dateFromKey(key) {
  const [year, month, day] = String(key).split('-').map(Number);
  return new Date(year, month - 1, day, 12, 0, 0, 0);
}

export function startOfWeek(date, offset = 0) {
  const value = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
  const mondayOffset = (value.getDay() + 6) % 7;
  value.setDate(value.getDate() - mondayOffset + offset * 7);
  return value;
}

export function weekDates(date, offset = 0) {
  const monday = startOfWeek(date, offset);
  return Array.from({ length: 7 }, (_, index) => {
    const day = new Date(monday);
    day.setDate(monday.getDate() + index);
    return day;
  });
}

export function formatDate(date, options = { month: 'long', day: 'numeric', weekday: 'short' }) {
  return new Intl.DateTimeFormat('ja-JP', options).format(date);
}

export function parseMinutes(time) {
  if (!time) return null;
  const [hour, minute] = String(time).split(':').map(Number);
  return hour * 60 + minute;
}

export function durationMinutes(record) {
  if (!record?.startedAt || !record?.endedAt) return 0;
  const minutes = (new Date(record.endedAt).getTime() - new Date(record.startedAt).getTime()) / 60000;
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : 0;
}

export function formatDuration(minutes) {
  const total = Math.max(0, Math.round(minutes || 0));
  const hours = Math.floor(total / 60);
  const remainder = total % 60;
  return hours ? `${hours}時間${remainder ? ` ${remainder}分` : ''}` : `${remainder}分`;
}

export function formatShortDuration(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  const hours = Math.floor(total / 60);
  const remainder = total % 60;
  return hours ? `${hours}h${remainder ? `${remainder}m` : ''}` : `${remainder}m`;
}

export function timeLabel(time) {
  if (!time) return '時間未定';
  return String(time).slice(0, 5);
}

export function plansForDate(date, rules, exceptions) {
  const key = localDateKey(date);
  const dow = date.getDay();
  return (rules || []).filter((rule) => {
    if (rule.repeat === 'once') return rule.date === key;
    return Number(rule.weekday) === dow && (!rule.activeFrom || key >= rule.activeFrom) && (!rule.activeUntil || key <= rule.activeUntil);
  }).map((rule) => {
    if (rule.repeat === 'once') return { ...rule, sourceRule: rule, date: key, occurrenceDate: key };
    const exception = (exceptions || []).find((item) => item.ruleId === rule.id && item.date === key);
    if (exception?.action === 'skip') return null;
    if (exception?.action === 'override') return { ...rule, ...exception, id: rule.id, exceptionId: exception.id, sourceRule: rule, isOverride: true, date: key, occurrenceDate: key };
    return { ...rule, sourceRule: rule, date: key, occurrenceDate: key };
  }).filter(Boolean).sort((left, right) => (parseMinutes(left.startTime) ?? 1440) - (parseMinutes(right.startTime) ?? 1440));
}

export function recordsForRange(records, from, toExclusive) {
  return (records || []).filter((record) => {
    const date = record.startedAt ? localDateKey(new Date(record.startedAt)) : '';
    return !record.isDraft && date >= from && date < toExclusive;
  });
}

export function rangeForPeriod(period, anchor) {
  if (period === 'month') {
    const from = new Date(anchor.getFullYear(), anchor.getMonth(), 1, 12);
    const to = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1, 12);
    return { from: localDateKey(from), to: localDateKey(to), start: from, end: to };
  }
  const start = startOfWeek(anchor);
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  return { from: localDateKey(start), to: localDateKey(end), start, end };
}

export function recordsGroupedByHobby(records) {
  const map = new Map();
  for (const record of records || []) {
    const key = record.hobbyId || '__none__';
    const entry = map.get(key) || { count: 0, minutes: 0 };
    entry.count += 1;
    entry.minutes += durationMinutes(record);
    map.set(key, entry);
  }
  return map;
}

export function buildChatGPTText(record, activityName = '未分類') {
  const duration = formatDuration(durationMinutes(record));
  const start = record.startedAt ? new Date(record.startedAt) : null;
  const end = record.endedAt ? new Date(record.endedAt) : null;
  const lines = [
    '次の活動について、振り返りと次に試せる小さなアイデアを提案してください。',
    '',
    `活動: ${record.title || activityName}`,
    `活動の内容: ${activityName}`,
    `日時: ${start ? formatDate(start, { year: 'numeric', month: 'long', day: 'numeric' }) : '未記録'}${start ? ` ${start.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}` : ''}${end ? `–${end.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}` : ''}`,
    `活動時間: ${duration}`,
  ];
  if (record.reflection) lines.push(`感想・メモ: ${record.reflection}`);
  lines.push('', '具体的で、気負わず続けられるアドバイスをお願いします。');
  return lines.join('\n');
}

export function safeText(value = '') {
  return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

export function escapeAttr(value = '') {
  return safeText(value).replace(/`/g, '&#96;');
}
