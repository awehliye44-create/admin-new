import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";

type AnnualConfig = {
  id: string;
  is_auto_generate_enabled: boolean;
  is_auto_send_enabled: boolean;
  period_mode: "tax_year" | "calendar_year" | null;
  generation_days_after_period_end: number | null;
  send_hour: number | null;
  timezone: string | null;
  automation_activated_at: string | null;
  last_scheduler_checked_at: string | null;
  last_run_at: string | null;
  last_run_status: string | null;
  last_run_invoice_count: number | null;
  last_delivery_status: string | null;
  next_run_at: string | null;
  automation_health: string | null;
  automation_error: string | null;
};

const TIMEZONES = ["Europe/London", "UTC"];

export function AnnualStatementAutomationCard() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: saved, isLoading } = useQuery({
    queryKey: ["annual-statement-schedule-config"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("annual_statement_schedule_configs")
        .select("*")
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return data as AnnualConfig | null;
    },
  });

  const [autoGenerate, setAutoGenerate] = useState(false);
  const [autoSend, setAutoSend] = useState(false);
  const [periodMode, setPeriodMode] = useState<"tax_year" | "calendar_year" | "">("");
  const [daysAfter, setDaysAfter] = useState("");
  const [sendHour, setSendHour] = useState("");
  const [timezone, setTimezone] = useState("");

  useEffect(() => {
    if (!saved) return;
    setAutoGenerate(saved.is_auto_generate_enabled);
    setAutoSend(saved.is_auto_send_enabled);
    setPeriodMode(saved.period_mode ?? "");
    setDaysAfter(saved.generation_days_after_period_end == null ? "" : String(saved.generation_days_after_period_end));
    setSendHour(saved.send_hour == null ? "" : String(saved.send_hour));
    setTimezone(saved.timezone ?? "");
  }, [saved]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!saved?.id) throw new Error("Annual schedule is not available yet");
      if (autoGenerate && (!periodMode || daysAfter === "" || sendHour === "" || !timezone)) {
        throw new Error("Choose the annual period, days after period end, hour, and timezone before enabling automation");
      }
      const enabling = autoGenerate && !saved.automation_activated_at;
      const { error } = await supabase
        .from("annual_statement_schedule_configs")
        .update({
          is_auto_generate_enabled: autoGenerate,
          is_auto_send_enabled: autoSend,
          period_mode: periodMode || null,
          generation_days_after_period_end: daysAfter === "" ? null : Number(daysAfter),
          send_hour: sendHour === "" ? null : Number(sendHour),
          timezone: timezone || null,
          automation_activated_at: enabling ? new Date().toISOString() : saved.automation_activated_at,
          updated_at: new Date().toISOString(),
        })
        .eq("id", saved.id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["annual-statement-schedule-config"] });
      toast({ title: "Annual statement settings saved" });
    },
    onError: (err: Error) => {
      toast({ title: "Could not save annual settings", description: err.message, variant: "destructive" });
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Automatic annual statements</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Drivers need the annual statement for HMRC. When enabled, the scheduler generates the
          selected completed year, places each statement in that driver&apos;s portal account, and
          emails it only when Auto-Send is on. Years completed before automation is enabled are not
          generated or emailed.
        </p>
        {isLoading ? <p className="text-sm text-muted-foreground">Loading annual settings…</p> : null}
        <div className="flex items-center justify-between gap-4">
          <div>
            <Label>Auto-Generate annual statements</Label>
            <p className="text-xs text-muted-foreground">Uses the saved period and timing below.</p>
          </div>
          <Switch checked={autoGenerate} onCheckedChange={setAutoGenerate} />
        </div>
        <div className="flex items-center justify-between gap-4">
          <div>
            <Label>Auto-Send annual statements</Label>
            <p className="text-xs text-muted-foreground">Emails after the statement is in the driver portal.</p>
          </div>
          <Switch checked={autoSend} onCheckedChange={setAutoSend} />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label>Annual period</Label>
            <Select value={periodMode || undefined} onValueChange={(value) => setPeriodMode(value as "tax_year" | "calendar_year")}>
              <SelectTrigger>
                <SelectValue placeholder="Choose tax year or calendar year" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="tax_year">UK tax year (6 April to 5 April)</SelectItem>
                <SelectItem value="calendar_year">Calendar year (1 January to 31 December)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label>Days after period end</Label>
            <Input
              type="number"
              min={0}
              max={60}
              value={daysAfter}
              onChange={(event) => setDaysAfter(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label>Hour</Label>
            <Input
              type="number"
              min={0}
              max={23}
              value={sendHour}
              onChange={(event) => setSendHour(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label>Timezone</Label>
            <Select value={timezone || undefined} onValueChange={setTimezone}>
              <SelectTrigger>
                <SelectValue placeholder="Choose timezone" />
              </SelectTrigger>
              <SelectContent>
                {TIMEZONES.map((zone) => (
                  <SelectItem key={zone} value={zone}>{zone}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
          <div>
            <p className="text-muted-foreground">Next annual generation</p>
            <p>{saved?.next_run_at ? format(new Date(saved.next_run_at), "dd MMM yyyy HH:mm") : "Not scheduled"}</p>
          </div>
          <div>
            <p className="text-muted-foreground">Last annual run</p>
            <p>
              {saved?.last_run_at
                ? `${format(new Date(saved.last_run_at), "dd MMM yyyy HH:mm")} — ${saved.last_run_invoice_count ?? 0} statements`
                : "No annual automation run yet"}
            </p>
          </div>
          <div>
            <p className="text-muted-foreground">Automation health</p>
            <p>{saved?.automation_health || "Not yet reported"}</p>
            {saved?.automation_error ? <p className="text-destructive">{saved.automation_error}</p> : null}
          </div>
        </div>
        <Button onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending || !saved}>
          Save annual settings
        </Button>
      </CardContent>
    </Card>
  );
}
