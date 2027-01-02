-- A figure of unknown value is null on the side that has it, like one that the side doesn't have. Nothing wrote here before.
alter table figure add column side text not null check (side in ('both', 'ours', 'other'));
