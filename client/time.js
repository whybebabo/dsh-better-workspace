/** Relative timestamps in the native list's style: 刚刚 / N 分钟 / N 小时 / 昨天 / N 天 / N 个月. */
import { t } from './i18n.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const YEAR = 12 * MONTH;

function relativeUnit(delta) {
  if (delta < HOUR) return MINUTE;
  if (delta < DAY) return HOUR;
  if (delta < MONTH) return DAY;
  if (delta < YEAR) return MONTH;
  return YEAR;
}

/** All larger units start on a boundary of the smaller one. Also handles a clock reset. */
export function relativeTimeChanged(updatedAt, before, now) {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
  const from = Math.max(0, before - updatedAt);
  const to = Math.max(0, now - updatedAt);
  const unit = relativeUnit(Math.min(from, to));
  return Math.floor(from / unit) !== Math.floor(to / unit);
}

export function formatRelative(updatedAt, now = Date.now()) {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return '';
  const delta = Math.max(0, now - updatedAt);
  const unit = relativeUnit(delta);
  const n = Math.floor(delta / unit);
  if (unit === MINUTE) return n ? t('time.minutes', { n }) : t('time.now');
  if (unit === HOUR) return t('time.hours', { n });
  if (unit === DAY) return n === 1 ? t('time.yesterday') : t('time.days', { n });
  if (unit === MONTH) return t('time.months', { n });
  return t('time.years', { n });
}

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}
