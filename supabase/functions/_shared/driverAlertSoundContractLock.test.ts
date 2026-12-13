/**
 * Lock: Driver Edge sound routing — NRO + Universal only; never OS default
 * for audible alerts. If this fails, fix the contract / SDN — never soften.
 */
import { assert } from "https://deno.land/std@0.224.0/assert/assert.ts";
import { assertEquals } from "https://deno.land/std@0.224.0/assert/assert_equals.ts";
import { fromFileUrl } from "https://deno.land/std@0.224.0/path/from_file_url.ts";
import { join } from "https://deno.land/std@0.224.0/path/join.ts";

import {
  DRIVER_ADMIN_SOUND_KEYS,
  DRIVER_UNIVERSAL_NOTIFICATION_ADMIN_KEY,
  driverAlertSoundProfile,
  resolveDriverAlertSoundKind,
} from "./driverAlertSoundContract.ts";

const REPO_ROOT = fromFileUrl(new URL("../../..", import.meta.url));

async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(join(REPO_ROOT, rel));
}

Deno.test("Driver Admin keys are exactly NRO + Universal", () => {
  assertEquals([...DRIVER_ADMIN_SOUND_KEYS], ["new_ride_offer", "message_received"]);
  assertEquals(DRIVER_UNIVERSAL_NOTIFICATION_ADMIN_KEY, "message_received");
});

Deno.test("NRO / silent / Universal routing", () => {
  assertEquals(resolveDriverAlertSoundKind({ type: "RIDE_OFFER" }), "nro");
  assertEquals(
    resolveDriverAlertSoundKind({ type: "RIDE_STOP", isCancelRideStop: false }),
    "silent",
  );
  assertEquals(
    resolveDriverAlertSoundKind({ type: "SCHEDULED_JIT_LOCATION_READINESS" }),
    "silent",
  );
  assertEquals(
    resolveDriverAlertSoundKind({
      type: "RIDE_STOP",
      isCancelRideStop: true,
      event: "trip_cancelled",
    }),
    "universal",
  );
  assertEquals(
    resolveDriverAlertSoundKind({ type: "NEGOTIATION_UPDATE" }),
    "universal",
  );
  assertEquals(
    resolveDriverAlertSoundKind({ type: "DRIVER_TIP_RECEIVED" }),
    "universal",
  );
  assertEquals(
    resolveDriverAlertSoundKind({ type: "SCHEDULED_RIDE_REQUEST" }),
    "universal",
  );
  assertEquals(
    resolveDriverAlertSoundKind({ type: "campaign_heads_up" }),
    "universal",
  );
  assertEquals(
    resolveDriverAlertSoundKind({ type: "FUTURE_UNKNOWN_ALERT" }),
    "universal",
  );
});

Deno.test("audible profiles never use OS default sound filenames", () => {
  const cases = [
    { type: "RIDE_OFFER" },
    { type: "RIDE_STOP", isCancelRideStop: true, event: "trip_cancelled" },
    { type: "NEGOTIATION_UPDATE" },
    { type: "DRIVER_TIP_RECEIVED" },
    { type: "TRIP_UPDATE", event: "trip_modified" },
    { type: "SCHEDULED_JOB_CONFIRMED" },
    { type: "campaign_heads_up" },
  ];
  for (const c of cases) {
    const p = driverAlertSoundProfile(c);
    assert(p.kind !== "silent");
    assert(p.iosSoundFile && p.iosSoundFile !== "default");
    assert(p.androidRawSound && p.androidRawSound !== "default");
    assert(p.androidChannelId && p.androidChannelId !== "default");
    assert(p.adminSoundKey === "new_ride_offer" || p.adminSoundKey === "message_received");
  }
});

Deno.test("send-driver-notification uses the central contract — no hardcoded default sound", async () => {
  const sdn = await read("supabase/functions/send-driver-notification/index.ts");
  assert(sdn.includes("driverAlertSoundProfile"));
  assert(sdn.includes("driverAlertSoundDataFields"));
  assert(!sdn.includes("sound: 'default'"));
  assert(!sdn.includes('sound: "default"'));
  // NRO still dedicated.
  assert(sdn.includes("RIDE_OFFER_IOS_ALERT_SOUND"));
});

Deno.test("campaign Driver path uses driverAlertSoundProfile", async () => {
  const campaign = await read("supabase/functions/send-campaign-heads-up/index.ts");
  assert(campaign.includes("driverAlertSoundProfile"));
  assert(!campaign.includes('sound: "default"'));
});
