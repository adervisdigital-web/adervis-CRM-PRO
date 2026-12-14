-- ═══════════════════════════════════════════════════════════════════════
-- Ежедневные копии состояния аккаунта (14.12.2026).
--
-- Повод: владелец случайно удалил поступление на телефоне, «Отменить» в тосте
-- живёт 5 секунд, а agency_state — одна строка, которую каждое сохранение
-- перезаписывает целиком. Истории не было никакой: вернуть «как было утром»
-- было неоткуда. Просьба владельца: «держать память под контролем и
-- фиксировать в какой-то период времени всё».
--
-- Как устроено:
--  • перед ПЕРВЫМ изменением строки agency_state за день (по Перми, UTC+5)
--    триггер кладёт её прежнее содержимое в agency_state_snapshots —
--    это состояние «на начало дня»; дальнейшие сохранения дня копию не трогают;
--  • копии старше 30 дней удаляются тем же триггером;
--  • ошибка копии НИКОГДА не мешает сохранению (exception → пропуск);
--  • читать копии может только свой аккаунт (та же проверка, что у
--    agency_state); писать — только триггер (security definer), политик на
--    insert/update/delete нет.
-- ═══════════════════════════════════════════════════════════════════════

create table if not exists public.agency_state_snapshots (
  agency_id  text        not null,
  day        date        not null,
  state_json jsonb       not null,
  taken_at   timestamptz not null default now(),
  primary key (agency_id, day)
);

alter table public.agency_state_snapshots enable row level security;

drop policy if exists "snapshots: read agency" on public.agency_state_snapshots;
create policy "snapshots: read agency" on public.agency_state_snapshots
  for select
  using (agency_id = (select profiles.agency_id from profiles where profiles.id = (select auth.uid())));

revoke all on public.agency_state_snapshots from public;
revoke all on public.agency_state_snapshots from anon;
grant select on public.agency_state_snapshots to authenticated;

create or replace function public.agency_state_daily_snapshot()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  d date := (now() at time zone 'Asia/Yekaterinburg')::date;
begin
  begin
    if old.state_json is not null then
      insert into public.agency_state_snapshots (agency_id, day, state_json)
      values (old.id, d, old.state_json)
      on conflict (agency_id, day) do nothing;
      delete from public.agency_state_snapshots
       where agency_id = old.id and day < d - 30;
    end if;
  exception when others then
    -- копия — страховка; сохранение данных важнее
    null;
  end;
  return new;
end;
$$;

revoke all on function public.agency_state_daily_snapshot() from public;
revoke all on function public.agency_state_daily_snapshot() from anon;
revoke all on function public.agency_state_daily_snapshot() from authenticated;

drop trigger if exists agency_state_daily_snapshot on public.agency_state;
create trigger agency_state_daily_snapshot
  before update on public.agency_state
  for each row execute function public.agency_state_daily_snapshot();

-- Первая копия сразу: состояние всех аккаунтов на момент выкладки.
insert into public.agency_state_snapshots (agency_id, day, state_json)
select id, (now() at time zone 'Asia/Yekaterinburg')::date, state_json
  from public.agency_state
 where state_json is not null
on conflict (agency_id, day) do nothing;
