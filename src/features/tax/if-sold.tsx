'use client';

import { useState } from 'react';
import { Table, writeFigure } from '../../parts/table.tsx';
import { ifSold, type Sale } from '../../tax/sale.ts';
import type { Position } from './calculate.ts';

const fields = { shares: 'Shares', price: 'Price in dollars' };
export type Typed = Record<keyof typeof fields, string>;

/** An empty field is not zero. */
function number(typed: string) {
  return typed.trim() ? Number(typed) : Number.NaN;
}

const atFirst = ({ price }: Position): Typed => ({
  shares: '',
  price: price === null ? '' : String(Number(price.toPrecision(8))),
});

/** What a sale would bring, or why nobody can say. */
export function answer({ lots }: Position, day: string, typed: Typed): Sale | string {
  const quantity = number(typed.shares);
  if (Number.isNaN(quantity)) return 'Enter a number of shares.';
  const price = number(typed.price);
  if (!(price >= 0 && price < Infinity)) return 'Enter a price.';
  const sale = ifSold({ lots, quantity, price, day, rates: { short: 0, long: 0, state: 0 }, picks: null });
  return 'refused' in sale ? sale.reason : sale;
}

export function Answer({ position, day, typed }: { position: Position; day: string; typed: Typed }) {
  const sale = answer(position, day, typed);
  if (typeof sale === 'string') return <p>{sale}</p>;
  const figures = [
    ['Proceeds', writeFigure(sale.proceeds, 'dollars')],
    ['Cost', writeFigure(sale.cost, 'dollars')],
    ['Short-term gain', writeFigure(sale.shortTerm, 'signed dollars')],
    ['Long-term gain', writeFigure(sale.longTerm, 'signed dollars')],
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
  const [typed, type] = useState(atFirst(position));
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
              type(atFirst(positions[next] ?? position));
            }}
          >
            {positions.map(({ name }, i) => (
              <option key={name} value={i}>
                {name}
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
      {position.price !== null && <p>The price at first: {position.priceNote}.</p>}
      <div aria-live="polite">
        <Answer position={position} day={day} typed={typed} />
      </div>
      <p>The oldest lots go first. Taxes, fees and wash sales are not counted.</p>
    </>
  );
}
