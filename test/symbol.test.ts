import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marketSymbol } from '../src/brokers/symbol.ts';

const ticker = 'ZQAB';

test('a known foreign exchange wins over currency, USD stays bare, and an existing suffix stays', () => {
  assert.equal(marketSymbol({ ticker, currency: 'CAD', exchange: 'XHKG' }), 'ZQAB.HK');
  assert.equal(marketSymbol({ ticker, currency: 'USD', exchange: 'SBF' }), ticker);
  assert.equal(marketSymbol({ ticker, currency: 'USD', exchange: 'XLON' }), ticker);
  assert.equal(marketSymbol({ ticker, currency: 'EUR' }), 'ZQAB.EUR');
  assert.equal(marketSymbol({ ticker, currency: 'USD' }), ticker);
  assert.equal(marketSymbol({ ticker: 'ZQAB.T', currency: 'HKD', exchange: 'XHKG' }), 'ZQAB.T');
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

test('both brokers’ codes map to the ending of their exchange', () => {
  for (const [suffix, exchanges] of Object.entries({
    HK: ['SEHK', 'XHKG'],
    L: ['LSE', 'LSEETF', 'XLON'],
    TO: ['TSE', 'TSX', 'XTSE'],
    AX: ['ASX', 'XASX'],
    T: ['TSEJ', 'XTKS'],
    SI: ['SGX', 'SGX-ST', 'XSES'],
    SW: ['EBS', 'XSWX'],
    ST: ['SFB', 'XSTO'],
  })) {
    for (const exchange of exchanges) {
      assert.equal(marketSymbol({ ticker, currency: 'EUR', exchange }), `${ticker}.${suffix}`);
    }
  }
});

test('a share class uses Yahoo’s hyphen but a listed exchange suffix stays a dot', () => {
  for (const name of ['ZQAB B', 'ZQAB.B', 'ZQAB-B']) {
    assert.equal(marketSymbol({ ticker: name, currency: 'USD' }), 'ZQAB-B');
    assert.equal(marketSymbol({ ticker: name, currency: 'CAD' }), 'ZQAB-B.TO');
  }
  assert.equal(marketSymbol({ ticker: 'ZQAB.UN', currency: 'CAD', exchange: 'TSE' }), 'ZQAB-UN.TO');
  assert.equal(marketSymbol({ ticker: 'ZQAB.UN', currency: 'CAD' }), 'ZQAB-UN.TO');
  assert.equal(marketSymbol({ ticker: 'ZQAB.L', currency: 'USD' }), 'ZQAB.L');
});
