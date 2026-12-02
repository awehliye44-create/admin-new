/**
 * Lock: Mapbox cost alerts must never silently disable booking / dispatch / navigation.
 *
 * Run: deno test --allow-read supabase/tests/_shared/mapboxCostAlertLock.test.ts
 */
import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  MAPBOX_COST_ALERT_POLICY,
  evaluateMapboxMatchingCostAlert,
} from "../../functions/_shared/mapboxUsageAttribution.ts";

const getMapboxTokenPath = new URL(
  "../../functions/get-mapbox-token/index.ts",
  import.meta.url,
);
const attributionPath = new URL(
  "../../functions/_shared/mapboxUsageAttribution.ts",
  import.meta.url,
);

Deno.test("cost alert policy forbids silent service disable", () => {
  assertEquals(MAPBOX_COST_ALERT_POLICY.allowSilentServiceDisable, false);
});

Deno.test("warn / critical alerts never set disableServices", () => {
  const warn = evaluateMapboxMatchingCostAlert(75);
  assertEquals(warn.alert, true);
  if (warn.alert) {
    assertEquals(warn.severity, "warn");
    assertEquals(warn.disableServices, false);
  }

  const critical = evaluateMapboxMatchingCostAlert(200);
  assertEquals(critical.alert, true);
  if (critical.alert) {
    assertEquals(critical.severity, "critical");
    assertEquals(critical.disableServices, false);
    assertStringIncludes(critical.message, "do not disable");
  }

  assertEquals(evaluateMapboxMatchingCostAlert(10).alert, false);
});

Deno.test("get-mapbox-token never falls web back to native token", async () => {
  const src = await Deno.readTextFile(getMapboxTokenPath);
  assertStringIncludes(src, "MAPBOX_WEB_TOKEN");
  assertStringIncludes(src, "never fall back to MAPBOX_PUBLIC_TOKEN for web");
  assertStringIncludes(src, "native_user_required");
  assertStringIncludes(src, "isAllowedWebOrigin");
});

Deno.test("attribution module records token_issue + cost_alert types", async () => {
  const src = await Deno.readTextFile(attributionPath);
  assertStringIncludes(src, 'type: "mapbox.usage"');
  assertStringIncludes(src, 'type: "mapbox.cost_alert"');
  assertStringIncludes(src, "allowSilentServiceDisable: false");
});
