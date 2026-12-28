import type { Props } from '../types.ts';

export default function About({ holdings }: Props<'holdings'>) {
  const accounts = new Set(holdings.map((one) => one.account));
  return (
    <>
      <h1>About Metron</h1>
      <p>
        Metron shows what you own and how your portfolio changes over time. It reads your accounts without placing
        trades or giving advice.
      </p>
      <p>
        {accounts.size} accounts and {holdings.length} holdings
      </p>
    </>
  );
}
