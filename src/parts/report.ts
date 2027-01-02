import { company, type Facts } from '../core/company.ts';
import type { PricesNowInput } from '../core/prices-now.ts';
import type { Row } from './figures.ts';

export type Reports = Readonly<Record<string, Facts | null>>;

/** The figures of a company's latest report at the dollar price that its row shows. */
export function reportOf(
  row: Row,
  reports: Reports | undefined,
  { histories }: Pick<PricesNowInput, 'histories'>,
  today: string,
) {
  const facts = reports && Object.hasOwn(reports, row.name) ? reports[row.name] : undefined;
  const splits = histories?.[row.name]?.flatMap(({ day, split }) =>
    split != null && split !== 1 && day <= today ? [{ day, ratio: split }] : [],
  );
  return company({
    facts: facts ?? (row.kind === 'fund' ? null : []),
    price: typeof row.price === 'number' ? row.price : null,
    splits: splits ?? [],
    today,
  });
}
