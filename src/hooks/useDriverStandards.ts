import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { parseDriverStandards, type DriverStandardsData } from "@/lib/driverStandardsTypes";

function isRpcUnavailableError(error: { code?: string | null; message?: string | null } | null): boolean {
  if (!error) return false;
  const code = String(error.code ?? "").toUpperCase();
  if (code === "PGRST202" || code === "42883") return true;
  const msg = String(error.message ?? "");
  return /could not find the function|function .* does not exist/i.test(msg);
}

export function useDriverStandards(
  driverId: string | undefined,
  periodDays = 30,
) {
  return useQuery({
    queryKey: ["driver-standards", driverId, periodDays],
    enabled: Boolean(driverId),
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<DriverStandardsData | null> => {
      if (!driverId) return null;

      const v2 = await (supabase.rpc as unknown as (
        fn: string,
        args: Record<string, unknown>,
      ) => Promise<{ data: unknown; error: { code?: string; message: string } | null }>)(
        "get_driver_standards_v2",
        {
          p_driver_id: driverId,
          p_period_days: periodDays,
        },
      );

      if (!v2.error) {
        return parseDriverStandards(v2.data);
      }

      if (!isRpcUnavailableError(v2.error)) {
        console.error("[useDriverStandards] v2 failed", v2.error.message);
        throw v2.error;
      }

      const v1 = await supabase.rpc("get_driver_standards", {
        p_driver_id: driverId,
        p_period_days: periodDays,
      });

      if (v1.error) {
        console.error("[useDriverStandards] v1 fallback failed", v1.error.message);
        throw v1.error;
      }

      return parseDriverStandards(v1.data);
    },
  });
}
