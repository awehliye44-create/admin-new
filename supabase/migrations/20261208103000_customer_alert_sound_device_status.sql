-- Customer device alert-sound application status (Admin visibility).
-- Distinguishes saved Admin assignment from what each device actually installed.
-- Never treat "Active" mapping alone as proof the device plays that WAV.

create table if not exists public.customer_alert_sound_device_status (
  installation_id text not null,
  event_key text not null,
  passenger_id uuid null references auth.users (id) on delete set null,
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

create index if not exists customer_alert_sound_device_status_event_idx
  on public.customer_alert_sound_device_status (event_key, last_synced_at desc);

create index if not exists customer_alert_sound_device_status_passenger_idx
  on public.customer_alert_sound_device_status (passenger_id, last_synced_at desc);

alter table public.customer_alert_sound_device_status enable row level security;

-- Devices may insert/update rows (installation ids are opaque device secrets).
drop policy if exists customer_alert_sound_device_status_insert
  on public.customer_alert_sound_device_status;
create policy customer_alert_sound_device_status_insert
  on public.customer_alert_sound_device_status
  for insert
  to authenticated
  with check (true);

drop policy if exists customer_alert_sound_device_status_update
  on public.customer_alert_sound_device_status;
create policy customer_alert_sound_device_status_update
  on public.customer_alert_sound_device_status
  for update
  to authenticated
  using (true)
  with check (true);

-- Admins + owning passenger may read status (never claim Active mapping = applied).
drop policy if exists customer_alert_sound_device_status_select
  on public.customer_alert_sound_device_status;
create policy customer_alert_sound_device_status_select
  on public.customer_alert_sound_device_status
  for select
  to authenticated
  using (
    public.has_role(auth.uid(), 'admin'::public.app_role)
    or passenger_id = auth.uid()
  );

comment on table public.customer_alert_sound_device_status is
  'Per-device Customer alert-sound sync outcomes. effective_source=admin means applied; never equate mapping Active with device applied.';
