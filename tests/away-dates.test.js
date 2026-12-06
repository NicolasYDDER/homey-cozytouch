'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  AwayDateError, addDays, parseFlowDateTime, checkAwayEnd, wallClock,
} = require('../lib/helpers/away-dates');

// Sunday 6 December 2026, 15:48:54 local time
const NOW = {
  year: 2026, month: 12, day: 6, hour: 15, minute: 48, second: 54, weekday: 6,
};

describe('away end date', () => {
  it('adds calendar days and keeps the local time', () => {
    assert.deepEqual(addDays(NOW, 7), {
      year: 2026, month: 12, day: 13, hour: 15, minute: 48, second: 54, weekday: 6,
    });
  });

  it('rolls over month and year ends', () => {
    const end = addDays(NOW, 30);
    assert.deepEqual([end.year, end.month, end.day, end.weekday], [2027, 1, 5, 1]);
  });

  it('keeps the same wall-clock hour across a DST change', () => {
    // 28 March 2027 is the spring DST change in Europe
    const end = addDays(wallClock(2027, 3, 27, 8, 0, 0), 2);
    assert.deepEqual([end.day, end.hour], [29, 8]);
  });

  it('parses the Flow date and time arguments', () => {
    assert.deepEqual(parseFlowDateTime('03-01-2027', '17:30'), {
      year: 2027, month: 1, day: 3, hour: 17, minute: 30, second: 0, weekday: 6,
    });
  });

  it('defaults a missing time to midnight', () => {
    const p = parseFlowDateTime('3-1-2027');
    assert.deepEqual([p.day, p.hour, p.minute], [3, 0, 0]);
  });

  it('rejects malformed or impossible dates', () => {
    assert.throws(() => parseFlowDateTime('2027-01-03'), AwayDateError);
    assert.throws(() => parseFlowDateTime('31-02-2027'), AwayDateError);
    assert.throws(() => parseFlowDateTime('03-01-2027', '25:00'), AwayDateError);
    assert.throws(() => parseFlowDateTime('03-01-2027', '8h'), AwayDateError);
  });

  it('accepts a return date in the future, within a year', () => {
    const end = addDays(NOW, 7);
    assert.equal(checkAwayEnd(NOW, end), end);
    assert.doesNotThrow(() => checkAwayEnd(NOW, addDays(NOW, 365)));
  });

  it('rejects a return date in the past, now, or more than a year away', () => {
    assert.throws(() => checkAwayEnd(NOW, parseFlowDateTime('06-12-2026', '15:00')), AwayDateError);
    assert.throws(() => checkAwayEnd(NOW, NOW), AwayDateError);
    assert.throws(() => checkAwayEnd(NOW, addDays(NOW, 400)), AwayDateError);
  });
});
