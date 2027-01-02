import { type Query, queryParams } from './table-address.ts';

type Names = { portfolios: readonly string[]; portfolio: string | undefined };

/** The first portfolio is the one without a name in the address. */
export function portfolioQuery({ portfolios, portfolio }: Names): Query {
  return portfolio === portfolios[0] ? {} : { portfolio };
}

/** `query` is the address without the accounts and the symbol, which belong to one portfolio. */
export function Portfolios({ portfolios, portfolio, query }: Names & { query: Query }) {
  return (
    portfolios.length > 1 && (
      <nav aria-label="Portfolios" className="choices accounts">
        {portfolios.map((name) => (
          <a
            key={name}
            href={`?${queryParams({ ...query, ...portfolioQuery({ portfolios, portfolio: name }) })}`}
            aria-current={name === portfolio ? 'true' : undefined}
          >
            {name}
          </a>
        ))}
      </nav>
    )
  );
}
