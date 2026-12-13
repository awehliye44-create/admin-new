import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { toast } from '@/hooks/use-toast';

export interface AlertSound {
  id: string;
  name: string;
  storage_path: string;
  mime_type: string;
  file_size: number | null;
  duration: number | null;
  target_app: 'driver' | 'customer' | 'global';
  is_active: boolean;
  created_at: string;
  updated_at: string;
  assignment_count?: number;
}

export interface AlertSoundMapping {
  id: string;
  target_app: 'driver' | 'customer';
  event_type: string;
  alert_sound_id: string;
  is_default: boolean;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  alert_sounds?: AlertSound;
}

/**
 * Driver Admin-configurable sound rows (exactly two).
 * - `new_ride_offer` — dedicated NRO / stacked / scheduled activation
 * - `message_received` — Universal Notification (all other Driver heads-up)
 *
 * Legacy DB key `trip_cancelled` is NOT shown here. Upsert of Universal
 * Notification mirrors the same sound_id onto `trip_cancelled` so older
 * Driver binaries keep working without a re-upload.
 */
export const DRIVER_EVENT_TYPES = [
  { value: 'new_ride_offer', label: 'New Ride Offer' },
  { value: 'message_received', label: 'Universal Notification' },
] as const;

/** Hidden compat aliases kept in DB for older Driver installs. */
export const DRIVER_UNIVERSAL_NOTIFICATION_COMPAT_ALIASES = [
  'trip_cancelled',
] as const;

export const CUSTOMER_EVENT_TYPES = [
  { value: 'driver_assigned', label: 'Driver Assigned' },
  { value: 'driver_arrived', label: 'Driver Arrived' },
  { value: 'trip_started', label: 'Trip Started' },
  { value: 'trip_completed', label: 'Trip Completed' },
  { value: 'trip_cancelled', label: 'Trip Cancelled' },
  { value: 'message_received', label: 'Message Received' },
  // Independent keys (Customer alert-sound contract, 2026-12-06). Each has its
  // own Android channel / iOS filename on the device so Admin can assign a
  // distinct WAV. Backend SSOT: supabase/functions/_shared/customerAlertSoundContract.ts
  { value: 'payment_status', label: 'Payment Status' },
  { value: 'general_notification', label: 'General Notification' },
  { value: 'campaign_heads_up', label: 'Campaign / Celebration Heads-Up' },
] as const;

export function useAlertSounds() {
  const queryClient = useQueryClient();

  const soundsQuery = useQuery({
    queryKey: ['alert-sounds'],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('alert_sounds')
        .select('id, name, storage_path, mime_type, file_size, duration, target_app, is_active, created_at, updated_at')
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data as AlertSound[];
    },
  });

  const mappingsQuery = useQuery({
    queryKey: ['alert-sound-mappings'],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('alert_sound_mappings')
        .select('id, target_app, event_type, alert_sound_id, is_default, is_active, created_at, updated_at, alert_sounds(id, name, storage_path, mime_type, file_size, duration, target_app, is_active, created_at, updated_at)')
        .order('target_app')
        .order('event_type');
      if (error) throw error;
      return data as AlertSoundMapping[];
    },
  });

  type DeviceStatusRow = {
    event_key: string;
    effective_source: string;
    outcome: string;
    locked_sound: boolean;
    last_synced_at: string;
    configured_version: string | null;
    installed_version: string | null;
    failure_reason: string | null;
  };

  /** Fleet device sync — never equate Saved mapping with applied-on-device. */
  const deviceStatusQuery = useQuery({
    queryKey: ['alert-sound-device-status'],
    queryFn: async () => {
      const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const selectCols =
        'event_key, effective_source, outcome, locked_sound, last_synced_at, configured_version, installed_version, failure_reason';

      const [customer, driver] = await Promise.all([
        supabase
          .from('customer_alert_sound_device_status')
          .select(selectCols)
          .gte('last_synced_at', since),
        supabase
          .from('driver_alert_sound_device_status')
          .select(selectCols)
          .gte('last_synced_at', since),
      ]);

      if (customer.error) {
        console.warn('customer_alert_sound_device_status', customer.error.message);
      }
      if (driver.error) {
        // Table may not exist until migration applies — soft-fail.
        console.warn('driver_alert_sound_device_status', driver.error.message);
      }

      return {
        customer: (customer.data ?? []) as DeviceStatusRow[],
        driver: (driver.data ?? []) as DeviceStatusRow[],
      };
    },
    staleTime: 30_000,
  });

  const uploadSound = useMutation({
    mutationFn: async ({ file, name, targetApp }: { file: File; name: string; targetApp: string }) => {
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      const isWav = ext === 'wav' || file.type === 'audio/wav' || file.type === 'audio/wave' || file.type === 'audio/x-wav';
      if (!isWav) throw new Error('Only WAV files are accepted.');
      const path = `${crypto.randomUUID()}.wav`;
      const mime = 'audio/wav';

      const { error: uploadError } = await supabase.storage
        .from('alert-sounds')
        .upload(path, file, { contentType: mime });
      if (uploadError) throw uploadError;

      const { error: dbError } = await supabase
        .from('alert_sounds')
        .insert({
          name,
          storage_path: path,
          mime_type: mime,
          file_size: file.size,
          target_app: targetApp,
        });
      if (dbError) throw dbError;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['alert-sounds'] });
      toast({ title: 'Sound uploaded successfully' });
    },
    onError: (err: Error) => {
      toast({ title: 'Upload failed', description: err.message, variant: 'destructive' });
    },
  });

  const toggleSound = useMutation({
    mutationFn: async ({ id, is_active }: { id: string; is_active: boolean }) => {
      const { error } = await supabase
        .from('alert_sounds')
        .update({ is_active })
        .eq('id', id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['alert-sounds'] });
    },
  });

  const deleteSound = useMutation({
    mutationFn: async ({ id, storagePath }: { id: string; storagePath: string }) => {
      await supabase.storage.from('alert-sounds').remove([storagePath]);
      const { error } = await supabase.from('alert_sounds').delete().eq('id', id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['alert-sounds'] });
      queryClient.invalidateQueries({ queryKey: ['alert-sound-mappings'] });
      toast({ title: 'Sound deleted' });
    },
  });

  const upsertMapping = useMutation({
    mutationFn: async ({ target_app, event_type, alert_sound_id }: {
      target_app: string; event_type: string; alert_sound_id: string;
    }) => {
      // Use upsert with the unique constraint on (target_app, event_type)
      const rows: Array<{
        target_app: string;
        event_type: string;
        alert_sound_id: string;
        is_active: boolean;
      }> = [{ target_app, event_type, alert_sound_id, is_active: true }];

      // Driver Universal Notification → keep legacy trip_cancelled mapping in
      // lockstep so older binaries that still read that Admin key stay correct.
      if (target_app === 'driver' && event_type === 'message_received') {
        for (const alias of DRIVER_UNIVERSAL_NOTIFICATION_COMPAT_ALIASES) {
          rows.push({
            target_app: 'driver',
            event_type: alias,
            alert_sound_id,
            is_active: true,
          });
        }
      }

      const { error } = await supabase
        .from('alert_sound_mappings')
        .upsert(rows, { onConflict: 'target_app,event_type' });
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['alert-sound-mappings'] });
      toast({ title: 'Mapping updated' });
    },
    onError: (err: Error) => {
      toast({ title: 'Failed to update mapping', description: err.message, variant: 'destructive' });
    },
  });

  const removeMapping = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from('alert_sound_mappings').delete().eq('id', id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['alert-sound-mappings'] });
      toast({ title: 'Mapping removed' });
    },
  });

  const getPublicUrl = (storagePath: string) => {
    const { data } = supabase.storage.from('alert-sounds').getPublicUrl(storagePath);
    return data.publicUrl;
  };

  return {
    sounds: soundsQuery.data ?? [],
    mappings: mappingsQuery.data ?? [],
    deviceStatusRows: deviceStatusQuery.data?.customer ?? [],
    driverDeviceStatusRows: deviceStatusQuery.data?.driver ?? [],
    isLoading: soundsQuery.isLoading || mappingsQuery.isLoading,
    uploadSound,
    toggleSound,
    deleteSound,
    upsertMapping,
    removeMapping,
    getPublicUrl,
  };
}

export type CustomerDeviceSyncSummary = {
  applied: number;
  lagging: number;
  locked: number;
  unknown: number;
  lastSyncedAt: string | null;
};

/** Aggregate recent device reports for one Customer event key. */
export function summariseCustomerDeviceSync(
  rows: Array<{
    event_key: string;
    effective_source: string;
    locked_sound: boolean;
    last_synced_at: string;
  }>,
  eventKey: string,
): CustomerDeviceSyncSummary {
  const mine = rows.filter((r) => r.event_key === eventKey);
  let applied = 0;
  let lagging = 0;
  let locked = 0;
  let unknown = 0;
  let lastSyncedAt: string | null = null;
  for (const row of mine) {
    if (!lastSyncedAt || row.last_synced_at > lastSyncedAt) lastSyncedAt = row.last_synced_at;
    if (row.locked_sound || row.effective_source === 'device_override') locked += 1;
    else if (row.effective_source === 'admin') applied += 1;
    else if (
      row.effective_source === 'bundled_unassigned' ||
      row.effective_source === 'fallback_or_unknown' ||
      row.effective_source === 'admin_stale_or_unverified'
    ) {
      lagging += 1;
    } else unknown += 1;
  }
  return { applied, lagging, locked, unknown, lastSyncedAt };
}
