-- routine_runs.asset_id — the creative a routine produced.
--
-- WHY
-- ---
-- `lib/agent/routines.ts` has always written this column and the table never had it. PostgREST returned
-- an error on every successful routine, the error was not read, and the row therefore stayed at
-- `queued` — where the reconciler later marked it FAILED.
--
-- Measured 2026-11-29: 13 routine rows reported failed while 14 images were created and charged. The
-- customers got their creative, paid for it, and the ledger said the job failed. The write is now checked
-- (see the same commit), and this adds the column it was writing.
--
-- Nullable and `on delete set null`: an asset removed from the library should not delete the record that
-- the day's routine ran.

alter table public.routine_runs
  add column if not exists asset_id uuid references public.assets(id) on delete set null;

create index if not exists routine_runs_asset_id_idx on public.routine_runs (asset_id);
