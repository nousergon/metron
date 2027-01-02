-- The cash of an evening by currency, such as {"USD": 5}. Null if it is known in dollars alone, as in "cash".
alter table evening add column balances jsonb;
