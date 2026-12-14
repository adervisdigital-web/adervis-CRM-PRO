-- 14.12.2026: права по умолчанию дали authenticated не только SELECT, но и
-- INSERT/UPDATE/DELETE/TRUNCATE на agency_state_snapshots. Запись закрыта RLS
-- (политика только на select), но TRUNCATE RLS обходит — любой вошедший мог бы
-- стереть копии всех аккаунтов. Оставляем только чтение; пишет один триггер.
revoke insert, update, delete, truncate, references, trigger on public.agency_state_snapshots from authenticated;
revoke all on public.agency_state_snapshots from anon;
