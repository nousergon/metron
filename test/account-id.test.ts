import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { Snaptrade } from 'snaptrade-typescript-sdk';
import { accountId } from '../src/brokers/account-id.ts';

test('an account does not change its id, and two brokers with one number do not share it', () => {
  // By hand: printf 'flex:ZQU1' | openssl dgst -sha256 -hmac ZQZQZQZQZQZQZQZQZQZQZQZQZQZQZQZQ
  const key = 'ZQ'.repeat(16);
  assert.equal(accountId(key, 'flex', 'ZQU1'), '5eae910562493395');
  assert.equal(accountId(key, 'snaptrade', 'ZQU1'), 'd7f193367cac514f');
});

test('no call in src/brokers can place or change an order', () => {
  // The SDK's trading part, any order verb, and any request of our own that is not a plain GET.
  const changes =
    /\btrading(Api)?\b|\b(place|replace|cancel|change|modify|submit|create|preview)\w*Orders?\b|\b(method|body)\b\s*[:,}]|['"]axios|node:(https?|net|tls)\b/i;
  const { trading } = new Snaptrade({ auth: null });
  // The class that the SDK generates is the parent of the one it exports.
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(Object.getPrototypeOf(trading)));
  const orders = methods.filter((one) => /order/i.test(one) && !one.startsWith('get'));
  for (const call of [...orders, 'client.trading', "fetch(url, { method: 'POST' })"]) assert.match(call, changes);
  assert.ok(orders.length);

  const folder = new URL('../src/brokers/', import.meta.url);
  const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
  assert.ok(files.length);
  for (const file of files) {
    const code = readFileSync(new URL(file, folder), 'utf8');
    assert.doesNotMatch(code, changes, file);
    for (const [address] of code.matchAll(/https?:\/\/[^'"`\s]+/g)) {
      assert.equal(address, 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/', file);
    }
  }
});
