'use strict';

/**
 * Wall-clock date dicts for the away (absence) end date of a water heater.
 * Same shape as the MBL driver expects for setAbsenceStartDate / EndDate:
 * { year, month, day, hour, minute, second, weekday } with Monday = 0 to
 * Sunday = 6. The values are local time; the arithmetic runs on UTC so the
 * process timezone (UTC on Homey) never shifts them.
 */

class AwayDateError extends Error {}

const MAX_AWAY_DAYS = 365;

function wallClock(year, month, day, hour = 0, minute = 0, second = 0) {
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekday: (d.getUTCDay() + 6) % 7,
  };
}

/** Same local time, `days` calendar days later (not 24 h steps: DST safe). */
function addDays(parts, days) {
  return wallClock(parts.year, parts.month, parts.day + days, parts.hour, parts.minute, parts.second);
}

function toSortable(p) {
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

function isAfter(a, b) {
  return toSortable(a) > toSortable(b);
}

/**
 * Parses the Flow card "date" (dd-mm-yyyy) and "time" (HH:mm) arguments.
 * A missing time means the start of the day.
 */
function parseFlowDateTime(dateStr, timeStr) {
  const dm = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(String(dateStr || '').trim());
  if (!dm) throw new AwayDateError(`date "${dateStr}" (expected dd-mm-yyyy)`);
  const [, dd, mm, yyyy] = dm.map(Number);

  let hh = 0;
  let mi = 0;
  if (timeStr !== undefined && timeStr !== null && String(timeStr).trim() !== '') {
    const tm = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr).trim());
    if (!tm) throw new AwayDateError(`time "${timeStr}" (expected HH:mm)`);
    [, hh, mi] = tm.map(Number);
    if (hh > 23 || mi > 59) throw new AwayDateError(`time "${timeStr}"`);
  }

  const parts = wallClock(yyyy, mm, dd, hh, mi, 0);
  // Date.UTC rolls 31-02 over to March: reject instead of guessing.
  if (parts.day !== dd || parts.month !== mm || parts.year !== yyyy) {
    throw new AwayDateError(`date "${dateStr}" does not exist`);
  }
  return parts;
}

/**
 * Checks an away end date against the current local time.
 * @returns the end date, unchanged, when it is valid
 */
function checkAwayEnd(start, end) {
  if (!isAfter(end, start)) {
    throw new AwayDateError('the return date is not in the future');
  }
  if (isAfter(end, addDays(start, MAX_AWAY_DAYS + 1))) {
    throw new AwayDateError(`the return date is more than ${MAX_AWAY_DAYS} days away`);
  }
  return end;
}

module.exports = {
  AwayDateError,
  MAX_AWAY_DAYS,
  wallClock,
  addDays,
  isAfter,
  parseFlowDateTime,
  checkAwayEnd,
};
