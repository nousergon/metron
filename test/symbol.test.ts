import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marketSymbol, yahooSymbol } from '../src/brokers/symbol.ts';

test('foreign listings use collector suffixes and Hong Kong fills numeric tickers to four digits', () => {
  assert.equal(marketSymbol('77', 'SEHK'), '0077.HK');
  assert.equal(marketSymbol('ZQAA', 'LSEETF'), 'ZQAA.L');
});

test('an unknown or missing exchange cannot fall back to a US ticker', () => {
  assert.equal(marketSymbol('ZQAA', 'NYSE'), 'ZQAA');
  assert.equal(marketSymbol('ZQAA', 'VSE'), 'ZQAA.VSE');
  assert.equal(marketSymbol('ZQAA'), 'ZQAA.UNKNOWN');
});

test('spaces and dots in share classes do not stop the collector lookup', () => {
  assert.equal(marketSymbol('ZQ B', 'NYSE'), 'ZQ-B');
  assert.equal(marketSymbol('ZQ.B', 'LSE'), 'ZQ-B.L');
});

test('only a final known exchange suffix keeps its dot in a Yahoo symbol', () => {
  assert.equal(yahooSymbol('ZQ.B'), 'ZQ-B');
  assert.equal(yahooSymbol('ZQAA.U.TO'), 'ZQAA-U.TO');
  assert.equal(yahooSymbol('ZQAA'), 'ZQAA');
  assert.equal(yahooSymbol('ZQAA.TO'), 'ZQAA.TO');
  assert.equal(yahooSymbol('ZQAA.TO.U'), 'ZQAA-TO-U');
});
