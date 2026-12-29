import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marketSymbol } from '../src/brokers/symbol.ts';

const ticker = 'ZQAB';

test('exchange wins over currency fallback but cannot override USD or an existing suffix', () => {
  assert.equal(marketSymbol({ ticker, currency: 'CAD', exchange: 'XHKG' }), 'ZQAB.HK');
  assert.equal(marketSymbol({ ticker, currency: 'USD', exchange: 'XHKG' }), ticker);
  assert.equal(marketSymbol({ ticker: 'ZQAB.T', currency: 'HKD', exchange: 'XHKG' }), 'ZQAB.T');
});

test('settlement currency supplies a fallback only when the listing exchange is unmapped', () => {
  assert.equal(marketSymbol({ ticker, settlement: 'USD', exchange: 'SBF' }), 'ZQAB.PA');
  assert.equal(marketSymbol({ ticker, settlement: 'USD', exchange: 'ZQEX' }), ticker);
  assert.equal(marketSymbol({ ticker, settlement: 'CAD' }), 'ZQAB.TO');
});

test('currency fallback distinguishes listings without guessing a euro exchange', () => {
  for (const [currency, suffix] of Object.entries({
    HKD: 'HK',
    GBP: 'L',
    CAD: 'TO',
    AUD: 'AX',
    JPY: 'T',
    SGD: 'SI',
    CHF: 'SW',
    SEK: 'ST',
    EUR: 'EUR',
  })) {
    assert.equal(marketSymbol({ ticker, currency, exchange: 'ZQEX' }), `${ticker}.${suffix}`);
  }
  assert.throws(() => marketSymbol({ ticker }), /listing currency/);
});

test('euro listings use the same suffix for a Flex exchange and its MIC', () => {
  for (const [flex, mic, suffix] of [
    ['IBIS', 'XETR', 'DE'],
    ['SBF', 'XPAR', 'PA'],
    ['AEB', 'XAMS', 'AS'],
    ['BVME', 'XMIL', 'MI'],
    ['BM', 'XMAD', 'MC'],
  ] as const) {
    for (const exchange of [flex, mic]) {
      assert.equal(marketSymbol({ ticker, currency: 'EUR', exchange }), `${ticker}.${suffix}`);
    }
  }
});

test('a share class uses Yahoo’s hyphen but a listed exchange suffix stays a dot', () => {
  for (const ticker of ['ZQAB B', 'ZQAB.B', 'ZQAB-B']) {
    assert.equal(marketSymbol({ ticker, currency: 'USD' }), 'ZQAB-B');
    assert.equal(marketSymbol({ ticker, currency: 'CAD' }), 'ZQAB-B.TO');
  }
  assert.equal(marketSymbol({ ticker: 'ZQAB.L', currency: 'USD' }), 'ZQAB.L');
});
