import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AdminNotificationList } from "@/components/notifications/AdminNotificationList";
import {
  isRecoveryJobAlert,
  notificationDisplayState,
  sortActiveNotifications,
  isNotificationVisible,
  type AdminNotificationRow,
} from "@/lib/adminNotificationList";

const RECOVERY_REASON =
  "The recovery check has not recorded a successful run for 12 minutes. No customer charge or driver credit was created.";

function row(overrides: Partial<AdminNotificationRow> = {}): AdminNotificationRow {
  return {
    id: "alert-1",
    type: "alert",
    category: "payment",
    title: "Waiting shortfall recovery has stopped",
    message: RECOVERY_REASON,
    priority: "urgent",
    target_audience: "admins",
    is_read: false,
    is_dismissed: false,
    action_url: "/notifications",
    action_label: "Open notifications",
    metadata: { alert_type: "SHORTFALL_RECOVERY_JOB_UNHEALTHY" },
    created_at: "2026-10-14T14:50:00.000Z",
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function renderList(active: AdminNotificationRow[], resolved: AdminNotificationRow[] = []) {
  return render(
    <MemoryRouter>
      <AdminNotificationList active={active} resolved={resolved} />
    </MemoryRouter>,
  );
}

describe("admin notification list", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["verified_healthy_run", "manual"])("hides %s closed alerts at exactly 24 hours from closure", (clearedBy) => {
    const closed = row({
      is_dismissed: true,
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-12-03T21:45:00Z",
      metadata: { cleared_by: clearedBy },
    });
    expect(isNotificationVisible(closed, Date.parse("2026-12-04T21:44:59Z"))).toBe(true);
    expect(isNotificationVisible(closed, Date.parse("2026-12-04T21:45:00Z"))).toBe(false);
    expect(isNotificationVisible(closed, Date.parse("2026-12-05T21:45:00Z"))).toBe(false);
  });

  it("never expires an open alert after 24 hours", () => {
    expect(isNotificationVisible(row({ updated_at: "2026-11-01T00:00:00Z" }), Date.parse("2026-12-04T21:45:00Z"))).toBe(true);
  });

  it("removes a closed alert at the deadline while the page stays open", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T21:44:59Z"));
    renderList([], [row({ is_dismissed: true, updated_at: "2026-12-03T21:45:00Z" })]);
    expect(screen.getByText(RECOVERY_REASON)).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.queryByText(RECOVERY_REASON)).not.toBeInTheDocument();
  });

  it("shows the recovery-job reason, severity, time and unread state once", () => {
    renderList([row(), row()]);
    expect(screen.getAllByRole("heading", { name: "Waiting shortfall recovery has stopped" })).toHaveLength(1);
    expect(screen.getByText(RECOVERY_REASON)).toBeInTheDocument();
    expect(screen.getByText(/five-minute recovery check has not stored a successful run/)).toBeInTheDocument();
    expect(screen.getByText("urgent")).toBeInTheDocument();
    expect(screen.getByText("Unread")).toBeInTheDocument();
    expect(document.querySelector("time")).toHaveAttribute("dateTime", "2026-10-14T14:50:00.000Z");
    expect(screen.queryByRole("link", { name: "Open notifications" })).not.toBeInTheDocument();
  });

  it("puts the urgent recovery notice ahead of an ordinary notice", () => {
    const ordered = sortActiveNotifications([
      row({ id: "info", title: "Shift note", message: "Ordinary", priority: "normal", category: "system", metadata: {} }),
      row(),
    ]);
    expect(ordered.map((item) => item.id)).toEqual(["alert-1", "info"]);
  });

  it("keeps a cleared recovery notice and does not treat a driver row as that alert", () => {
    const cleared = row({
      id: "cleared-1",
      is_read: true,
      is_dismissed: true,
      metadata: {
        alert_type: "SHORTFALL_RECOVERY_JOB_UNHEALTHY",
        cleared_by: "verified_healthy_run",
      },
    });
    renderList([], [cleared]);
    expect(screen.getByText(RECOVERY_REASON)).toBeInTheDocument();
    expect(screen.getByText("Cleared")).toBeInTheDocument();
    expect(screen.getByText(/Cleared after a verified healthy recovery run/)).toBeInTheDocument();
    expect(notificationDisplayState(cleared)).toBe("cleared");

    const driverCopy = row({ id: "driver-1", target_audience: "drivers" });
    expect(isRecoveryJobAlert(driverCopy)).toBe(false);
  });

  it("keeps a dismissed notice visible as dismissed", () => {
    renderList([], [row({
      id: "old-1",
      title: "Older payment notice",
      message: "Kept for the record.",
      is_dismissed: true,
      is_read: true,
      metadata: {},
    })]);
    expect(screen.getByText("Older payment notice")).toBeInTheDocument();
    expect(screen.getByText("Kept for the record.")).toBeInTheDocument();
    expect(screen.getByText("Dismissed")).toBeInTheDocument();
  });
});
