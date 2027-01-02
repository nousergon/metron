import Link from 'next/link';
import { type PricesNowResult, pricesNow } from '../../core/prices-now.ts';
import { column, figure, ratio } from '../../parts/figures.ts';
import { gains, price } from '../../parts/position.ts';
import { Refresh } from '../../parts/refresh.tsx';
import { Table, writeFigure } from '../../parts/table.tsx';
import { keepName, queryParams, selection } from '../../parts/table-address.ts';
import { day, dayPercent } from '../../parts/today.ts';
import { atClose } from '../../parts/trading.ts';
import { calculate, modes, type Row, rivals } from './calculate.ts';
import type { HoldingsProps } from './feature.ts';
import { groups } from './groups/list.ts';
import { Worked } from './worked.tsx';

export function refreshPauseMs(state: PricesNowResult['state']) {
  return (state === 'open' || state === 'late' ? 1 : 15) * 60_000;
}

function priceLine({ state, day, at }: Omit<PricesNowResult, 'prices'>) {
  if (at) {
    const time = new Date(at).toLocaleTimeString('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    return state === 'open' ? `Live prices, ${time} in New York` : `Prices of ${time}, the newest we have`;
  }
  if (!day) return 'Price date unavailable.';
  const date = new Date(day).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
  return `Closing prices of ${date}`;
}

function Live({ share, others }: NonNullable<ReturnType<typeof calculate>['live']>) {
  const line =
    share === null ? (
      'No holding has a value.'
    ) : (
      <>Quotes of today for {writeFigure(share, 'share')} of the value of the holdings.</>
    );
  if (!others.length) return <p>{line}</p>;
  return (
    <details className="metron-table">
      <summary>{line}</summary>
      <p>Not for these. One without a value in dollars is not in the percentage.</p>
      <ul>
        {others.map(({ name, reason }) => (
          <li key={name}>
            {name}: {reason}
          </li>
        ))}
      </ul>
    </details>
  );
}

type MovedProps = NonNullable<ReturnType<typeof calculate>['moved']> & { total: Row['value'] };

function Moved({ minutes, dollars, withoutTime, withoutPrices, total }: MovedProps) {
  const ofTotal = ratio(dollars, total);
  return (
    <p>
      {minutes !== null && `The quotes are up to ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} old. `}
      {dollars === null ? (
        'How far the change of the day can have moved since the quotes is not known.'
      ) : (
        <>
          Since then the change of the day, and the one since the open, can have moved by ±
          {writeFigure(dollars, 'dollars')}
          {ofTotal !== null && ofTotal >= 0.0005 && <>, or ±{writeFigure(ofTotal, 'share')} of holdings and cash</>}, 19
          times in 20.
        </>
      )}
      {withoutTime.length > 0 && ` Not counted, because their quotes have no time: ${withoutTime.join(', ')}.`}
      {withoutPrices.length > 0 && ` Not counted, for lack of 60 days of prices: ${withoutPrices.join(', ')}.`}
    </p>
  );
}

const value = column('value', 'Value', 'dollars', (row) => row.value);

export default function Holdings({ query, ...data }: HoldingsProps) {
  const groupKey = ({ name }: (typeof groups)[number]) => name.toLowerCase();
  const wanted = [query.group ?? []].flat();
  const all = wanted.includes('all');
  const known = groups.filter((one) => all || wanted.includes(groupKey(one)));
  const shown = known.length ? known : [groups[0]];
  const mode = (Object.keys(modes) as (keyof typeof modes)[]).find((key) => key === query.rows) ?? 'account';
  // Outside the trading hours the newest prices are closing prices, so there is nothing to choose.
  const trading = pricesNow({ now: data.market.now, indexQuote: data.market.indexQuote ?? null }).state !== 'closed';
  const lastClose = trading && query.prices === 'close';
  const market = lastClose ? { ...data.market, quotes: null, indexQuote: null } : data.market;
  const {
    kinds,
    hidden,
    status,
    live,
    moved,
    unknown,
    day: today,
    returns,
    movers,
    funds,
    sections,
    total,
  } = calculate({ ...data, market }, mode, [query.hide ?? []].flat());
  const without = [query.without ?? []].flat();
  const compared = rivals.filter(({ symbol }) => !without.includes(symbol));
  const held = data.holdings.length > 0;

  function anchor(params: URLSearchParams, name: string, active: boolean) {
    return (
      <a key={name} href={`?${params}`} aria-current={active ? 'true' : undefined}>
        {active ? <strong>{name}</strong> : name}
      </a>
    );
  }
  /** A link that leaves these groups of columns. */
  function toGroups(keys: readonly string[], name: string, active: boolean) {
    return anchor(queryParams({ ...query, group: keys }), name, active);
  }
  /** The groups after a click on one where there is room for several. The last one stays. */
  function afterClick(one: (typeof groups)[number]) {
    if (all) return [groupKey(one)];
    const next = groups.filter((other) => shown.includes(other) !== (other === one));
    return (next.length ? next : shown).map(groupKey);
  }
  /** A choice that the next visit begins with. */
  function lasting(field: string, key: string, name: string, active: boolean) {
    return anchor(queryParams({ ...query, [field]: key, [keepName]: field }), name, active);
  }
  /** Adds the key to those of its field, or takes it out again. */
  function toggle(field: string, key: string, name: string, active: boolean) {
    const params = queryParams(query);
    if (params.has(field, key)) params.delete(field, key);
    else params.append(field, key);
    return anchor(params, name, active);
  }
  return (
    <>
      <Refresh pauseMs={refreshPauseMs(status.state)} />
      <h1>Holdings</h1>
      <p>{priceLine(status)}</p>
      {trading && (
        <p className="choices">
          Prices
          {lasting('prices', 'live', 'Live', !lastClose)}
          {lasting('prices', 'close', 'Last close', lastClose)}
        </p>
      )}
      {live && <Live {...live} />}
      {moved && <Moved {...moved} total={total.value} />}
      {unknown.length > 0 && (
        <p>
          Nobody knows yet what {unknown.join(', ')} {unknown.length > 1 ? 'hold' : 'holds'}, so the figures of today
          leave {unknown.length > 1 ? 'them' : 'it'} out.
        </p>
      )}
      {held && (
        <dl aria-label="Account summary" className="metron-table">
          {(
            [
              ['Holdings', writeFigure(total.holdings, 'dollars')],
              ['Cash', writeFigure(total.cash, 'dollars')],
              ['Total', writeFigure(value.get(total), value.format)],
              ...gains.map((column) => [column.title, writeFigure(column.get(total), column.format)] as const),
            ] as const
          ).map(([label, written]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{written}</dd>
            </div>
          ))}
        </dl>
      )}
      {held && !hidden.length && (
        <section aria-label="Returns">
          <h2>Returns</h2>
          <p className="choices">
            Compared with
            {rivals.map((one) => toggle('without', one.symbol, one.name, compared.includes(one)))}
          </p>
          <Table<typeof today | (typeof returns)[number]>
            fixed
            query={query}
            sections={[{ rows: [today, ...returns] }]}
            total={null}
            empty=""
            columns={[
              { key: 'span', title: 'Span', get: ({ label }) => label },
              { key: 'return', title: 'Return', format: 'percent', get: ({ value }) => value, phone: true },
              { key: 'gain', title: 'Gain ($)', format: 'signed dollars', get: ({ gain }) => gain, phone: true },
              ...compared.map(({ symbol, name }) => ({
                key: symbol,
                title: `Lead over ${name}`,
                format: 'percent' as const,
                get: (row: typeof today) => row.leads[symbol],
              })),
            ]}
          />
          {returns.map((one) => (
            <Worked key={one.span} span={one} compared={compared} />
          ))}
        </section>
      )}
      <nav aria-label="Columns" className="choices phone-only">
        {groups.map((one) => toGroups([groupKey(one)], one.name, !all && shown.includes(one)))}
      </nav>
      {/* No menu, because the check of the phone follows each link of one, and there are too many mixes of groups. */}
      <p className="choices wide-only">
        Columns
        {groups.map((one) => toGroups(afterClick(one), one.name, !all && shown.includes(one)))}
        {toGroups(['all'], 'All', all)}
      </p>
      <nav aria-label="Rows" className="choices">
        {Object.entries(modes).map(([key, name]) => lasting('rows', key, name, key === mode))}
      </nav>
      {kinds.length > 0 && (
        <p className="choices">
          Hide
          {kinds.map((kind) => toggle('hide', kind, kind, hidden.includes(kind)))}
        </p>
      )}
      {hidden.length > 0 && (
        <p>
          Hidden: {hidden.join(', ')}. The figures leave {hidden.length > 1 ? 'these kinds' : 'this kind'} out
          {hidden.length === kinds.length ? ', so only the cash is left' : ''}. The returns can’t, so they aren’t shown.
        </p>
      )}
      <Table<Row>
        sections={held ? sections : []}
        total={held ? total : null}
        query={query}
        pinLast={mode === 'account' || mode === 'symbol'}
        columns={[
          {
            key: 'symbol',
            title: 'Symbol',
            get: ({ name, description, note, closeDay }) =>
              name +
              (description ? ` ${description}` : '') +
              (note ? ` * (${note})` : '') +
              (shown.some(({ atClose }) => atClose) && closeDay ? ` at the close of ${closeDay}` : ''),
            detail: (row) =>
              row.price !== undefined && (
                <Link
                  href={`/holding?${queryParams({ symbol: row.name, ...selection(query) })}`}
                  aria-label={`View ${row.name}`}
                >
                  View{' '}
                </Link>
              ),
            sectionKey: (row) => row.name,
          },
          value,
          ...(shown.length > 1 ? [] : shown.flatMap(({ columns }) => columns)),
        ]}
        groups={shown.length > 1 ? shown : undefined}
        empty={unknown.length ? 'No known holdings.' : 'No holdings.'}
      />
      {held && shown.includes(groups[0]) && (
        <p>
          In a sum, the day{' '}
          {hidden.length ? 'has no percent while a kind is hidden' : 'is a percent of holdings and cash'}, and the parts
          before and since the open are a percent of the holdings that have them.
        </p>
      )}
      {held && (
        <section>
          <h2>What moved today?</h2>
          {movers.rows.length ? (
            <dl className="metron-table">
              {movers.rows.map((row) => (
                <div key={row.name}>
                  <dt>{row.name}</dt>
                  <dd>
                    {writeFigure(day.get(row), day.format)} {writeFigure(dayPercent.get(row), dayPercent.format)}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p>No known moves today.</p>
          )}
          <p>Securities with no known change today: {movers.unknown}</p>
        </section>
      )}
      <section>
        <h2>The market today</h2>
        <Table<Row>
          query={query}
          sections={[{ heading: { name: 'Index funds', value: figure(null, 'No total.') }, rows: funds }]}
          total={null}
          empty="No funds."
          columns={[
            {
              key: 'fund',
              title: 'Fund (index tracked)',
              get: ({ name, description, note }) =>
                name + (description ? ` (${description})` : '') + (note ? ` * (${note})` : ''),
            },
            price,
            { ...dayPercent, title: 'Today' },
            atClose('returnMonth', 'This month at last close'),
            atClose('returnYear', 'This year at last close', 'percent', true),
            atClose('returnTwelveMonths', 'Twelve months at last close'),
          ]}
        />
      </section>
    </>
  );
}
