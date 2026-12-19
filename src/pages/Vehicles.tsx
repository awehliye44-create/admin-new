import { useEffect, useState } from 'react';
import { AdminLayout } from '@/components/layout/AdminLayout';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { VehicleChangeReviewDialog } from '@/components/vehicles/VehicleChangeReviewDialog';
import { AdminVehicleEditDialog } from '@/components/vehicles/AdminVehicleEditDialog';
import { AdminVehicleReasonDialog } from '@/components/vehicles/AdminVehicleReasonDialog';
import { VehicleRegistrationPlate } from '@/components/vehicles/VehicleRegistrationPlate';
import { supabase } from '@/integrations/supabase/client';
import { adminLookupByIds, adminPageSelect } from '@/lib/adminPageGatedData';
import { fetchCouncilLicences } from '@/lib/driverCouncilLicence';
import {
  adminListVehicleChangeRequests,
  adminSuspendDriverVehicle,
  adminVehicleDocumentComplianceSummaries,
  type VehicleDocComplianceSummary,
  type VehicleChangeRequestRow,
} from '@/lib/vehicleLifecycleAdmin';
import { CarTaxiFront, Loader2, ArrowRight, Clock, Archive } from 'lucide-react';
import { toast } from 'sonner';

interface Vehicle {
  id: string;
  make: string;
  model: string;
  year: number;
  color: string;
  license_plate: string;
  is_primary: boolean;
  is_trip_active?: boolean | null;
  operational_status?: string | null;
  capacity?: number | null;
  vehicle_type_id?: string | null;
  approval_status?: string | null;
  rejection_reason?: string | null;
  driver_id?: string | null;
  driver?: {
    first_name: string;
    last_name: string;
    driver_code: string | null;
    driver_status: string | null;
    deleted_at: string | null;
  } | null;
}

/** Soft-deleted driver vehicles stay in Archived; operational archived/fleet pool too. */
const isArchivedVehicle = (vehicle: Vehicle) =>
  Boolean(vehicle.driver?.deleted_at) ||
  vehicle.driver?.driver_status === 'deleted' ||
  vehicle.operational_status === 'archived';

const isFleetAvailable = (vehicle: Vehicle) =>
  vehicle.operational_status === 'available_in_fleet';

function vehicleStatusBadge(vehicle: Vehicle) {
  if (vehicle.operational_status === 'suspended_under_repair') {
    return (
      <Badge variant="outline" className="bg-red-100 text-red-700 border-red-200">
        Suspended — Under repair
      </Badge>
    );
  }
  if (vehicle.operational_status === 'available_in_fleet') {
    return (
      <Badge variant="outline" className="bg-blue-100 text-blue-700 border-blue-200">
        Available in fleet
      </Badge>
    );
  }
  if (vehicle.approval_status === 'pending') {
    return (
      <Badge variant="outline" className="bg-yellow-100 text-yellow-700 border-yellow-200">
        Pending review
      </Badge>
    );
  }
  if (
    (vehicle.is_trip_active || vehicle.is_primary) &&
    vehicle.approval_status === 'approved'
  ) {
    return (
      <Badge className="bg-green-100 text-green-700 border-green-200" variant="outline">
        Current
      </Badge>
    );
  }
  if (vehicle.approval_status === 'approved') {
    return (
      <Badge variant="outline" className="bg-primary/10 text-primary">
        Approved
      </Badge>
    );
  }
  return <Badge variant="secondary">Inactive</Badge>;
}

type VehicleChangeRequest = VehicleChangeRequestRow;

function complianceBadge(summary: VehicleDocComplianceSummary | undefined) {
  if (!summary) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  const tone =
    summary.summary === 'complete'
      ? 'bg-green-100 text-green-700 border-green-200'
      : summary.summary === 'pending_review'
        ? 'bg-yellow-100 text-yellow-700 border-yellow-200'
        : summary.summary === 'action_needed' || summary.summary === 'expired' || summary.summary === 'missing'
          ? 'bg-red-100 text-red-700 border-red-200'
          : 'bg-zinc-100 text-zinc-700 border-zinc-200';
  return (
    <Badge variant="outline" className={tone} title={summary.label}>
      {summary.label}
    </Badge>
  );
}

export default function Vehicles() {
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [changeRequests, setChangeRequests] = useState<VehicleChangeRequest[]>([]);
  const [complianceByVehicle, setComplianceByVehicle] = useState<
    Map<string, VehicleDocComplianceSummary>
  >(new Map());
  const [councilByDriver, setCouncilByDriver] = useState<Record<string, string | null>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingRequests, setIsLoadingRequests] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Review dialog state
  const [reviewRequest, setReviewRequest] = useState<VehicleChangeRequest | null>(null);
  const [editingVehicle, setEditingVehicle] = useState<Vehicle | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [reasonAction, setReasonAction] = useState<{
    kind: 'suspend';
    vehicle: Vehicle;
  } | null>(null);
  const [reasonBusy, setReasonBusy] = useState(false);

  const fetchVehicles = async () => {
    try {
      // Page-authorized read via admin_page_select — never a direct table select.
      const { rows } = await adminPageSelect<{
        id: string;
        make: string;
        model: string;
        year: number;
        color: string;
        license_plate: string;
        is_primary: boolean;
        is_trip_active: boolean | null;
        operational_status: string | null;
        approval_status: string | null;
        rejection_reason: string | null;
        capacity: number | null;
        vehicle_type_id: string | null;
        driver_id: string | null;
        created_at: string;
        updated_at: string;
      }>('vehicles', 'vehicles', {
        columns: [
          'id', 'make', 'model', 'year', 'color', 'license_plate', 'is_primary',
          'is_trip_active', 'operational_status', 'approval_status', 'rejection_reason',
          'capacity', 'vehicle_type_id', 'driver_id', 'created_at', 'updated_at',
        ],
        order: [{ col: 'created_at', asc: false }],
        limit: 500,
      });

      const driverIds = rows
        .map((r) => r.driver_id)
        .filter((id): id is string => Boolean(id));
      const drivers = await adminLookupByIds<{
        id: string;
        first_name: string;
        last_name: string;
        driver_code: string | null;
        driver_status: string | null;
        deleted_at: string | null;
      }>('vehicles', 'drivers', driverIds, [
        'id', 'first_name', 'last_name', 'driver_code', 'driver_status', 'deleted_at',
      ]);
      const driverById = new Map(drivers.map((d) => [d.id, d]));

      const hydrated: Vehicle[] = rows.map((r) => ({
        ...r,
        driver: r.driver_id ? driverById.get(r.driver_id) ?? null : null,
      }));
      setVehicles(hydrated);

      try {
        setCouncilByDriver(await fetchCouncilLicences(driverIds));
      } catch (councilErr) {
        console.error('Error fetching vehicle licensing councils:', councilErr);
        setCouncilByDriver({});
      }

      try {
        const summaries = await adminVehicleDocumentComplianceSummaries(
          hydrated.map((v) => v.id),
        );
        setComplianceByVehicle(summaries);
      } catch (complianceErr) {
        console.error('Error fetching vehicle document compliance:', complianceErr);
        setComplianceByVehicle(new Map());
      }
    } catch (err) {
      console.error('Error fetching vehicles:', err);
      setError('Failed to load vehicles. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const fetchChangeRequests = async () => {
    try {
      setChangeRequests(await adminListVehicleChangeRequests(200));
    } catch (err) {
      console.error('Error fetching change requests:', err);
      toast.error('Failed to load vehicle change requests. Refresh the page or check Vehicles page access.');
      setChangeRequests([]);
    } finally {
      setIsLoadingRequests(false);
    }
  };

  useEffect(() => {
    fetchVehicles();
    fetchChangeRequests();
  }, []);

  // Real-time subscription for change requests
  useEffect(() => {
    const channel = supabase
      .channel('vehicle-change-requests')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'vehicle_change_requests' },
        () => fetchChangeRequests()
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  const activeVehicles = vehicles.filter(
    (v) => !isArchivedVehicle(v) && !isFleetAvailable(v),
  );
  const fleetVehicles = vehicles.filter((v) => isFleetAvailable(v) && !isArchivedVehicle(v));
  const archivedVehicles = vehicles.filter(isArchivedVehicle);
  const visibleVehicles = showArchived
    ? archivedVehicles
    : [...activeVehicles, ...fleetVehicles];

  const pendingRequests = changeRequests.filter(r => r.status === 'pending');
  const reviewedRequests = changeRequests.filter(r => r.status !== 'pending');

  const handleDecided = (decision: 'approve' | 'reject') => {
    setReviewRequest(null);
    if (decision === 'approve') fetchVehicles();
    fetchChangeRequests();
  };

  return (
    <AdminLayout 
      title="Vehicles" 
      description="Manage fleet vehicles and change requests"
    >
      <div className="space-y-6">
        {/* Pending Vehicle Change Requests */}
        {pendingRequests.length > 0 && (
          <Card className="border-yellow-500/30 bg-yellow-500/5">
            <CardContent className="pt-6">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Driver</TableHead>
                    <TableHead>Current Vehicle</TableHead>
                    <TableHead></TableHead>
                    <TableHead>Requested Vehicle</TableHead>
                    <TableHead>Submitted</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pendingRequests.map((req) => (
                    <TableRow key={req.id}>
                      <TableCell className="font-medium">
                        <div>
                          {req.driver?.first_name} {req.driver?.last_name}
                        </div>
                        {req.driver?.driver_code && (
                          <span className="text-xs text-muted-foreground">{req.driver.driver_code}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {req.vehicle
                          ? `${req.vehicle.year} ${req.vehicle.make} ${req.vehicle.model} (${req.vehicle.license_plate})`
                          : '—'}
                      </TableCell>
                      <TableCell>
                        <ArrowRight className="h-4 w-4 text-muted-foreground" />
                      </TableCell>
                      <TableCell className="font-medium">
                        {req.requested_year} {req.requested_make} {req.requested_model}
                        <div className="text-xs text-muted-foreground">
                          {req.requested_color} · {req.requested_license_plate}
                        </div>
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm">
                        {new Date(req.created_at).toLocaleDateString()}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          size="sm"
                          variant="outline"
                            onClick={() => setReviewRequest(req)}
                        >
                          Review
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}

        {/* Shared-assignment UI removed — single-vehicle architecture. */}

        {/* Vehicles */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle className="flex items-center gap-2">
              <CarTaxiFront className="h-5 w-5 text-primary" />
              {showArchived ? 'Archived Vehicles' : 'Active Vehicles'}
              <Badge variant="secondary">
                {(showArchived ? archivedVehicles : activeVehicles).length}
              </Badge>
            </CardTitle>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                onClick={() => setShowArchived((prev) => !prev)}
              >
                <Archive className="mr-2 h-4 w-4" />
                {showArchived
                  ? `Show active (${activeVehicles.length})`
                  : `Archived (${archivedVehicles.length})`}
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            {showArchived && (
              <p className="mb-4 text-sm text-muted-foreground">
                These vehicles belonged to drivers who have been deleted. They are kept for
                record-keeping only and their number plates have been released for reuse.
              </p>
            )}
            {isLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-6 w-6 animate-spin text-primary" />
              </div>
            ) : error ? (
              <div className="py-8 text-center text-destructive">{error}</div>
            ) : visibleVehicles.length === 0 ? (
              <div className="py-8 text-center text-muted-foreground">
                {showArchived ? 'No archived vehicles.' : 'No active vehicles found.'}
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Vehicle</TableHead>
                    <TableHead>License Plate</TableHead>
                    <TableHead>Licensing council</TableHead>
                    <TableHead>Color</TableHead>
                    <TableHead>Driver</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Documents</TableHead>
                    <TableHead>Ownership</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleVehicles.map((vehicle) => (
                    <TableRow key={vehicle.id} className={showArchived ? 'opacity-70' : undefined}>
                      <TableCell className="font-medium">
                        {vehicle.year} {vehicle.make} {vehicle.model}
                      </TableCell>
                      <TableCell>
                        <VehicleRegistrationPlate registration={vehicle.license_plate} />
                      </TableCell>
                      <TableCell>
                        {vehicle.driver_id && councilByDriver[vehicle.driver_id] ? (
                          <span className="text-sm">{councilByDriver[vehicle.driver_id]}</span>
                        ) : (
                          <span className="text-sm text-muted-foreground">Not recorded</span>
                        )}
                      </TableCell>
                      <TableCell>{vehicle.color}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {vehicle.driver
                          ? `${vehicle.driver.first_name} ${vehicle.driver.last_name}`
                          : 'Unassigned'}
                      </TableCell>
                      <TableCell>
                        {showArchived ? (
                          <Badge variant="secondary">Archived — history retained</Badge>
                        ) : (
                          <div className="flex flex-col gap-1 items-start">
                            {vehicleStatusBadge(vehicle)}
                            {vehicle.approval_status === 'rejected' ? (
                              <span className="text-[10px] text-destructive">Rejected</span>
                            ) : null}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        {showArchived
                          ? (
                            <span className="text-xs text-muted-foreground">History retained</span>
                          )
                          : complianceBadge(complianceByVehicle.get(vehicle.id))}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {vehicle.driver_id ? 'Driver current' : 'Unassigned'}
                      </TableCell>
                      <TableCell className="text-right">
                        {showArchived ? (
                          <span className="text-xs text-muted-foreground">
                            Archived — removed from active use
                          </span>
                        ) : (
                          <div className="flex justify-end flex-wrap gap-2">
                            {vehicle.driver_id &&
                            vehicle.operational_status !== 'suspended_under_repair' &&
                            vehicle.operational_status !== 'available_in_fleet' ? (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => setReasonAction({ kind: 'suspend', vehicle })}
                              >
                                Suspend
                              </Button>
                            ) : null}
                            {/* Single-vehicle: no Set Active / Assign / Return / multi-slot Remove. */}
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setEditingVehicle(vehicle)}
                            >
                              Edit
                            </Button>
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        {/* Reviewed Requests History */}
        {reviewedRequests.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <Clock className="h-4 w-4 text-muted-foreground" />
                Change Request History
              </CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Driver</TableHead>
                    <TableHead>Requested Vehicle</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Notes</TableHead>
                    <TableHead>Date</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {reviewedRequests.slice(0, 20).map((req) => (
                    <TableRow key={req.id}>
                      <TableCell>
                        {req.driver?.first_name} {req.driver?.last_name}
                        {req.driver?.driver_code && (
                          <span className="text-xs text-muted-foreground ml-1">({req.driver.driver_code})</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {req.requested_year} {req.requested_make} {req.requested_model} ({req.requested_license_plate})
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={req.status === 'rejected' ? 'destructive' : req.status === 'approved' ? 'default' : 'secondary'}
                          className={req.status === 'approved' ? 'bg-green-500/10 text-green-600' : ''}
                        >
                          {req.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm max-w-[260px]">
                        {req.rejection_reason && (
                          <div className="truncate" title={req.rejection_reason}>
                            Driver: {req.rejection_reason}
                          </div>
                        )}
                        {req.admin_notes && (
                          <div className="truncate" title={req.admin_notes}>
                            Internal: {req.admin_notes}
                          </div>
                        )}
                        {!req.rejection_reason && !req.admin_notes && '—'}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm">
                        {new Date(req.cancelled_at ?? req.reviewed_at ?? req.created_at).toLocaleDateString()}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}
      </div>

      <VehicleChangeReviewDialog
        requestId={reviewRequest?.id ?? null}
        driverLabel={
          reviewRequest
            ? `${reviewRequest.driver?.first_name ?? ''} ${reviewRequest.driver?.last_name ?? ''}`.trim() +
              (reviewRequest.driver?.driver_code ? ` (${reviewRequest.driver.driver_code})` : '')
            : ''
        }
        onClose={() => setReviewRequest(null)}
        onDecided={handleDecided}
      />

      <AdminVehicleEditDialog
        vehicle={editingVehicle}
        open={Boolean(editingVehicle)}
        onClose={() => setEditingVehicle(null)}
        onSaved={(updated) => {
          setVehicles((prev) =>
            prev.map((v) => (v.id === updated.id ? { ...v, ...updated, driver: v.driver } : v)),
          );
          setEditingVehicle(null);
        }}
      />

      <AdminVehicleReasonDialog
        open={Boolean(reasonAction)}
        title="Suspend vehicle?"
        description="Marks the current vehicle suspended under repair. Documents stay on this vehicle. Single-vehicle architecture does not switch or reinstate vehicles."
        confirmLabel="Suspend"
        destructive
        busy={reasonBusy}
        onClose={() => {
          if (!reasonBusy) setReasonAction(null);
        }}
        onConfirm={(reason) => {
          if (!reasonAction) return;
          setReasonBusy(true);
          const run = adminSuspendDriverVehicle(reasonAction.vehicle.id, reason);
          void run
            .then((result) => {
              if (result.ok === true) {
                toast.success('Vehicle suspended');
                setReasonAction(null);
                void fetchVehicles();
              } else {
                toast.error(result.message);
              }
            })
            .finally(() => setReasonBusy(false));
        }}
      />
    </AdminLayout>
  );
}
