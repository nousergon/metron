/** Gain or loss of each open lot at a price, and the tax if some shares were sold. It suggests nothing. */
import { type Term, term } from '../core/lots.ts';

export type Lot = { acquired: string | null; quantity: number; costPerShare: number | null };

/** `lot` is the place in the list of lots. */
export type Pick = { lot: number; quantity: number };

export type OpenInput = { lots: readonly Lot[]; price: number; day: string };

/** A total is `null` if the cost of one of its lots is unknown. */
export type OpenResult = {
  lots: {
    acquired: string | null;
    cost: number | null;
    value: number;
    gain: number | null;
    term: Term;
    loss: number | null;
  }[];
  shortTerm: number | null;
  longTerm: number | null;
  losses: number | null;
};

export type SaleInput = OpenInput & {
  quantity: number;
  rates: { short: number; long: number; state: number };
  /** `null` is oldest first. */
  picks: readonly Pick[] | null;
};

export type Refused = { refused: true; reason: string };

export type Sale = {
  proceeds: number;
  cost: number;
  shortTerm: number;
  longTerm: number;
  taxableShort: number;
  taxableLong: number;
  taxShort: number;
  taxLong: number;
  taxState: number;
  tax: number;
  lots: { lot: number; quantity: number; gain: number; days: number | null; term: Term }[];
};

/** Less than this much of a share is nothing. */
const NOTHING = 1e-9;
const DAY = 86_400_000;

function sum(values: readonly (number | null)[]): number | null {
  return values.reduce<number | null>((total, one) => (total === null || one === null ? null : total + one), 0);
}

export function openLots({ lots, price, day }: OpenInput): OpenResult {
  const rows = lots.map(({ acquired, quantity, costPerShare }) => {
    const cost = costPerShare === null ? null : quantity * costPerShare;
    const value = quantity * price;
    const gain = cost === null ? null : value - cost;
    const loss = gain === null ? null : Math.max(0, -gain);
    return { acquired, cost, value, gain, term: term(acquired, day), loss };
  });
  return {
    lots: rows,
    // A lot without a day counts as short-term.
    shortTerm: sum(rows.filter((one) => one.term !== 'long').map((one) => one.gain)),
    longTerm: sum(rows.filter((one) => one.term === 'long').map((one) => one.gain)),
    losses: sum(rows.map((one) => one.loss)),
  };
}

function refuse(reason: string): Refused {
  return { refused: true, reason };
}

/** All shares of the lots, oldest first and lots without a day last, until there are enough. */
function oldestFirst(lots: readonly Lot[], quantity: number): Pick[] {
  // No day is written with a tilde, so it sorts after every day.
  const order = lots
    .map((one, lot) => ({ lot, held: one.quantity, day: one.acquired ?? '~' }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const picks: Pick[] = [];
  let rest = quantity;
  for (const { lot, held } of order) {
    if (rest < NOTHING) break;
    const taken = Math.min(held, rest);
    if (taken >= NOTHING) picks.push({ lot, quantity: taken });
    rest -= taken;
  }
  return picks;
}

export function ifSold({ lots, quantity, price, day, rates, picks }: SaleInput): Sale | Refused {
  // Written so that what is not a number is refused too.
  if (!(quantity >= NOTHING)) return refuse('The number of shares must be more than zero.');
  if (![rates.short, rates.long, rates.state].every((rate) => rate >= 0 && rate <= 1)) {
    return refuse('Every tax rate must be between 0 and 1.');
  }
  const held = lots.reduce((total, one) => total + one.quantity, 0);
  if (quantity - held >= NOTHING) return refuse('That is more shares than are held.');

  if (picks !== null) {
    const named = new Set<number>();
    let picked = 0;
    for (const pick of picks) {
      const lot = lots[pick.lot];
      if (lot === undefined) return refuse('A picked lot is not in the list.');
      if (named.has(pick.lot)) return refuse('A lot is picked twice.');
      if (!(pick.quantity >= NOTHING)) return refuse('Every pick must have more than zero shares.');
      if (pick.quantity - lot.quantity >= NOTHING) return refuse('A pick has more shares than its lot.');
      named.add(pick.lot);
      picked += pick.quantity;
    }
    if (!(Math.abs(picked - quantity) < NOTHING)) return refuse('The picks do not add up to the number of shares.');
  }

  const sold: Sale['lots'] = [];
  let cost = 0;
  let shortTerm = 0;
  let longTerm = 0;
  for (const pick of picks ?? oldestFirst(lots, quantity)) {
    const { acquired, costPerShare } = lots[pick.lot] as Lot;
    if (costPerShare === null) return refuse('The cost of a lot to be sold is missing.');
    const gain = pick.quantity * (price - costPerShare);
    const held = term(acquired, day);
    cost += pick.quantity * costPerShare;
    // A lot without a day counts as short-term.
    if (held === 'long') longTerm += gain;
    else shortTerm += gain;
    const days = acquired === null ? null : (Date.parse(day) - Date.parse(acquired)) / DAY;
    sold.push({ lot: pick.lot, quantity: pick.quantity, gain, days, term: held });
  }

  // A loss in one term lowers the gain in the other.
  const taxableShort = Math.max(0, shortTerm + Math.min(0, longTerm));
  const taxableLong = Math.max(0, longTerm + Math.min(0, shortTerm));
  const taxShort = taxableShort * rates.short;
  const taxLong = taxableLong * rates.long;
  const taxState = (taxableShort + taxableLong) * rates.state;
  return {
    proceeds: quantity * price,
    cost,
    shortTerm,
    longTerm,
    taxableShort,
    taxableLong,
    taxShort,
    taxLong,
    taxState,
    tax: taxShort + taxLong + taxState,
    lots: sold,
  };
}
