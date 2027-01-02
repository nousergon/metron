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
  securities: [
    'MarketableSecuritiesCurrent',
    'ShortTermInvestments',
    'AvailableForSaleSecuritiesDebtSecuritiesCurrent',
    'DebtSecuritiesAvailableForSaleExcludingAccruedInterestCurrent',
  ],
  laterDebt: ['LongTermDebtNoncurrent', 'LongTermDebtAndCapitalLeaseObligations'],
  longDebt: ['LongTermDebt'],
  currentDebt: ['DebtCurrent'],
  currentPart: ['LongTermDebtCurrent'],
  borrowings: ['ShortTermBorrowings', 'CommercialPaper'],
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

export function filingDay(date: string): number {
  const time = Date.parse(date);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) {
    throw new Error('Invalid filing date');
  }
  return time / 86_400_000;
}

type Period = { start: number | null; end: number; value: number; filed: string; rank: number };

function periods(facts: readonly Fact[], splits: NonNullable<CompanyInput['splits']>) {
  const items = new Map<Item, Map<string, Period>>();
  for (const fact of facts) {
    const name = concepts.get(fact.concept);
    if (!name) continue;
    if (!Number.isFinite(fact.value)) throw new Error('Invalid fact value');
    const { item, rank } = name;
    const unit = item === 'eps' ? 'USD/shares' : item === 'shares' || item === 'diluted' ? 'shares' : 'USD';
    if (fact.unit !== unit) continue;
    const end = filingDay(fact.end);
    const start = fact.start ? filingDay(fact.start) : null;
    if (start !== null && start > end) throw new Error('Invalid filing period');
    filingDay(fact.filed);
    const rows = items.get(item) ?? new Map<string, Period>();
    items.set(item, rows);
    const key = `${start ?? ''}/${end}`;
    const old = rows.get(key);
    if (old && (old.rank < rank || (old.rank === rank && old.filed >= fact.filed))) continue;

    let value = fact.value;
    if (unit !== 'USD') {
      for (const split of splits) {
        if (split.day > fact.filed) value = item === 'eps' ? value / split.ratio : value * split.ratio;
      }
    }
    if (!Number.isFinite(value)) throw new Error('Invalid adjusted fact');
    rows.set(key, { start, end, value, filed: fact.filed, rank });
  }
  // Use the reported gross profit where available, otherwise compare revenue and cost for the very same period.
  const gross = items.get('gross') ?? new Map<string, Period>();
  for (const [key, revenue] of items.get('revenue') ?? []) {
    const cost = items.get('cost')?.get(key);
    if (cost && !gross.has(key)) gross.set(key, { ...revenue, value: revenue.value - cost.value });
  }
  items.set('gross', gross);
  // For diluted shares the shortest period at the latest end comes first.
  return (item: Item) =>
    Array.from(items.get(item)?.values() ?? []).sort(
      (a, b) => b.end - a.end || (b.start ?? -Infinity) - (a.start ?? -Infinity),
    );
}

function trailing(rows: Period[], end: number, interimTolerance: number): Figure {
  const year = rows.find(
    (row) => row.start !== null && row.end <= end + 10 && row.end - row.start >= 350 && row.end - row.start <= 380,
  );
  if (!year) return null;
  if (end - year.end <= 10) return year.value;
  if (end - year.end >= 350) return null;

  function closest(start: number | null, target: number, tolerance: number) {
    let best: Period | undefined;
    for (const row of rows) {
      if (row.start !== start || Math.abs(row.end - target) > tolerance) continue;
      if (!best || Math.abs(row.end - target) < Math.abs(best.end - target)) best = row;
    }
    return best;
  }

  // Match fiscal year to date on both sides, even when the company changed the concept.
  const since = closest(year.end + 1, end, interimTolerance);
  if (!since) return null;
  const before = closest(year.start, since.end - 365, 10);
  return before ? year.value + since.value - before.value : null;
}

function sum(a: Figure, b: Figure): Figure {
  return a === null || b === null ? null : a + b;
}

function difference(a: Figure, b: Figure): Figure {
  return a === null || b === null ? null : a - b;
}

type Debts = Record<'later' | 'long' | 'current' | 'currentPart' | 'borrowings', Figure>;

/**
 * All of the debt, or null where a part may be missing. What is due within a year is `current`: the part of the long
 * debt that is due by then, and the borrowings. `later` is without that part, and `long` has it.
 */
function allDebt({ later, long, current, currentPart, borrowings }: Debts): Figure {
  if (later !== null) return later + (current ?? (currentPart ?? 0) + (borrowings ?? 0));
  if (long === null) return null;
  if (current !== null && currentPart !== null) return long + Math.max(current - currentPart, borrowings ?? 0);
  // Nobody can tell how much of what is due within a year the long debt has in it.
  if (current && borrowings === null) return null;
  return long + (borrowings ?? 0);
}

function expired(reportDay: string, today: string) {
  const report = new Date(reportDay);
  const month = report.getUTCMonth() + 15;
  const last = new Date(Date.UTC(report.getUTCFullYear(), month + 1, 0));
  last.setUTCDate(Math.min(report.getUTCDate(), last.getUTCDate()));
  return today > last.toISOString().slice(0, 10);
}

export function company({ facts, price, splits = [], abroad, today }: CompanyInput) {
  let reportDay = facts?.reportDay ?? null;
  let foreignForms = facts?.abroad ?? false;
  for (const row of facts ?? []) {
    if (row.concept.startsWith('us-gaap:')) {
      filingDay(row.end);
      if (!reportDay || row.end > reportDay) reportDay = row.end;
    }
    foreignForms ||= reportsAbroad(row.form);
  }
  const end = reportDay ? filingDay(reportDay) : NaN;
  if (today !== undefined) filingDay(today);
  const stale = today && reportDay && expired(reportDay, today);
  if (!foreignForms && !stale && reportDay) {
    for (const split of splits) {
      filingDay(split.day);
      if (!Number.isFinite(split.ratio) || split.ratio <= 0) throw new Error('Invalid split ratio');
    }
  }
  // Foreign filings are unsupported. The caller's ADR flag alone only rules out per-share figures.
  const rows = periods(foreignForms || stale || !reportDay ? [] : (facts ?? []), splits);
  const balance = (item: Item) => rows(item).find((row) => row.end === end && row.start === null)?.value ?? null;
  const year = (item: Item) => trailing(rows(item), end, 0);
  const previous = (item: Item) => trailing(rows(item), end - 365, 10);

  const reasons: Record<string, string> = {};
  function ratio(key: string, top: Figure, bottom: Figure): Figure {
    if (bottom !== null && bottom <= 0) reasons[key] = 'negative';
    return top !== null && bottom !== null && bottom > 0 ? top / bottom : null;
  }

  const shares = abroad
    ? null
    : (rows('shares').find((row) => row.start === null && end - row.end <= 200)?.value ??
      rows('diluted').find((row) => row.start !== null && end - row.end <= 365)?.value ??
      null);
  const quote = price != null && Number.isFinite(price) && price > 0 ? price : null;
  if (shares !== null && shares <= 0) reasons.marketCap = 'negative';
  const marketCap = quote !== null && shares !== null && shares > 0 ? quote * shares : null;
  const equity = balance('equity');
  const cash = sum(balance('cash'), balance('securities') ?? 0);
  const debt = allDebt({
    later: balance('laterDebt'),
    long: balance('longDebt'),
    current: balance('currentDebt'),
    currentPart: balance('currentPart'),
    borrowings: balance('borrowings'),
  });
  const netDebt = difference(debt, cash);
  const enterpriseValue = sum(marketCap, netDebt);
  const current = balance('current');
  const liabilities = balance('liabilities');

  const revenue = year('revenue');
  const income = year('income');
  const operating = year('operating');
  const gross = year('gross');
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
  const missing =
    abroad || foreignForms
      ? 'reports abroad'
      : facts === null
        ? 'a fund'
        : stale || !reportDay
          ? 'no report for 15 months'
          : "the company doesn't report it";
  for (const [key, value] of Object.entries({ ...valuation, ...leverage, ...accounting })) {
    if (value === null) reasons[key] ??= missing;
    else if (!Number.isFinite(value)) throw new Error('Invalid company figure');
  }
  return { reportDay, valuation, leverage, accounting, reasons };
}
