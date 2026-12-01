import { useState, useEffect, useCallback } from 'react';
import { adminSidebarBadgeCountsRpc } from '@/lib/adminPageGatedData';
import { isAdminPageLiveActive } from '@/lib/adminPageVisibility';
import { fetchFleetSidebarSubmissionCounts } from '@/lib/fleetSidebarSubmissionCounts';
import { useStaffProfile } from '@/hooks/useStaffProfile';
import { toast } from 'sonner';


export interface SidebarCounts {
  activeTrips: number;
  scheduledRides: number;
  pendingFeedback: number;
  pendingDocuments: number;
  activePromoCodes: number;
  pendingAccountRequests: number;
  pendingDrivers: number;
  pendingVehicleChanges: number;
  pendingDriverDocuments: number;
  pendingVehicles: number;
}

const CACHE_KEY = 'sidebar-counts-cache';
const CACHE_TTL_MS = 60_000; // 60 seconds
const POLL_INTERVAL_MS = 90_000; // 90s while tab visible — replaces realtime broadcast


interface CachedCounts {
  data: SidebarCounts;
  timestamp: number;
}

const defaultCounts: SidebarCounts = {
  activeTrips: 0,
  scheduledRides: 0,
  pendingFeedback: 0,
  pendingDocuments: 0,
  activePromoCodes: 0,
  pendingAccountRequests: 0,
  pendingDrivers: 0,
  pendingVehicleChanges: 0,
  pendingDriverDocuments: 0,
  pendingVehicles: 0,
};

/** One in-flight fetch shared by all hook instances. Realtime removed — polling only. */
let sharedCounts: SidebarCounts = defaultCounts;
let sharedLoading = true;
let fetchInFlight: Promise<SidebarCounts> | null = null;
const countListeners = new Set<(counts: SidebarCounts) => void>();
const loadingListeners = new Set<(loading: boolean) => void>();


function notifyCounts(counts: SidebarCounts) {
  sharedCounts = counts;
  countListeners.forEach((listener) => listener(counts));
}

function notifyLoading(loading: boolean) {
  sharedLoading = loading;
  loadingListeners.forEach((listener) => listener(loading));
}

async function fetchSidebarCountsOnce(canAccessPage: (page: string) => boolean, skipCache = false): Promise<SidebarCounts> {
  if (fetchInFlight) return fetchInFlight;

  if (!skipCache) {
    try {
      const cached = localStorage.getItem(CACHE_KEY);
      if (cached) {
        const parsed: CachedCounts = JSON.parse(cached);
        if (Date.now() - parsed.timestamp < CACHE_TTL_MS) {
          const cachedCounts = { ...defaultCounts, ...parsed.data };
          notifyCounts(cachedCounts);
          notifyLoading(false);
          return cachedCounts;
        }
      }
    } catch {
      // Ignore cache errors
    }
  }

  fetchInFlight = (async () => {
    notifyLoading(true);

    try {
      // Page-gated RPC: each badge is zero unless the caller has that page grant.
      const [baseCounts, fleetCounts] = await Promise.all([
        adminSidebarBadgeCountsRpc(),
        fetchFleetSidebarSubmissionCounts(canAccessPage),
      ]);
      const newCounts: SidebarCounts = { ...baseCounts, ...fleetCounts };

      localStorage.setItem(CACHE_KEY, JSON.stringify({
        data: newCounts,
        timestamp: Date.now(),
      }));
      notifyCounts(newCounts);
      return newCounts;
    } catch (error) {
      console.error('Error fetching sidebar counts:', error);
      toast.error('Sidebar review counts could not be refreshed. Please refresh the page to retry.', { id: 'sidebar-counts-error' });
      return sharedCounts;
    } finally {
      notifyLoading(false);
      fetchInFlight = null;
    }
  })();

  return fetchInFlight;
}

// Realtime broadcast subscriptions removed — they subscribed to every trip/driver/documents
// row change globally, producing millions of realtime messages per day. Sidebar counts are
// approximate operational hints, refreshed via polling + focus/visibility events.

export function useSidebarCounts() {
  const { canAccessPage } = useStaffProfile();
  const [counts, setCounts] = useState<SidebarCounts>(sharedCounts);
  const [isLoading, setIsLoading] = useState(sharedLoading);

  useEffect(() => {
    countListeners.add(setCounts);
    loadingListeners.add(setIsLoading);
    return () => {
      countListeners.delete(setCounts);
      loadingListeners.delete(setIsLoading);
    };
  }, []);

  const refresh = useCallback(() => fetchSidebarCountsOnce(canAccessPage, true), [canAccessPage]);

  useEffect(() => {
    void fetchSidebarCountsOnce(canAccessPage);

    const refreshIfLive = () => {
      if (!isAdminPageLiveActive()) return;
      void fetchSidebarCountsOnce(canAccessPage, true);
    };

    const interval = window.setInterval(refreshIfLive, POLL_INTERVAL_MS);

    const onVisible = () => {
      if (isAdminPageLiveActive()) {
        void fetchSidebarCountsOnce(canAccessPage, true);
      }
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [canAccessPage]);

  useEffect(() => {
    const handleFocus = () => {
      if (!isAdminPageLiveActive()) return;
      void fetchSidebarCountsOnce(canAccessPage, true);
    };
    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [canAccessPage]);


  return { counts, isLoading, refresh };
}
