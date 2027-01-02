'use client';

import { useState } from 'react';
import { Table, writeFigure } from '../../parts/table.tsx';
import { ifSold, type Sale } from '../../tax/sale.ts';
import type { Position } from './calculate.ts';

const fields = {
  shares: 'Shares',
  price: 'Price in dollars',
  short: 'Short-term tax in percent',
  long: 'Long-term tax in percent',
  state: 'State tax in percent',
};
export type Typed = Record<keyof typeof fields, string>;

/** An empty field is not zero. */
function number(typed: string) {
  return typed.trim() ? Number(typed) : Number.NaN;
}

const atFirst = (position: Position): Pick<Typed, 'shares' | 'price'> => ({
  shares: '',
  price: position.price === null ? '' : String(Number(position.price.toFixed(6))),
});

/** What the calculator says: a sale, or why there is none. The tax is known once all three rates are there. */
export function answer({ lots }: Position, day: string, typed: Typed) {
  if (!typed.shares.trim()) return 'Enter a number of shares.';
  const price = number(typed.price);
  if (!(price >= 0)) return 'Enter a price.';
  const rates = { short: number(typed.short) / 100, long: number(typed.long) / 100, state: number(typed.state) / 100 };
  const taxed = [typed.short, typed.long, typed.state].every((rate) => rate.trim());
  const sale = ifSold({
    lots,
    quantity: number(typed.shares),
    price,
    day,
    rates: taxed ? rates : { short: 0, long: 0, state: 0 },
    picks: null,
  });
  return 'refused' in sale ? sale.reason : { sale, taxed };
}

export function Answer({ position, day, typed }: { position: Position; day: string; typed: Typed }) {
  const result = answer(position, day, typed);
  if (typeof result === 'string') return <p>{result}</p>;
  const { sale, taxed } = result;
  const figures = [
    ['Proceeds', writeFigure(sale.proceeds, 'dollars')],
    ['Cost', writeFigure(sale.cost, 'dollars')],
    ['Short-term gain', writeFigure(sale.shortTerm, 'signed dollars')],
    ['Long-term gain', writeFigure(sale.longTerm, 'signed dollars')],
    ...(taxed
      ? ([
          ['Short-term tax', writeFigure(sale.taxShort, 'dollars')],
          ['Long-term tax', writeFigure(sale.taxLong, 'dollars')],
          ['State tax', writeFigure(sale.taxState, 'dollars')],
          ['Tax in all', writeFigure(sale.tax, 'dollars')],
        ] as const)
      : []),
  ] as const;
  return (
    <>
      <dl className="metron-table">
        {figures.map(([title, figure]) => (
          <div key={title}>
            <dt>{title}</dt>
            <dd>{figure}</dd>
          </div>
        ))}
      </dl>
      {!taxed && <p>The tax needs all three rates.</p>}
      <Table<Sale['lots'][number]>
        fixed
        query={{}}
        sections={[{ rows: sale.lots }]}
        total={null}
        empty=""
        columns={[
          { key: 'bought', title: 'Lot bought on', get: ({ lot }) => position.lots[lot]?.acquired ?? 'Day unknown' },
          { key: 'shares', title: 'Shares', format: 'number', phone: true, get: (one) => one.quantity },
          { key: 'gain', title: 'Gain', format: 'signed dollars', phone: true, get: (one) => one.gain },
          {
            key: 'term',
            title: 'Term',
            phone: true,
            get: ({ term }) => ({ short: 'Short', long: 'Long', unknown: 'Counted as short' })[term],
          },
        ]}
      />
    </>
  );
}

/** Nothing that is typed here is sent or kept. */
export function IfSold({ positions, day }: { positions: readonly [Position, ...Position[]]; day: string }) {
  const [chosen, choose] = useState(0);
  const position = positions[chosen] ?? positions[0];
  const [typed, type] = useState<Typed>({ ...atFirst(position), short: '', long: '', state: '' });
  return (
    <>
      <p>
        <label>
          Sell{' '}
          <select
            value={chosen}
            onChange={({ target }) => {
              const next = Number(target.value);
              choose(next);
              type({ ...typed, ...atFirst(positions[next] ?? position) });
            }}
          >
            {positions.map(({ account, symbol }, i) => (
              <option key={`${account} ${symbol}`} value={i}>
                {symbol} in {account}
              </option>
            ))}
          </select>
        </label>
      </p>
      {Object.entries(fields).map(([name, title]) => (
        <p key={name}>
          <label>
            {title}{' '}
            <input
              type="number"
              min="0"
              step="any"
              value={typed[name as keyof Typed]}
              onChange={({ target }) => type({ ...typed, [name]: target.value })}
            />
          </label>
        </p>
      ))}
      <div aria-live="polite">
        <Answer position={position} day={day} typed={typed} />
      </div>
      <p>The oldest lots go first. Other income, other sales and wash sales are not counted.</p>
    </>
  );
}
