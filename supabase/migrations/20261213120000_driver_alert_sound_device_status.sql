-- Driver alert-sound device application telemetry (parity with Customer).
-- Prepared for coordinated release — do not apply until separately approved.
-- Admin Device application for Driver events must never claim "applied" without rows here.

create table if not exists public.driver_alert_sound_device_status (
  installation_id text not null,
  driver_id uuid null,
  platform text not null,
  event_key text not null,
  configured_version text null,
  installed_version text null,
  effective_source text not null,
  outcome text not null,
  failure_reason text null,
  sound_uri_class text null,
  locked_sound boolean not null default false,
  last_synced_at timestamptz not null default now(),
  app_version text null,
  runtime_version text null,
  loaded_update_id text null,
  primary key (installation_id, event_key)
);

create index if not exists driver_alert_sound_device_status_event_idx
  on public.driver_alert_sound_device_status (event_key, last_synced_at desc);

create index if not exists driver_alert_sound_device_status_driver_idx
  on public.driver_alert_sound_device_status (driver_id, last_synced_at desc);

alter table public.driver_alert_sound_device_status enable row level security;

drop policy if exists driver_alert_sound_device_status_insert
  on public.driver_alert_sound_device_status;
create policy driver_alert_sound_device_status_insert
  on public.driver_alert_sound_device_status
  for insert
  to authenticated
  with check (true);

drop policy if exists driver_alert_sound_device_status_update
  on public.driver_alert_sound_device_status;
create policy driver_alert_sound_device_status_update
  on public.driver_alert_sound_device_status
  for update
  to authenticated
  using (true)
  with check (true);

drop policy if exists driver_alert_sound_device_status_select
  on public.driver_alert_sound_device_status;
create policy driver_alert_sound_device_status_select
  on public.driver_alert_sound_device_status
  for select
  to authenticated
  using (true);

comment on table public.driver_alert_sound_device_status is
  'Per-install Driver alert-sound OS sync outcomes. Saved Admin mapping ≠ device application.';
