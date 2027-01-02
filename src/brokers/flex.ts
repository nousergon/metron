import { createHash } from 'node:crypto';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { readLine, type Statement } from '../data/statement.ts';
import { marketSymbol } from './symbol.ts';

type Fields = Record<string, string>;
type Element = { name: string; fields: Fields; children: Element[]; text: string };
type FlexStatement = Statement & { transactionsComplete: boolean; unknownTypes: Record<string, number> };

const parser = new XMLParser({
  preserveOrder: true,
  ignoreDeclaration: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false,
});

function element(node: Record<string, unknown>): Element {
  const name = Object.keys(node).find((key) => key !== ':@');
  if (!name || !Array.isArray(node[name])) throw new Error('Invalid Flex element');
  const fields = (node[':@'] ?? {}) as Fields;
  const children: Element[] = [];
  let text = '';
  for (const child of node[name]) {
    if ('#text' in child) text += child['#text'];
    else children.push(element(child));
  }
  return { name, fields, children, text };
}

/** Reject DTDs before parsing, including any external entity declarations. */
export function readXml(xml: string): Element {
  try {
    if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error();
    const roots = parser.parse(xml);
    if (roots.length === 1) return element(roots[0]);
  } catch {
    // Parser errors can include the original input.
  }
  throw new Error('Invalid Flex XML');
}

function day(value: string | undefined) {
  return value?.replace(/^(\d{4})-?(\d\d)-?(\d\d)(?:[; T].*)?$/, '$1-$2-$3');
}

/** What a category says for sure. One of `STK` is a stock or a fund, and only the sub-category tells which. */
function kindOf({ assetCategory, subCategory }: Fields) {
  switch (assetCategory) {
    case 'STK':
      if (subCategory === 'ETF') return 'fund';
      return subCategory === 'COMMON' || subCategory === 'ADR' ? 'stock' : undefined;
    case 'FUND':
      return 'fund';
    case 'BOND':
    case 'BILL':
      return 'bond';
    case 'OPT':
      return 'option';
    case 'CRYPTO':
      return 'crypto';
  }
}

function money(value: string | undefined) {
  return value?.trim() ? Number(value) : null;
}

function cashKind(type: string | undefined, amount: number) {
  switch (type) {
    case 'Dividends':
    case 'Payment In Lieu Of Dividends':
      return amount > 0 ? 'dividend' : 'fee';
    case 'Broker Interest Received':
    case 'Broker Interest Paid':
    case 'Bond Interest Received':
    case 'Bond Interest Paid':
    case 'Interest':
      return amount > 0 ? 'interest' : 'fee';
    case 'Other Fees':
    case 'Commission Adjustments':
    case 'Withholding Tax':
    case 'Fees':
      // A refund is money received, but not money from outside.
      return amount > 0 ? 'interest' : 'fee';
    case 'Deposits/Withdrawals':
    case 'Deposits & Withdrawals':
      return amount > 0 ? 'deposit' : 'withdrawal';
  }
}

/** A row that gives nothing here is counted as unknown: zero is no price and no amount. */
function execution(row: Fields, symbol: string | undefined) {
  const { currency, buySell } = row;
  if (buySell !== 'BUY' && buySell !== 'SELL') return [];
  const buy = buySell === 'BUY';
  const quantity = Math.abs(Number(row.quantity));
  const price = Number(row.tradePrice);
  if (quantity === 0 || price === 0) return [];
  const forex = row.assetCategory === 'CASH';
  // Options and futures are priced per unit of the underlying, bonds in percent: the proceeds are neither.
  const value = Math.abs(money(row.proceeds) ?? quantity * price * (money(row.multiplier) ?? 1));
  if (value === 0) return [];
  const commission = money(row.ibCommission) ?? 0;
  const paidIn = row.ibCommissionCurrency || (forex ? undefined : currency);
  if (commission !== 0 && !paidIn) return [];
  // Negative is a charge, positive a rebate. Only a charge in the trade's own currency fits in its fees.
  const inTrade = !forex && commission < 0 && paidIn === currency;
  const separate =
    commission === 0 || inTrade
      ? []
      : [{ kind: commission < 0 ? 'fee' : 'interest', currency: paidIn, amount: Math.abs(commission) }];
  if (forex) {
    const [base, quote] = symbol?.split('.') ?? [];
    if (!base || quote !== currency) return [];
    const exchange = buy
      ? { kind: 'exchange', currency, amount: value, toCurrency: base, toAmount: quantity }
      : { kind: 'exchange', currency: base, amount: quantity, toCurrency: currency, toAmount: value };
    return [exchange, ...separate];
  }
  const trade = { kind: buy ? 'buy' : 'sell', symbol, quantity, price: value / quantity };
  return [{ ...trade, ...(inTrade && { fees: -commission }) }, ...separate];
}

function transaction(name: string, row: Fields, symbol: string | undefined) {
  const { direction } = row;
  if (name === 'Trade' && row.levelOfDetail === 'EXECUTION') return execution(row, symbol);
  if (name === 'CashTransaction') {
    const amount = Number(row.amount);
    const kind = cashKind(row.type, amount);
    if (kind && amount !== 0) return [{ kind, amount: Math.abs(amount), ...(symbol && { symbol }) }];
  }
  if (name === 'Transfer' && (direction === 'IN' || direction === 'OUT')) {
    const cash = row.assetCategory === 'CASH';
    const size = Math.abs(Number(cash ? row.cashTransfer : row.quantity));
    if (size === 0) return [];
    if (cash) return [{ kind: direction === 'IN' ? 'deposit' : 'withdrawal', amount: size }];
    return [{ kind: direction === 'IN' ? 'transfer-in' : 'transfer-out', symbol, quantity: size }];
  }
  return [];
}

function statement({ fields, children }: Element, account: Statement['account']): FlexStatement {
  // The first stock row with an exchange wins, even if it comes after a position.
  const listings = new Map<string, Fields>();
  for (const section of children) {
    for (const { fields: row } of section.children) {
      const { assetCategory, conid, listingExchange } = row;
      if (assetCategory !== 'STK' || !conid) continue;
      const previous = listings.get(conid);
      if (!previous || (listingExchange && !previous.listingExchange)) listings.set(conid, row);
    }
  }
  const symbols = new Map<string, string>();
  for (const [conid, { symbol, listingExchange }] of listings) {
    if (!symbol?.trim()) throw new Error('Missing Flex stock symbol');
    symbols.set(conid, marketSymbol(symbol, listingExchange));
  }

  const sections = new Set(children.map((section) => section.name));
  const holdings = [];
  const openLots = [];
  const closedLots = [];
  const transactions = [];
  const cash = [];
  const totals: Fields[] = [];
  const unknown = new Map<string, number>();
  const occurrences = new Map<string, number>();
  const hasLots = children.some((section) => section.children.some((row) => row.name === 'Lot'));
  let positionsKnown = sections.has('OpenPositions');
  let cashKnown = sections.has('CashReport');

  // Several lots can share a trade, and identical rows without ids can be distinct.
  function key(name: string, row: Fields) {
    const id = row.transactionID || row.tradeID;
    if (id && name !== 'Lot') return `${name}:${id}`;
    const hash = createHash('sha256')
      .update(JSON.stringify(row, Object.keys(row).sort()))
      .digest('hex');
    const count = (occurrences.get(hash) ?? 0) + 1;
    occurrences.set(hash, count);
    return `${name}:${hash}:${count}`;
  }

  for (const section of children) {
    for (const { name, fields: row } of section.children) {
      const { currency, levelOfDetail: level } = row;
      const symbol = symbols.get(row.conid ?? '') ?? row.symbol;
      if (name === 'OpenPosition') {
        const position = { symbol, currency, quantity: money(row.position), cost: money(row.costBasisMoney) };
        if (!level || level === 'SUMMARY') {
          const name = row.description?.trim() || undefined;
          holdings.push({ ...position, value: money(row.positionValue), name, kind: kindOf(row) });
          continue;
        }
        if (level === 'LOT') {
          openLots.push({ ...position, acquired: day(row.openDateTime) || null });
          continue;
        }
      }
      if (name === 'EquitySummaryByReportDateInBase') {
        totals.push(row);
        continue;
      }
      if (name === 'CashReportCurrency') {
        if (currency !== 'BASE_SUMMARY') cash.push({ currency, amount: money(row.endingCash) });
        continue;
      }
      if (name === 'Lot' || (name === 'Trade' && level === 'CLOSED_LOT')) {
        if (name === 'Trade' && hasLots) continue;
        const cost = money(row.cost);
        const gain = money(row.fifoPnlRealized);
        closedLots.push({
          key: key('Lot', row),
          symbol,
          currency,
          quantity: Math.abs(money(row.quantity) ?? Number.NaN),
          acquired: day(row.openDateTime) || null,
          closed: day(row.dateTime),
          cost,
          proceeds: cost === null || gain === null ? null : cost + gain,
        });
        continue;
      }
      const details = transaction(name, row, symbol);
      if (details.length) {
        const id = key(name, row);
        const date = day(row.dateTime || row.date || row.tradeDate);
        for (const [index, one] of details.entries()) {
          // The second one is the commission of the same trade.
          transactions.push({ key: index ? `${id}:commission` : id, date, currency, ...one });
        }
        continue;
      }
      if (section.name === 'OpenPositions') positionsKnown = false;
      if (section.name === 'CashReport') cashKnown = false;
      const type = row.type || level || name;
      unknown.set(type, (unknown.get(type) ?? 0) + 1);
    }
  }

  // One row for each day, in the currency that the report names beside the account. That of another day isn't the worth
  // of these holdings and this cash.
  const ofDay = totals.find(({ reportDate }) => day(reportDate) === day(fields.toDate));
  const base = ofDay?.currency || children.find(({ name }) => name === 'AccountInformation')?.fields.currency;
  const amount = money(ofDay?.total);
  const result = readLine({
    type: 'statement',
    source: 'flex',
    account,
    day: day(fields.toDate),
    holdings: { complete: positionsKnown && (holdings.length > 0 || !openLots.length), rows: holdings },
    openLots: { complete: positionsKnown && (openLots.length > 0 || !holdings.length), rows: openLots },
    cash: cashKnown ? cash : null,
    total: amount === null || !base ? null : { currency: base, amount },
    closedLots,
    transactions,
  });
  if (result.type !== 'statement') throw new Error('Invalid Flex statement');
  const transactionsComplete =
    !unknown.size && ['Trades', 'CashTransactions', 'Transfers'].every((name) => sections.has(name));
  return { ...result, transactionsComplete, unknownTypes: Object.fromEntries(unknown) };
}

/** Each account's sections describe only that account. An account that `find` doesn't know is only counted. */
export function readReport(
  xml: string,
  find: (number: string) => Statement['account'] | undefined,
): { statements: FlexStatement[]; unknown: number } {
  const root = readXml(xml);
  const statements = root.children.find((item) => item.name === 'FlexStatements');
  if (
    root.name !== 'FlexQueryResponse' ||
    !statements ||
    !xml.trimEnd().endsWith('</FlexQueryResponse>') ||
    (statements.fields.count !== undefined && Number(statements.fields.count) !== statements.children.length)
  ) {
    throw new Error('Incomplete Flex report');
  }
  const unknown = new Set<string>();
  const known = statements.children.flatMap((item) => {
    const number = item.fields.accountId;
    if (item.name !== 'FlexStatement' || !number) throw new Error('Invalid Flex statement');
    const account = find(number);
    if (account) return [statement(item, account)];
    unknown.add(number);
    return [];
  });
  return { statements: known, unknown: unknown.size };
}
