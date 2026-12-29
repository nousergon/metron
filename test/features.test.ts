import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Component } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sample } from '../src/data/sample.ts';
import { features, findFeature, menu, show } from '../src/features/list.ts';
import type { Feature, Props } from '../src/features/types.ts';

test('adding one feature adds its menu link and address in list order', async () => {
  const second: Feature = {
    name: 'aardvark',
    title: 'Aardvark',
    uses: ['market'],
    // A class fails if show() calls the page instead of letting React render it.
    page: async () => ({
      default: class extends Component<Props<'market'>> {
        override render() {
          return `${Object.keys(this.props).join()}: ${this.props.query.period}`;
        }
      },
    }),
  };
  const first = features[0];
  assert.ok(first);
  const list = [first, second];
  assert.deepEqual(menu(list), [
    { href: `/${first.name}`, title: first.title },
    { href: '/aardvark', title: 'Aardvark' },
  ]);
  assert.equal(findFeature(list), list[0]);
  const found = findFeature(list, 'aardvark');
  assert.ok(found);
  assert.equal(renderToStaticMarkup(await show(found, sample, { period: '2028' })), 'market,query: 2028');
  assert.equal(findFeature(list, 'missing'), undefined);
});

test('the sample covers every evening and leaves the fund without a close', () => {
  const { history, holdings, market } = sample;
  assert.equal(holdings.length, 5);
  assert.equal(Object.keys(history.accounts).length, 2);
  for (const evenings of Object.values(history.accounts)) {
    assert.equal(evenings.length, 731);
    assert.equal(evenings[0]?.day, '2028-01-01');
    assert.equal(evenings.at(-1)?.day, '2029-12-31');
  }
  const fund = holdings.find((one) => one.kind === 'fund');
  assert.ok(fund);
  assert.equal(market.closes[fund.symbol], undefined);
});
