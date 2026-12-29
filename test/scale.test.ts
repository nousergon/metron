import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dayMarks, dayPosition, formatValue, labelPositions, linePath, marks } from '../src/parts/scale.ts';

function checkMarks(lowest: number, highest: number) {
  const result = marks(lowest, highest);
  assert.ok(result.length >= 3 && result.length <= 6, `count ${result.length}`);
  const first = result[0];
  const last = result.at(-1);
  const second = result[1];
  assert.ok(first !== undefined && last !== undefined && second !== undefined);
  assert.ok(first <= lowest);
  assert.ok(last >= highest);
  assert.ok(result.every(Number.isFinite));
  const step = second - first;
  assert.ok(step > 0);
  for (let i = 1; i < result.length; i++) {
    const current = result[i];
    const previous = result[i - 1];
    assert.ok(current !== undefined && previous !== undefined);
    assert.ok(Math.abs(current - previous - step) < 1e-9);
  }
  const power = 10 ** Math.floor(Math.log10(step));
  const mantissa = step / power;
  assert.ok(
    [1, 2, 5].some((one) => Math.abs(mantissa - one) < 1e-9),
    `step ${step}`,
  );
  return result;
}

test('marks cover both ends with round steps between 98.2 and 104.9', () => {
  checkMarks(98.2, 104.9);
});

test('marks cover both ends with round steps across zero', () => {
  checkMarks(-0.31, 0.02);
});

test('marks cover the same number twice', () => {
  checkMarks(42, 42);
  checkMarks(0, 0);
});

test('marks cover numbers above a million made at test time', () => {
  const million = 10 ** 6;
  const low = million * 1.2345;
  const high = million * 2.3456;
  const result = checkMarks(low, high);
  assert.ok(result.some((one) => one >= million));
});

test('a null value is a gap, never a zero and never a straight line across', () => {
  const path = linePath(
    [
      { day: '2028-01-01', value: 1 },
      { day: '2028-01-02', value: null },
      { day: '2028-01-03', value: 3 },
      { day: '2028-01-04', value: 4 },
    ],
    (day) => Number(day.slice(-2)),
    (value) => value * 10,
  );
  assert.equal(path, 'M1 10 L1 10 M3 30 L4 40');
  assert.doesNotMatch(path, /L3 0/);
});

test('a single point between two gaps is a dot', () => {
  const path = linePath(
    [
      { day: '2028-01-01', value: null },
      { day: '2028-01-02', value: 5 },
      { day: '2028-01-03', value: null },
    ],
    (day) => Number(day.slice(-2)),
    (value) => value,
  );
  assert.equal(path, 'M2 5 L2 5');
  assert.equal(
    linePath(
      [{ day: '2028-01-01', value: null }],
      () => 0,
      () => 0,
    ),
    '',
  );
});

test('days are placed by the calendar, so a weekend is wider than a night', () => {
  const first = '2028-01-06';
  const last = '2028-01-11';
  const night = dayPosition('2028-01-07', first, last) - dayPosition('2028-01-06', first, last);
  const weekend = dayPosition('2028-01-10', first, last) - dayPosition('2028-01-07', first, last);
  assert.ok(weekend > night * 2.5);
});

test('a span over 45 days has month names at the start of each month', () => {
  const first = '2028-01-15';
  const last = '2028-05-15';
  const days = [first, '2028-02-10', '2028-03-20', '2028-04-12', last];
  const labels = dayMarks(days, 600);
  assert.deepEqual(
    labels.map((one) => one.label),
    ['Feb', 'Mar', 'Apr', 'May'],
  );
  for (const one of labels) {
    assert.ok(Math.abs(one.x - dayPosition(one.day, first, last) * 600) < 1e-9);
    assert.equal(one.day.slice(8), '01');
  }
});

test('month names leave out every second or third one before two touch', () => {
  const first = '2028-01-01';
  const last = '2028-08-01';
  const days = [first, last];
  const labels = dayMarks(days, 120);
  assert.ok(labels.length >= 1 && labels.length < 7);
  for (let i = 1; i < labels.length; i++) {
    const current = labels[i];
    const previous = labels[i - 1];
    assert.ok(current !== undefined && previous !== undefined);
    const gap = current.x - previous.x;
    assert.ok(gap >= (current.label.length + previous.label.length) * 3 + 7);
  }
});

test('short spans show day numbers where the days are', () => {
  const first = '2028-03-01';
  const last = '2028-03-10';
  const labels = dayMarks([first, '2028-03-05', last], 400);
  assert.ok(labels.length > 0);
  assert.ok(labels.every((one) => /^\d+$/.test(one.label)));
});

test('names at the side are moved apart without covering each other', () => {
  const wanted = [100, 101, 101.5, 180];
  const placed = labelPositions(wanted, 14, 0, 200);
  assert.equal(placed.length, wanted.length);
  const sorted = [...placed].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i];
    const previous = sorted[i - 1];
    assert.ok(current !== undefined && previous !== undefined);
    assert.ok(current - previous >= 14 - 1e-9);
  }
  const first = sorted[0];
  const last = sorted.at(-1);
  assert.ok(first !== undefined && last !== undefined && first >= 0 && last <= 200);
});

test('values are written as percent, dollars or plain numbers', () => {
  assert.equal(formatValue(0.125, 'percent'), '12.5%');
  assert.equal(formatValue(12.5, 'dollars'), '$12.50');
  assert.equal(formatValue(12.5, 'plain'), '12.5');
});

test('small plain and percent changes are not rounded away', () => {
  assert.notEqual(formatValue(100.00392313469087, 'plain'), formatValue(100, 'plain'));
  assert.notEqual(formatValue(0.0000392313469087, 'percent'), formatValue(0, 'percent'));
});
