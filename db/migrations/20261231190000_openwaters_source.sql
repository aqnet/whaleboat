-- AISStream shut down on 2026-12-31 and Open Waters AIS replaces it. Label new
-- positions with where they really come from; existing rows keep 'aisstream'.
alter table public.positions alter column source set default 'openwaters';
