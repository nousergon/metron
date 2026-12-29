import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, get } from 'node:http';
import { duplexPair } from 'node:stream';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { readReport } from '../src/brokers/flex.ts';
import { ExpiredTokenError, flexClient } from '../src/brokers/flex-fetch.ts';
import { same } from './same.ts';

const first = randomUUID();
const second = randomUUID();
const account = { id: randomUUID(), portfolio: 'main', name: 'One', taxType: null };
const accounts = { [first]: account, [second]: { ...account, id: randomUUID(), name: 'Two' } };
const stock = 'symbol="ZQAB" currency="USD"';
const date = 'dateTime="20300102;120000"';
const activities = '<Trades/><CashTransactions/><Transfers/>';

function statement(rows: string, id = first) {
  return `<FlexStatement accountId="${id}" toDate="20300131">${rows}</FlexStatement>`;
}

function report(rows: string) {
  return `<FlexQueryResponse><FlexStatements>${rows}</FlexStatements></FlexQueryResponse>`;
}

function read(rows: string) {
  const [result] = readReport(report(statement(rows)), accounts);
  assert.ok(result);
  return result;
}

test('summary positions with and without a level exclude individual lots', () => {
  const result = read(`<OpenPositions>
    <OpenPosition ${stock} position="2" costBasisMoney="60" positionValue="70"/>
    <OpenPosition ${stock} levelOfDetail="SUMMARY" position="1" costBasisMoney="25" positionValue="35"/>
    <OpenPosition ${stock} levelOfDetail="LOT" position="2" costBasisMoney="60" openDateTime="20290315;090000"/>
  </OpenPositions>`);
  same(result, {
    account,
    day: '2030-01-31',
    holdings: { complete: true, rows: [{ symbol: 'ZQAB', quantity: 3, cost: 85, value: 105, currency: 'USD' }] },
    openLots: { complete: true, rows: [{ symbol: 'ZQAB', quantity: 2, cost: 60, acquired: '2029-03-15' }] },
  });
});

test('a lot alone does not assert an empty summary and vice versa', () => {
  for (const level of ['LOT', 'SUMMARY']) {
    const result = read(
      `<OpenPositions><OpenPosition ${stock} position="2" levelOfDetail="${level}"/></OpenPositions>`,
    );
    assert.equal(result.holdings.complete, level === 'SUMMARY');
    assert.equal(result.openLots.complete, level === 'LOT');
  }
});

test('closed trades supply sold lots only in the absence of Lot rows', () => {
  const fields = `${stock} ${date} openDateTime="20291201" quantity="-2" cost="50"`;
  const trade = `<Trade levelOfDetail="CLOSED_LOT" ${fields} fifoPnlRealized="-5"/>`;
  const lot = `<Lot ${fields} fifoPnlRealized="8"/>`;
  same(read(`<Trades>${trade}</Trades>`).closedLots, [{ proceeds: 45 }]);
  same(read(`<Trades>${trade}${lot}</Trades>`).closedLots, [
    { quantity: 2, cost: 50, acquired: '2029-12-01', closed: '2030-01-02', proceeds: 58 },
  ]);
});

test('executions keep positive fees and exchange the sold currency for the bought one', () => {
  const trade = `<Trade ${date} levelOfDetail="EXECUTION" tradePrice="2"`;
  const result = read(`<Trades>
    ${trade} ${stock} buySell="BUY" quantity="5" ibCommission="-1"/>
    ${trade} ${stock} buySell="SELL" quantity="-3" ibCommission="-0.5"/>
    ${trade} assetCategory="CASH" symbol="EUR.USD" currency="USD" buySell="BUY" quantity="10"/>
    ${trade} assetCategory="CASH" symbol="EUR.USD" currency="USD" buySell="SELL" quantity="-10"/>
  </Trades>`);
  same(result.transactions, [
    { kind: 'buy', quantity: 5, price: 2, fees: 1, account: account.id },
    { kind: 'sell', quantity: 3, price: 2, fees: 0.5 },
    { kind: 'exchange', currency: 'USD', amount: 20, toCurrency: 'EUR', toAmount: 10 },
    { kind: 'exchange', currency: 'EUR', amount: 10, toCurrency: 'USD', toAmount: 20 },
  ]);
});

test('cash activity uses the sign for withdrawals and interest paid', () => {
  const cash = `<CashTransaction ${date} currency="USD"`;
  same(
    read(`<CashTransactions>
    ${cash} type="Dividends" symbol="ZQAB" amount="5"/>
    ${cash} type="Broker Interest Received" amount="6"/>
    ${cash} type="Broker Interest Paid" amount="-3"/>
    ${cash} type="Other Fees" amount="-1"/>
    ${cash} type="Deposits &amp; Withdrawals" amount="10"/>
    ${cash} type="Deposits &amp; Withdrawals" amount="-9"/>
  </CashTransactions>`).transactions,
    [
      { kind: 'dividend', symbol: 'ZQAB', amount: 5 },
      { kind: 'interest', amount: 6 },
      { kind: 'fee', amount: 3 },
      { kind: 'fee', amount: 1 },
      { kind: 'deposit', amount: 10 },
      { kind: 'withdrawal', amount: 9 },
    ],
  );
});

test('transfers use direction and unsigned quantities', () => {
  same(
    read(`<Transfers>
    <Transfer ${stock} date="20300102" direction="IN" quantity="4"/>
    <Transfer ${stock} date="20300102" direction="OUT" quantity="-2"/>
  </Transfers>`).transactions,
    [
      { kind: 'transfer-in', quantity: 4 },
      { kind: 'transfer-out', quantity: 2 },
    ],
  );
});

test('a cash transfer cannot fail the report or lose its amount', () => {
  const cash = `<Transfer assetCategory="CASH" currency="USD" date="20300102" quantity="0"`;
  same(
    read(`<Transfers>
    ${cash} direction="IN" cashTransfer="40"/>
    ${cash} direction="OUT" cashTransfer="-15"/>
  </Transfers>`).transactions,
    [
      { kind: 'deposit', amount: 40 },
      { kind: 'withdrawal', amount: 15 },
    ],
  );
});

test('a price or amount of zero is counted and cannot fail the report', () => {
  const result = read(`<Trades>
    <Trade ${stock} ${date} levelOfDetail="EXECUTION" buySell="SELL" quantity="-1" tradePrice="0"/>
  </Trades><CashTransactions>
    <CashTransaction ${date} currency="USD" type="Other Fees" amount="0"/>
  </CashTransactions><Transfers/>`);
  same(result, { transactions: [], transactionsComplete: false, unknownTypes: { EXECUTION: 1, 'Other Fees': 1 } });
});

test('a refunded fee or tax is not recorded as paid', () => {
  const types = ['Withholding Tax', 'Other Fees', 'Commission Adjustments', 'Fees'];
  const rows = types.map((type) => `<CashTransaction ${date} currency="USD" type="${type}" amount="2"/>`);
  same(
    read(`<CashTransactions>${rows.join('')}</CashTransactions>`).transactions,
    types.map(() => ({ kind: 'interest', amount: 2 })),
  );
});

test('a commission cannot be lost on an exchange or charged when it is a rebate', () => {
  const trade = `<Trade ${date} levelOfDetail="EXECUTION" buySell="BUY" quantity="10" tradePrice="2"`;
  const forex = `${trade} assetCategory="CASH" symbol="EUR.USD" currency="USD"`;
  same(
    read(`<Trades>
    ${forex} ibCommission="-2" ibCommissionCurrency="GBP"/>
    ${trade} ${stock} ibCommission="0.5"/>
  </Trades>`).transactions,
    [
      { kind: 'exchange' },
      { kind: 'fee', currency: 'GBP', amount: 2 },
      { kind: 'buy', price: 2 },
      { kind: 'interest', currency: 'USD', amount: 0.5 },
    ],
  );
  same(read(`<Trades>${forex} ibCommission="-2"/></Trades>`), { transactions: [], transactionsComplete: false });
});

test('an option or a bond is not valued at quantity times the quoted price', () => {
  const trade = `<Trade ${stock} ${date} levelOfDetail="EXECUTION"`;
  same(
    read(`<Trades>
    ${trade} buySell="BUY" quantity="1" tradePrice="2.5" multiplier="100"/>
    ${trade} buySell="SELL" quantity="-1000" tradePrice="99" multiplier="1" proceeds="990"/>
  </Trades>`).transactions,
    [
      { kind: 'buy', quantity: 1, price: 250 },
      { kind: 'sell', quantity: 1000, price: 0.99 },
    ],
  );
});

test('cash excludes the total in the base currency', () => {
  same(
    read(`<CashReport>
    <CashReportCurrency currency="BASE_SUMMARY" endingCash="15"/>
    <CashReportCurrency currency="USD" endingCash="20"/>
    <CashReportCurrency currency="EUR" endingCash="-4"/>
  </CashReport>`).cash,
    [
      { currency: 'USD', amount: 20 },
      { currency: 'EUR', amount: -4 },
    ],
  );
});

test('empty sections do not make missing sections in the next account complete', () => {
  const rows = statement(`<OpenPositions/><CashReport/>${activities}`) + statement('<Trades/><Transfers/>', second);
  same(readReport(report(rows), accounts), [
    { holdings: { complete: true, rows: [] }, openLots: { complete: true }, cash: [], transactionsComplete: true },
    {
      account: accounts[second],
      holdings: { complete: false },
      openLots: { complete: false },
      cash: null,
      transactionsComplete: false,
    },
  ]);
});

test('unknown activity is counted by type, level or row name for its account only', () => {
  const rows = `<Trades><Trade levelOfDetail="OTHER"/><Extra/></Trades><Transfers/>
    <CashTransactions><CashTransaction type="New"/><CashTransaction type="New"/></CashTransactions>`;
  same(readReport(report(statement(rows) + statement(activities, second)), accounts), [
    { transactionsComplete: false, unknownTypes: { New: 2, OTHER: 1, Extra: 1 } },
    { transactionsComplete: true, unknownTypes: {} },
  ]);
});

test('blank balances cannot clear a position or cash', () => {
  assert.throws(() => read(`<OpenPositions><OpenPosition ${stock} position=""/></OpenPositions>`), /quantity/);
  assert.throws(() => read('<CashReport><CashReportCurrency currency="USD" endingCash=""/></CashReport>'), /amount/);
});

test('a cut second statement invalidates the report', () => {
  assert.throws(() => readReport(report(`${statement(activities)}<FlexStatement><Trades>`), accounts));
});

test('a missing response end tag invalidates even a closed statement', () => {
  assert.throws(() => readReport(report(statement(activities)).replace('</FlexQueryResponse>', ''), accounts));
});

test('unknown accounts stay out of errors', () => {
  const id = randomUUID();
  assert.throws(() => readReport(report(statement('', id)), accounts), { message: 'Unknown Flex account' });
});

test('a foreign holding, its lots, purchase and dividend share one listing symbol', () => {
  const listed = 'symbol="ZQAB" currency="EUR" listingExchange="SBF"';
  const result = read(`<OpenPositions>
    <OpenPosition ${listed} position="2" costBasisMoney="60" positionValue="70"/>
    <OpenPosition ${listed} levelOfDetail="LOT" position="2" costBasisMoney="60" openDateTime="20290315;090000"/>
  </OpenPositions><Trades>
    <Trade ${listed} ${date} levelOfDetail="EXECUTION" buySell="BUY" quantity="2" tradePrice="6"/>
    <Lot ${listed} ${date} openDateTime="20291201" quantity="1" cost="30"/>
  </Trades><CashTransactions>
    <CashTransaction ${date} type="Dividends" symbol="ZQAB" currency="USD" amount="2"/>
  </CashTransactions><Transfers/>`);
  same(result, {
    source: 'flex',
    holdings: { complete: true, rows: [{ symbol: 'ZQAB.PA', currency: 'EUR', quantity: 2 }] },
    openLots: { complete: true, rows: [{ symbol: 'ZQAB.PA', quantity: 2 }] },
    closedLots: [{ symbol: 'ZQAB.PA', quantity: 1 }],
    transactionsComplete: true,
    transactions: [
      { kind: 'buy', symbol: 'ZQAB.PA', currency: 'EUR', quantity: 2 },
      { kind: 'dividend', symbol: 'ZQAB.PA', currency: 'USD', amount: 2 },
    ],
    unknownTypes: {},
  });
});

test('a USD listing stays bare even with a foreign exchange code', () => {
  const listed = 'symbol="ZQAB" currency="USD" listingExchange="SBF"';
  const result = read(`<OpenPositions>
    <OpenPosition ${listed} position="1"/>
    <OpenPosition ${listed} levelOfDetail="LOT" position="1"/>
  </OpenPositions><Trades>
    <Trade ${listed} ${date} levelOfDetail="EXECUTION" buySell="BUY" quantity="1" tradePrice="5"/>
  </Trades><CashTransactions>
    <CashTransaction ${date} type="Dividends" ${listed} amount="1"/>
  </CashTransactions><Transfers/>`);
  same(result, {
    holdings: { rows: [{ symbol: 'ZQAB' }] },
    openLots: { rows: [{ symbol: 'ZQAB' }] },
    transactions: [
      { kind: 'buy', symbol: 'ZQAB' },
      { kind: 'dividend', symbol: 'ZQAB' },
    ],
  });
});

test('a USD payment cannot hide a foreign listing', () => {
  const listed = 'symbol="ZQAB" currency="EUR" listingExchange="SBF"';
  const paid = 'symbol="ZQAB" currency="USD"';
  const result = read(`<OpenPositions>
    <OpenPosition ${listed} position="2"/>
    <OpenPosition ${listed} levelOfDetail="LOT" position="2"/>
  </OpenPositions><Trades>
    <Trade ${paid} listingExchange="SBF" ${date} levelOfDetail="EXECUTION" buySell="BUY" quantity="2" tradePrice="6"/>
  </Trades><CashTransactions>
    <CashTransaction ${date} type="Dividends" ${paid} amount="2"/>
  </CashTransactions><Transfers/>`);
  same(result, {
    holdings: { rows: [{ symbol: 'ZQAB.PA' }] },
    openLots: { rows: [{ symbol: 'ZQAB.PA' }] },
    transactions: [
      { kind: 'buy', symbol: 'ZQAB.PA' },
      { kind: 'dividend', symbol: 'ZQAB.PA' },
    ],
  });
});

test('rows without an exchange inherit the listing from the holding or trade', () => {
  const listed = 'symbol="ZQAB" currency="EUR" listingExchange="SBF"';
  const bare = 'symbol="ZQAB"';
  const result = read(`<OpenPositions>
    <OpenPosition ${listed} position="2"/>
    <OpenPosition ${bare} currency="EUR" levelOfDetail="LOT" position="2" openDateTime="20290315;090000"/>
  </OpenPositions><Trades>
    <Trade ${bare} currency="USD" ${date} levelOfDetail="EXECUTION" buySell="BUY" quantity="1" tradePrice="5"/>
    <Lot ${bare} currency="USD" ${date} openDateTime="20291201" quantity="1" cost="5"/>
    <Trade ${bare} currency="USD" ${date} levelOfDetail="CLOSED_LOT" quantity="-1" cost="5" openDateTime="20291201" fifoPnlRealized="1"/>
  </Trades><Transfers>
    <Transfer ${bare} currency="EUR" date="20300102" direction="IN" quantity="1"/>
  </Transfers><CashTransactions>
    <CashTransaction ${date} type="Dividends" ${bare} currency="USD" amount="1"/>
  </CashTransactions>`);
  same(result, {
    holdings: { rows: [{ symbol: 'ZQAB.PA' }] },
    openLots: { rows: [{ symbol: 'ZQAB.PA' }] },
    closedLots: [{ symbol: 'ZQAB.PA' }],
    transactions: [
      { kind: 'buy', symbol: 'ZQAB.PA' },
      { kind: 'transfer-in', symbol: 'ZQAB.PA' },
      { kind: 'dividend', symbol: 'ZQAB.PA' },
    ],
  });
});

test('an unknown exchange on a holding does not make readable history incomplete', () => {
  const result = read(`<OpenPositions>
    <OpenPosition symbol="ZQAA" currency="EUR" listingExchange="ZQEX" position="1"/>
  </OpenPositions>${activities}`);
  same(result, {
    holdings: { rows: [{ symbol: 'ZQAA.EUR' }] },
    transactionsComplete: true,
    unknownTypes: { ZQEX: 1 },
  });
});

test('an unknown exchange on an unread trade is still counted by code', () => {
  const result = read(`<Trades>
    <Trade symbol="ZQAB" currency="EUR" listingExchange="ZQEX" ${date} levelOfDetail="EXECUTION" buySell="BUY" quantity="1" tradePrice="0"/>
  </Trades><CashTransactions/><Transfers/>`);
  same(result, { transactionsComplete: false, unknownTypes: { EXECUTION: 1, ZQEX: 1 } });
});

test('a dividend without an exchange inherits from another cash row of the same ticker', () => {
  for (const type of ['Dividends', 'Withholding Tax']) {
    const result = read(`<CashTransactions>
      <CashTransaction ${date} type="Dividends" symbol="ZQAB" currency="USD" amount="2"/>
      <CashTransaction ${date} type="${type}" symbol="ZQAB" currency="EUR" listingExchange="SBF" amount="${
        type === 'Dividends' ? '3' : '-1'
      }"/>
    </CashTransactions>`);
    same(result.transactions, [
      { kind: 'dividend', symbol: 'ZQAB.PA', currency: 'USD' },
      { kind: type === 'Dividends' ? 'dividend' : 'fee', symbol: 'ZQAB.PA', currency: 'EUR' },
    ]);
  }
});

test('one ticker in USD and CAD are two holdings and a third-currency dividend inherits neither', () => {
  const result = read(`<OpenPositions>
    <OpenPosition ${stock} position="2"/>
    <OpenPosition symbol="ZQAB" currency="CAD" listingExchange="TSE" position="3"/>
  </OpenPositions><CashTransactions>
    <CashTransaction ${date} type="Dividends" symbol="ZQAB" currency="EUR" amount="1"/>
  </CashTransactions>`);
  same(result, {
    holdings: { rows: [{ symbol: 'ZQAB' }, { symbol: 'ZQAB.TO' }] },
    transactions: [{ kind: 'dividend', symbol: 'ZQAB.EUR', currency: 'EUR' }],
  });
});

test('an unknown exchange is counted by its code and never by a symbol', () => {
  const result = read(`<OpenPositions>
    <OpenPosition symbol="ZQAA" currency="EUR" listingExchange="ZQEX" position="1"/>
    <OpenPosition symbol="ZQBB" currency="CAD" listingExchange="ZQEX" position="2"/>
  </OpenPositions><Trades>
    <Trade symbol="ZQCC" currency="EUR" listingExchange="ZQEX" exchange="ZQVENUE" ${date} levelOfDetail="EXECUTION" buySell="BUY" quantity="1" tradePrice="5"/>
  </Trades>`);
  same(result, {
    holdings: { rows: [{ symbol: 'ZQAA.EUR' }, { symbol: 'ZQBB.TO' }] },
    transactions: [{ symbol: 'ZQCC.EUR' }],
    unknownTypes: { ZQEX: 3 },
  });
});

test('external entities cannot read files', () => {
  const dtd = `<!DOCTYPE FlexQueryResponse [<!ENTITY outside SYSTEM "${import.meta.url}">]>`;
  assert.throws(() => readReport(dtd + report(statement('<Trades>&outside;</Trades>')), accounts), /Invalid Flex XML/);
});

const token = randomUUID();
const success = '<Response><Status>Success</Status><ReferenceCode>001</ReferenceCode></Response>';
function fail(code: number) {
  return `<Response><Status>Fail</Status><ErrorCode>${code}</ErrorCode><ErrorMessage>${token}</ErrorMessage></Response>`;
}

function server(replies: string[]) {
  let time = 0;
  const calls: number[] = [];
  const paths: string[] = [];
  const http = createServer((request, response) => {
    calls.push(time);
    const url = new URL(request.url ?? '', 'http://localhost');
    assert.equal(url.searchParams.get('t'), token);
    assert.equal(url.searchParams.get('v'), '3');
    paths.push(`/${url.pathname.split('/').at(-1)}?${url.searchParams.get('q')}`);
    response.end(replies.shift());
  });
  // Run the HTTP server over a fresh in-memory connection per request.
  function send(url: URL) {
    return new Promise<string>((resolve, reject) => {
      const [client, socket] = duplexPair();
      http.emit('connection', socket);
      get(
        { path: url.pathname + url.search, createConnection: () => client, headers: { connection: 'close' } },
        (response) => resolve(text(response)),
      ).on('error', reject);
    });
  }
  const fetch = flexClient(
    send,
    () => time,
    async (ms) => {
      time += ms;
    },
  );
  return { calls, paths, run: () => fetch(token, 'query') };
}

test('both steps retry by code and polling keeps the original reference', async () => {
  const xml = report(statement(''));
  const client = server([fail(1004), success, fail(1019).replaceAll('Response', 'FlexQueryResponse'), xml]);
  assert.equal(await client.run(), xml);
  assert.deepEqual(client.paths, [
    '/SendRequest?query',
    '/SendRequest?query',
    '/GetStatement?001',
    '/GetStatement?001',
  ]);
  assert.deepEqual(client.calls, [0, 2000, 3000, 5000]);
});

test('the fifth retryable failure ends polling without exposing the response', async () => {
  const client = server([success, ...[1001, 1009, 1018, 1021, 1019].map(fail)]);
  await assert.rejects(client.run(), { message: 'Flex request rejected' });
  assert.deepEqual(client.calls, [0, 1000, 3000, 9000, 24000, 54000]);
});

test('expired tokens have a distinct error and final codes never retry', async () => {
  const client = server([fail(1012), fail(1015)]);
  await assert.rejects(client.run(), ExpiredTokenError);
  await assert.rejects(client.run(), { message: 'Flex request rejected' });
  assert.equal(client.calls.length, 2);
});

test('the eleventh request waits for the minute even across reports', async () => {
  const client = server(
    Array(6)
      .fill([success, report(statement(''))])
      .flat(),
  );
  for (let i = 0; i < 6; i++) await client.run();
  assert.deepEqual(client.calls.slice(-3), [9000, 60000, 61000]);
});

test('transport errors cannot expose a URL containing the token', async () => {
  const run = flexClient(async (url) => {
    throw new Error(url.href);
  });
  await assert.rejects(run(token, 'query'), { message: 'Flex request failed' });
});
