import type { Sum } from '../../core/adds.ts';
import { complete } from '../../parts/figures.ts';
import { calculate } from './calculate.ts';
import type { AccountsProps } from './feature.ts';

export default function adds(data: Omit<AccountsProps, 'query'>): Sum[] {
  const { accounts, sections, total } = calculate(data);
  return [
    ...accounts.map(({ value, cash, together }) => ({
      name: 'account',
      total: complete(together),
      parts: [complete(value), complete(cash)],
    })),
    ...sections.map(({ heading, rows }) => ({
      name: 'kind',
      total: complete(heading.together),
      parts: rows.map(({ together }) => complete(together)),
    })),
    ...(total
      ? [{ name: 'total', total: complete(total.together), parts: accounts.map(({ together }) => complete(together)) }]
      : []),
  ];
}
