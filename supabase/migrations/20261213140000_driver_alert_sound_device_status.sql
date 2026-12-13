-- Driver device alert-sound application status (Admin visibility).
-- Distinguishes saved Admin assignment from what each device actually installed.
-- Never treat "Saved" mapping alone as proof the device plays that WAV.

create table if not exists public.driver_alert_sound_device_status (
  installation_id text not null,
  event_key text not null,
  driver_id uuid null references auth.users (id) on delete set null,
  platform text not null,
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
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (installation_id, event_key)
);

create index if not exists driver_alert_sound_device_status_event_idx
  on public.driver_alert_sound_device_status (event_key, last_synced_at desc);

create index if not exists driver_alert_sound_device_status_driver_idx
  on public.driver_alert_sound_device_status (driver_id, last_synced_at desc);

alter table public.driver_alert_sound_device_status enable row level security;

-- Authenticated Driver app may upsert its own installation rows (opaque install id).
drop policy if exists driver_alert_sound_device_status_insert
  on public.driver_alert_sound_device_status;
create policy driver_alert_sound_device_status_insert
  on public.driver_alert_sound_device_status
  for insert
  to authenticated
  with check (
    driver_id is null
    or driver_id = auth.uid()
  );

drop policy if exists driver_alert_sound_device_status_update
  on public.driver_alert_sound_device_status;
create policy driver_alert_sound_device_status_update
  on public.driver_alert_sound_device_status
  for update
  to authenticated
  using (
    driver_id is null
    or driver_id = auth.uid()
  )
  with check (
    driver_id is null
    or driver_id = auth.uid()
  );

-- Admins + owning driver may read status (never claim Saved mapping = applied).
drop policy if exists driver_alert_sound_device_status_select
  on public.driver_alert_sound_device_status;
create policy driver_alert_sound_device_status_select
  on public.driver_alert_sound_device_status
  for select
  to authenticated
  using (
    public.has_role(auth.uid(), 'admin'::public.app_role)
    or driver_id = auth.uid()
  );

comment on table public.driver_alert_sound_device_status is
  'Per-device Driver alert-sound sync outcomes. effective_source=admin means applied; never equate mapping Saved with device applied.';
