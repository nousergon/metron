/** The figures in a company's latest report, in today's shares. */
export type Fact = {
  concept: string;
  unit: string;
  start?: string | null;
  end: string;
  value: number;
  form: string;
  filed: string;
};

// A reader can discard unrelated concepts after noting the report date and form.
export type Facts = readonly Fact[] & { reportDay?: string; abroad?: boolean };
export type CompanyInput = {
  price?: number | null;
  facts: Facts | null;
  splits?: readonly { day: string; ratio: number }[];
  abroad?: boolean;
  today?: string;
};

const names = {
  revenue: [
    'RevenueFromContractWithCustomerExcludingAssessedTax',
    'Revenues',
    'RevenueFromContractWithCustomerIncludingAssessedTax',
  ],
  income: ['NetIncomeLoss', 'ProfitLoss'],
  operating: ['OperatingIncomeLoss'],
  gross: ['GrossProfit'],
  cost: ['CostOfGoodsAndServicesSold', 'CostOfRevenue'],
  depreciation: [
    'DepreciationDepletionAndAmortization',
    'DepreciationAmortizationAndAccretionNet',
    'DepreciationAndAmortization',
  ],
  operations: ['NetCashProvidedByUsedInOperatingActivities'],
  investment: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets'],
  eps: ['EarningsPerShareDiluted'],
  equity: ['StockholdersEquity'],
  assets: ['Assets'],
  current: ['AssetsCurrent'],
  liabilities: ['LiabilitiesCurrent'],
  inventory: ['InventoryNet'],
  cash: ['CashAndCashEquivalentsAtCarryingValue'],
  securities: ['MarketableSecuritiesCurrent', 'ShortTermInvestments'],
  longDebt: ['LongTermDebtNoncurrent'],
  shortDebt: ['DebtCurrent', 'LongTermDebtCurrent'],
  diluted: ['WeightedAverageNumberOfDilutedSharesOutstanding'],
  shares: ['EntityCommonStockSharesOutstanding'],
};

type Item = keyof typeof names;
type Figure = number | null;
const concepts = new Map<string, { item: Item; rank: number }>();
for (const item of Object.keys(names) as Item[]) {
  const prefix = item === 'shares' ? 'dei:' : 'us-gaap:';
  for (const [rank, name] of names[item].entries()) concepts.set(prefix + name, { item, rank });
}

export function needed(concept: string) {
  return concepts.has(concept);
}

export function reportsAbroad(form: string) {
  return /^(20-F|40-F|6-K)(\/A)?$/.test(form);
}

function day(date: string) {
  return Date.parse(date) / 86_400_000;
}

type Period = { start: number; end: number; value: number; filed: string; rank: number };

function periods(facts: readonly Fact[], splits: CompanyInput['splits']) {
  const items = new Map<Item, Map<string, Period>>();
  for (const fact of facts) {
    const name = concepts.get(fact.concept);
    if (!name || !Number.isFinite(fact.value)) continue;
    const { item, rank } = name;
    const unit = item === 'eps' ? 'USD/shares' : item === 'shares' || item === 'diluted' ? 'shares' : 'USD';
    if (fact.unit !== unit) continue;
    const rows = items.get(item) ?? new Map<string, Period>();
    items.set(item, rows);
    const key = `${fact.start ?? ''}/${fact.end}`;
    const old = rows.get(key);
    if (old && (old.rank < rank || (old.rank === rank && old.filed >= fact.filed))) continue;

    let value = fact.value;
    if (unit !== 'USD') {
      for (const split of splits ?? []) {
        if (split.day > fact.filed) value = item === 'eps' ? value / split.ratio : value * split.ratio;
      }
    }
    const end = day(fact.end);
    rows.set(key, { start: fact.start ? day(fact.start) : end, end, value, filed: fact.filed, rank });
  }
  // For diluted shares the shortest period at the latest end comes first.
  return (item: Item) => Array.from(items.get(item)?.values() ?? []).sort((a, b) => b.end - a.end || b.start - a.start);
}

function trailing(rows: Period[], end: number): Figure {
  const year = rows.find((row) => row.end <= end + 10 && row.end - row.start >= 350 && row.end - row.start <= 380);
  if (!year) return null;
  if (end - year.end <= 10) return year.value;
  if (end - year.end >= 350) return null;

  // Match fiscal year to date on both sides, even when the company changed the concept.
  const since = rows.find((row) => row.start === year.end + 1 && Math.abs(row.end - end) <= 10);
  if (!since) return null;
  const before = rows.find((row) => row.start === year.start && Math.abs(row.end - (since.end - 365)) <= 10);
  return before ? year.value + since.value - before.value : null;
}

function sum(a: Figure, b: Figure): Figure {
  return a === null || b === null ? null : a + b;
}

function difference(a: Figure, b: Figure): Figure {
  return a === null || b === null ? null : a - b;
}

function expired(reportDay: string, today: string) {
  const report = new Date(reportDay);
  const month = report.getUTCMonth() + 15;
  const last = new Date(Date.UTC(report.getUTCFullYear(), month + 1, 0));
  last.setUTCDate(Math.min(report.getUTCDate(), last.getUTCDate()));
  return today > last.toISOString().slice(0, 10);
}

export function company({ facts, price, splits, abroad, today }: CompanyInput) {
  let reportDay = facts?.reportDay ?? null;
  abroad ||= facts?.abroad;
  for (const row of facts ?? []) {
    if (row.concept.startsWith('us-gaap:') && (!reportDay || row.end > reportDay)) reportDay = row.end;
    abroad ||= reportsAbroad(row.form);
  }
  const end = reportDay ? day(reportDay) : NaN;
  const stale = today && reportDay && expired(reportDay, today);
  const rows = periods(stale || !reportDay ? [] : (facts ?? []), splits);
  const balance = (item: Item) => rows(item).find((row) => row.end === end && row.start === end)?.value ?? null;
  const year = (item: Item) => trailing(rows(item), end);
  const previous = (item: Item) => trailing(rows(item), end - 365);

  const reasons: Record<string, string> = {};
  function ratio(key: string, top: Figure, bottom: Figure): Figure {
    if (bottom !== null && bottom <= 0) reasons[key] = 'negative';
    return top !== null && bottom !== null && bottom > 0 ? top / bottom : null;
  }

  const shares = abroad
    ? null
    : (rows('shares').find((row) => end - row.end <= 200)?.value ??
      rows('diluted').find((row) => end - row.end <= 365)?.value ??
      null);
  const quote = price && price > 0 ? price : null;
  const marketCap = quote !== null && shares !== null ? quote * shares : null;
  const equity = balance('equity');
  const cash = sum(balance('cash'), balance('securities') ?? 0);
  const long = balance('longDebt');
  const short = balance('shortDebt');
  const debt = long === null ? short : long + (short ?? 0);
  const netDebt = difference(debt, cash);
  const enterpriseValue = sum(marketCap, netDebt);
  const current = balance('current');
  const liabilities = balance('liabilities');

  const revenue = year('revenue');
  const income = year('income');
  const operating = year('operating');
  const gross = year('gross') ?? difference(revenue, year('cost'));
  const ebitda = sum(operating, year('depreciation'));
  const earnings = year('eps');
  const epsGrowth = difference(ratio('epsGrowth', earnings, previous('eps')), 1);
  const eps = abroad ? null : earnings;
  const pe = ratio('pe', quote, eps);
  const bookPerShare = ratio('bookPerShare', equity, shares);
  const revenuePerShare = ratio('revenuePerShare', revenue, shares);

  const valuation = {
    marketCap,
    eps,
    pe,
    bookPerShare,
    pb: ratio('pb', quote, bookPerShare),
    revenuePerShare,
    ps: ratio('ps', quote, revenuePerShare),
    enterpriseValue,
    ebitda,
    evToEbitda: ratio('evToEbitda', enterpriseValue, ebitda),
    peg: ratio('peg', pe, epsGrowth === null ? null : epsGrowth * 100),
  };
  const leverage = {
    cash,
    debt,
    netDebt,
    debtToEquity: ratio('debtToEquity', debt, equity),
    netDebtToEbitda: ratio('netDebtToEbitda', netDebt, ebitda),
    currentRatio: ratio('currentRatio', current, liabilities),
    quickRatio: ratio('quickRatio', difference(current, balance('inventory')), liabilities),
  };
  const accounting = {
    revenue,
    revenueGrowth: difference(ratio('revenueGrowth', revenue, previous('revenue')), 1),
    epsGrowth,
    grossMargin: ratio('grossMargin', gross, revenue),
    operatingMargin: ratio('operatingMargin', operating, revenue),
    returnOnEquity: ratio('returnOnEquity', income, equity),
    returnOnAssets: ratio('returnOnAssets', income, balance('assets')),
    freeCashFlow: difference(year('operations'), year('investment')),
  };

  if (reasons.pe || reasons.epsGrowth) reasons.peg = 'negative';
  const missing = abroad
    ? 'reports abroad'
    : facts === null
      ? 'a fund'
      : stale || !reportDay
        ? 'no report for 15 months'
        : "the company doesn't report it";
  for (const [key, value] of Object.entries({ ...valuation, ...leverage, ...accounting })) {
    if (value === null) reasons[key] ??= missing;
  }
  return { reportDay, valuation, leverage, accounting, reasons };
}
