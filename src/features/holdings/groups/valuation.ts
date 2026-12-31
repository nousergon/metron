import type { company } from '../../../core/company.ts';
import { type Column, column } from '../../../parts/figures.ts';

type Company = ReturnType<typeof company>;

export function reported<Group extends 'valuation' | 'leverage' | 'accounting'>(group: Group) {
  return (key: keyof Company[Group] & string, title: string, format: Column['format'], phone = false) =>
    column(
      key,
      title,
      format,
      ({ company }) => {
        if (!company) return;
        const value = company[group][key] as number | null;
        const date = company.reportDay ? `Report of ${company.reportDay}` : '';
        const reason = [date, company.reasons[key]].filter(Boolean).join(' · ');
        return { value, reason, reported: true };
      },
      { phone },
    );
}

const valuation = reported('valuation');

export default {
  name: 'Valuation',
  columns: [
    valuation('marketCap', 'Market value', 'compact', true),
    valuation('eps', 'EPS', 'dollars'),
    valuation('pe', 'P/E', 'ratio', true),
    valuation('bookPerShare', 'Book value per share', 'dollars'),
    valuation('pb', 'P/B', 'ratio'),
    valuation('revenuePerShare', 'Revenue per share', 'dollars'),
    valuation('ps', 'P/S', 'ratio'),
    valuation('enterpriseValue', 'Enterprise value', 'compact'),
    valuation('ebitda', 'EBITDA', 'compact'),
    valuation('evToEbitda', 'EV/EBITDA', 'ratio'),
    valuation('peg', 'PEG', 'ratio'),
  ],
};
