import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choose } from '../src/core/choice.ts';
import { compare, type NamedFigure } from '../src/core/compare.ts';
import { sample } from '../src/data/sample.ts';
import { calculate as attribution } from '../src/features/attribution/calculate.ts';
import { features } from '../src/features/list.ts';
import { calculate as risk } from '../src/features/risk/calculate.ts';
import { figures } from '../src/jobs/figures.ts';

const two = features.filter(({ name }) => name === 'risk' || name === 'attribution');
const { holdings, portfolio, history } = choose(sample.portfolio, []);
const data = { ...sample, holdings, portfolio, history };
const lines = await figures(two, 'ZQMAIN', sample);
const valueIn = (name: string, subject: string | null = null) => {
  const line = lines.find((one) => one.name === name && one.subject === subject);
  assert.ok(line, `${name} ${subject}`);
  return line.value;
};

test('a figure of the risk or the attribution page is rounded, missing, or of one account', () => {
  const { result } = risk(data);
  assert.ok(result);
  assert.equal(valueIn('risk.volatility'), result.volatility);
  assert.equal(valueIn('risk.from-factors'), result.fromFactors);
  assert.equal(valueIn('risk.from-stocks'), result.ownRisk);
  assert.equal(valueIn('risk.tracking-error'), result.trackingError);
  const exposures = Object.entries(result.exposures);
  for (const [name, value] of exposures) assert.equal(valueIn('risk.exposure', name), value);

  let sectors = 0;
  for (const [span, ending] of [
    ['month', 'month'],
    ['year', 'year'],
    ['twelveMonths', 'twelve-months'],
  ] as const) {
    const page = attribution(data, span);
    assert.equal(valueIn(`attribution.difference.${ending}`), page.result?.difference);
    assert.equal(valueIn(`attribution.by-sector.${ending}`), page.result?.bySectors);
    assert.equal(valueIn(`attribution.by-stock.${ending}`), page.result?.byStocks);
    const parts = Number(page.result?.bySectors) + Number(page.result?.byStocks);
    assert.ok(Math.abs(parts - Number(page.result?.difference)) < 1e-12);
    for (const one of page.sectors) {
      assert.equal(valueIn(`attribution.sector.by-sector.${ending}`, one.name), one.bySectors);
      assert.equal(valueIn(`attribution.sector.by-stock.${ending}`, one.name), one.byStocks);
      sectors++;
    }
  }
  assert.equal(sectors, 33);
  assert.equal(lines.length, 4 + exposures.length + 3 * 3 + 2 * sectors);
  assert.ok(lines.every(({ account }) => account === 'all'));
});

test('a part of a return is compared as loosely as a ratio, or an exposure as a return', () => {
  const other = lines.map((one): NamedFigure => ({ ...one, value: Number(one.value) + 1 }));
  for (const { name, kind } of compare(other, lines).differences) {
    assert.equal(kind, name.startsWith('attribution.') ? 'return' : 'ratio', name);
  }
  assert.equal(compare(other, lines).differences.length, lines.length);
});

test('an unknown figure is left out, 0 or without a reason', async () => {
  const unknown = await figures(two, 'ZQMAIN', {
    ...sample,
    portfolio: { ...sample.portfolio, sectorMembers: null },
    market: { ...sample.market, indexHistory: (sample.market.indexHistory ?? []).slice(-9) },
  });
  assert.deepEqual(
    unknown.map(({ name, subject, value }) => [name, subject, value]),
    lines.map(({ name, subject }) => [name, subject, null]),
  );
  const noList = "There are no figures, because there is no list of the index's members.";
  const reasons = Map.groupBy(unknown, ({ name }) => name.split('.')[0]);
  assert.deepEqual(new Set(reasons.get('attribution')?.map((one) => one.reason)), new Set([noList]));
  assert.match(String(reasons.get('risk')?.[0]?.reason), /no price on each of the last 252 trading days/);
});
