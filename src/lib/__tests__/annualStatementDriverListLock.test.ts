import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(__dirname, "../../pages/AnnualTaxiReport.tsx"), "utf8");

describe("annual statement driver list", () => {
  it("lists only drivers the admin can still handle manually", () => {
    expect(source).toContain('{ op: "is_null", col: "deleted_at" }');
    expect(source).toContain('{ op: "neq", col: "driver_status", val: "deleted" }');
    expect(source).toContain('adminPageSelect<DriverRow>("annual-taxi-report", "drivers"');
  });
});
