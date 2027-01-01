import { Matrix, SingularValueDecomposition } from 'ml-matrix';

type Returns = Readonly<Record<string, readonly number[]>>;

export type RiskInput = {
  holdings: Returns;
  factors: Returns;
  weights: Readonly<Record<string, number>>;
};

export type RiskResult = {
  volatility: number;
  fromFactors: number;
  ownRisk: number;
  ownShare: number;
  exposures: Record<string, number>;
  shares: Record<string, number>;
  trackingError: number;
  /** What each counted holding brings: its part of the whole variance, and its exposure to the market. */
  holdings: Record<string, { share: number; market: number }>;
  leftOut: string[];
};

function centered(rows: (readonly number[])[]): Matrix {
  const days = new Matrix(rows).transpose();
  // Subtract the first day before averaging so constant returns become exactly zero.
  return days.subRowVector(days.getRow(0)).center('column');
}

/** Ledoit and Wolf (2004), with one row per day of centered returns. */
function covariance(days: Matrix): Matrix {
  const { rows: n, columns: k } = days;
  const sample = days.transpose().mmul(days);
  if (k === 1) return sample.div(n - 1);
  sample.div(n);

  const target = Matrix.eye(k).mul(sample.trace() / k);
  const d2 = Matrix.sub(sample, target).norm() ** 2 / k;
  if (d2 === 0) return sample;

  let sum = 0;
  for (let day = 0; day < n; day++) {
    const row = days.getRowVector(day);
    sum += row.transpose().mmul(row).sub(sample).norm() ** 2;
  }
  const b2 = Math.min(sum / (n * n * k), d2);
  const shrink = b2 / d2;
  return target.mul(shrink).add(sample.mul(1 - shrink));
}

function annual(variance: number): number {
  return Math.sqrt(252 * Math.max(0, variance));
}

export function risk({ holdings, factors, weights }: RiskInput): RiskResult | null {
  const leftOut: string[] = [];
  const rows: (readonly number[])[] = [];
  const included: { symbol: string; value: number }[] = [];
  let totalWeight = 0;
  for (const [symbol, weight] of Object.entries(weights)) {
    const row = holdings[symbol];
    if (!row) {
      leftOut.push(symbol);
      continue;
    }
    rows.push(row);
    included.push({ symbol, value: weight });
    totalWeight += weight;
  }
  if (totalWeight === 0) return null;

  const names = Object.keys(factors);
  const k = names.length;
  const market = factors.Market;
  if (!market) throw new Error('Market is required');
  const n = market.length;
  if ([...Object.values(factors), ...Object.values(holdings)].some((row) => row.length !== n)) {
    throw new Error('All return rows must have the same length');
  }
  if (n < k + 2) throw new Error(`At least ${k + 2} days are required for ${k} factors`);

  // Centering both sides fits a constant. Fit the index in the last column.
  const x = centered(Object.values(factors));
  const y = centered([...rows, market]);
  const fit = new SingularValueDecomposition(x).solve(y);
  const residuals = y.sub(x.mmul(fit));
  const index = fit.getColumnVector(rows.length);
  const exposure = Matrix.zeros(k, 1);
  let own = 0;
  const parts = included.map(({ symbol, value }, i) => {
    const weight = value / totalWeight;
    const weighted = fit.getColumnVector(i).mul(weight);
    const ownVariance = (weight * residuals.getColumnVector(i).norm()) ** 2 / (n - k - 1);
    exposure.add(weighted);
    own += ownVariance;
    return { symbol, weighted, ownVariance, market: fit.get(names.indexOf('Market'), i) };
  });

  const f = covariance(x);
  const marginal = f.mmul(exposure);
  const fromFactors = exposure.dot(marginal);
  const total = fromFactors + own;
  const active = Matrix.sub(exposure, index);
  return {
    volatility: annual(total),
    fromFactors: annual(fromFactors),
    ownRisk: annual(own),
    ownShare: total === 0 ? 0 : own / total,
    exposures: Object.fromEntries(names.map((name, i) => [name, exposure.get(i, 0)])),
    shares: Object.fromEntries(
      names.map((name, i) => [name, total === 0 ? 0 : (exposure.get(i, 0) * marginal.get(i, 0)) / total]),
    ),
    trackingError: annual(active.dot(f.mmul(active)) + own),
    holdings: Object.fromEntries(
      parts.map(({ symbol, weighted, ownVariance, market }) => [
        symbol,
        { share: total === 0 ? 0 : (weighted.dot(marginal) + ownVariance) / total, market },
      ]),
    ),
    leftOut,
  };
}
