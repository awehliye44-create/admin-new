import { useState, useEffect, useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getDaysUntilExpiryLondon } from '@/lib/documentExpiryLondon';
import { isDocumentExpired, isDocumentExpiringSoon } from '@/lib/driverDocumentCompliance';
import { DriverPayoutPanel } from "@/components/drivers/DriverPayoutPanel";
import { Badge } from '@/components/ui/badge';
import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar';
import { useDriverProfilePhoto } from '@/hooks/useDriverFileUrl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { supabase } from '@/integrations/supabase/client';
import { adminPageMutate, adminPageSelect } from '@/lib/adminPageGatedData';
import { tryGrantWelcomeCredit } from '@/lib/tryGrantWelcomeCredit';
import { Progress } from '@/components/ui/progress';
import { 
  Car, Star, Phone, Mail, MapPin, CheckCircle, XCircle, 
  Loader2, Pencil, Map, AlertTriangle, PawPrint, Users,
  Truck, Shield, CreditCard, ExternalLink, Send, Crown, Target,
  FileText, Clock, AlertOctagon, FileWarning, Eye, Ban, Power, Trash2, FileUp
} from 'lucide-react';
import { toast } from 'sonner';
import { formatDriverAddressFull, formatCountryWithFlag } from '@/lib/driverAddress';
import { isDriverPayoutOnboardingComplete } from '@/lib/manualPayoutGate';
import { DriverStandardsPanel } from '@/components/drivers/DriverStandardsPanel';
import { AdminAddDriverDocumentsDialog } from '@/components/drivers/AdminAddDriverDocumentsDialog';
import { DriverComplianceAuditLog } from '@/components/drivers/DriverComplianceAuditLog';
import {
  DocumentReviewDialog,
  type DocumentReviewDecision,
  type DocumentReviewTarget,
} from '@/components/documents/DocumentReviewDialog';
import { AdminVehicleReasonDialog } from '@/components/vehicles/AdminVehicleReasonDialog';
import {
  adminArchiveDriverVehicle,
  adminListOpenVehicleAssignments,
  adminReactivateDriverVehicle,
  adminReturnSharedVehicleAssignment,
  adminResolveDocumentVehicleLink,
  adminSetTripActiveVehicle,
  adminSuspendDriverVehicle,
  type OpenVehicleAssignment,
} from '@/lib/vehicleLifecycleAdmin';
import {
  groupDocumentsIntoVersionChains,
  versionLifecycleLabel,
  type DocumentVersionRow,
} from '@/lib/documentVersionChains';

interface Driver {
  id: string;
  driver_code: string | null;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  is_online: boolean;
  approval_status: string;
  driver_status: string;
  deleted_at: string | null;
  rating: number | null;
  total_trips: number | null;
  profile_photo_url: string | null;
  created_at: string;
  region_id: string;
  residential_address?: string | null;
  postcode?: string | null;
  city?: string | null;
  country?: string | null;
  country_code?: string | null;
  is_pet_friendly?: boolean;
  provider_account_id?: string | null;
  payouts_enabled?: boolean;
  charges_enabled?: boolean;
  onboarding_complete?: boolean;
  current_trip_id?: string | null;
  email_verified?: boolean | null;
  phone_verified?: boolean | null;
  terms_accepted_at?: string | null;
  terms_version?: string | null;
}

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
  fleet_shared?: boolean | null;
  approval_status: string;
  rejection_reason: string | null;
  capacity: number;
  vehicle_type_id: string | null;
  driver_id: string;
}

interface VehicleType {
  id: string;
  name: string;
  capacity: number;
  categories: string[];
  features: string[];
  is_default: boolean;
  driver_controllable: boolean;
}

interface DriverVehicleCategory {
  id: string;
  driver_id: string;
  vehicle_type_id: string;
  is_enabled: boolean;
}

interface Region {
  id: string;
  name: string;
}

interface DriverDocumentRecord {
  id: string;
  document_type: string;
  document_name: string;
  status: string;
  expiry_date: string | null;
  file_url: string | null;
  notes: string | null;
  is_current: boolean | null;
  superseded_by: string | null;
  vehicle_id: string | null;
  ambiguity_review_required: boolean | null;
  created_at: string;
  rejection_reason: string | null;
}

interface DriverDetailsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  driver: Driver | null;
  vehicles: Vehicle[];
  regions: Record<string, Region>;
  /** Admin-only internal field: council/authority that issued the driver licence. */
  councilLicence?: string | null;
  onDriverUpdate: (driver: Driver) => void;
  onVehicleUpdate: (vehicle: Vehicle) => void;
  onEditProfile: (driver: Driver) => void;
  onManageServiceAreas: (driver: Driver) => void;
  /** Staff may upload documents on behalf of this driver (documents.admin_upload). */
  canAddDocuments?: boolean;
  /** Called after a document is added, approved, rejected or re-rejected. */
  onDocumentsChanged?: () => void;
}


export function DriverDetailsDialog({
  open,
  onOpenChange,
  driver,
  vehicles,
  regions,
  councilLicence = null,
  onDriverUpdate,
  onVehicleUpdate,
  onEditProfile,
  onManageServiceAreas,
  canAddDocuments = false,
  onDocumentsChanged,
}: DriverDetailsDialogProps) {
  const queryClient = useQueryClient();
  const [docReviewTarget, setDocReviewTarget] = useState<{
    doc: DocumentReviewTarget;
    decision: DocumentReviewDecision;
  } | null>(null);
  const [showDocHistory, setShowDocHistory] = useState(false);
  const [metaTarget, setMetaTarget] = useState<DriverDocumentRecord | null>(null);
  const [metaExpiry, setMetaExpiry] = useState('');
  const [metaNotes, setMetaNotes] = useState('');
  const [metaBusy, setMetaBusy] = useState(false);
  const [ambiguityTarget, setAmbiguityTarget] = useState<DriverDocumentRecord | null>(null);
  const [ambiguityVehicles, setAmbiguityVehicles] = useState<
    { id: string; make: string | null; model: string | null; year: number | null; license_plate: string | null }[]
  >([]);
  const [ambiguityVehicleId, setAmbiguityVehicleId] = useState('');
  const [ambiguityBusy, setAmbiguityBusy] = useState(false);
  const [isAddDocumentsOpen, setIsAddDocumentsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState('overview');
  const [isUpdating, setIsUpdating] = useState(false);
  const [openAssignments, setOpenAssignments] = useState<OpenVehicleAssignment[]>([]);
  const [lifecycleBusyId, setLifecycleBusyId] = useState<string | null>(null);
  const [vehicleReasonAction, setVehicleReasonAction] = useState<{
    kind: 'suspend' | 'set_active' | 'archive' | 'return';
    vehicle: Vehicle;
    assignmentId?: string;
  } | null>(null);
  const [vehicleReasonBusy, setVehicleReasonBusy] = useState(false);
  const [isPetFriendly, setIsPetFriendly] = useState(driver?.is_pet_friendly ?? false);
  const { photoUrl: resolvedPhotoUrl } = useDriverProfilePhoto(open ? driver?.id : null);
  
  // Vehicle rejection dialog state
  const [rejectVehicleId, setRejectVehicleId] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState('');
  const [isRejecting, setIsRejecting] = useState(false);
  
  const [showManageCategories, setShowManageCategories] = useState(false);

  // Commission management state
  const [tierCategories, setTierCategories] = useState<any[]>([]);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('');
  const [commissionOverride] = useState<string>('');
  const [isSavingCommission, setIsSavingCommission] = useState(false);

  useEffect(() => {
    if (!open || !driver?.id) {
      setOpenAssignments([]);
      return;
    }
    void adminListOpenVehicleAssignments(driver.id).then(setOpenAssignments);
  }, [open, driver?.id, vehicles]);

  // React Query: vehicle types (cached globally)
  const { data: vehicleTypes = [] } = useQuery({
    queryKey: ['vehicle-types-dialog'],
    queryFn: async () => {
      const { data } = await supabase
        .from('vehicle_types')
        .select('id,name,slug,description,capacity,icon,features,display_order,is_active,created_at,updated_at')
        .eq('is_active', true)
        .order('display_order');
      return (data || []) as unknown as VehicleType[];
    },
    staleTime: 5 * 60_000,
    enabled: open,
  });

  // React Query: driver categories
  const { data: driverCategories = [], refetch: refetchDriverCategories } = useQuery({
    queryKey: ['driver-categories', driver?.id],
    queryFn: async () => {
      const { data } = await supabase
        .from('driver_vehicle_categories')
        .select('id,driver_id,vehicle_type_id,is_enabled')
        .eq('driver_id', driver!.id);
      return (data || []) as DriverVehicleCategory[];
    },
    staleTime: 30_000,
    enabled: open && !!driver?.id,
  });

  // React Query: document compliance
  const { data: documentCompliance = { requiredTypes: [], driverDocs: [], documentRecords: [] as DriverDocumentRecord[] }, isLoading: isLoadingDocs } = useQuery({
    queryKey: ['driver-doc-compliance', driver?.id],
    queryFn: () => fetchDocumentComplianceData(driver!.id),
    staleTime: 60_000,
    enabled: open && !!driver?.id,
  });

  useEffect(() => {
    if (open && driver) {
      setIsPetFriendly(driver.is_pet_friendly ?? false);
      setShowDocHistory(false);
      fetchTierCategories();
      fetchDriverCommissionData();
    }
  }, [open, driver?.id]);

  const fetchDocumentComplianceData = async (driverId: string) => {
    const { adminServiceAreasLookup } = await import('@/lib/adminPageGatedData');
    const [typesRes, docsRes, driverRes] = await Promise.all([
      adminPageSelect<{
        id: string; slug: string; name: string; has_expiry: boolean; is_required: boolean;
      }>('drivers', 'document_types', {
        columns: ['id', 'slug', 'name', 'has_expiry', 'is_required'],
        filters: [{ op: 'eq', col: 'is_active', val: true }],
        order: [{ col: 'display_order', asc: true }],
        limit: 500,
      }),
      adminPageSelect<DriverDocumentRecord>('drivers', 'documents', {
        columns: [
          'id', 'document_type', 'document_name', 'status', 'expiry_date', 'file_url',
          'notes', 'is_current', 'superseded_by', 'vehicle_id', 'ambiguity_review_required',
          'created_at', 'rejection_reason',
        ],
        filters: [{ op: 'eq', col: 'driver_id', val: driverId }],
        order: [{ col: 'created_at', asc: false }],
        limit: 500,
      }),
      adminPageSelect('drivers', 'drivers', {
        columns: ['id', 'service_area_id'],
        filters: [{ op: 'eq', col: 'id', val: driverId }],
        limit: 1,
      }),
    ]);

    const allTypes = typesRes.rows;
    const docsPage = docsRes as Awaited<ReturnType<typeof adminPageSelect>>;
    const driverPage = driverRes as Awaited<ReturnType<typeof adminPageSelect>>;
    const assignedServiceAreaId = ((driverPage.rows[0] as { service_area_id?: string | null } | undefined)?.service_area_id) ?? null;
    let assignedServiceAreaName: string | null = null;
    if (assignedServiceAreaId) {
      const { rows: saRows } = await adminServiceAreasLookup<{ name: string }>(
        'drivers',
        { ids: [assignedServiceAreaId], include_archived: true, limit: 1 },
      );
      assignedServiceAreaName = saRows[0]?.name ?? null;
    }

    let saRules: {
      doc_type_id: string;
      mandatory: boolean;
      is_active: boolean;
      expiry_required: boolean;
      display_in_driver_app: boolean;
    }[] = [];

    if (assignedServiceAreaId) {
      const { rows: rulesData } = await adminPageSelect<{
        doc_type_id: string;
        mandatory: boolean;
        is_active: boolean;
        expiry_required: boolean;
        display_in_driver_app: boolean;
      }>('drivers', 'service_area_document_rules', {
        columns: [
          'doc_type_id', 'mandatory', 'is_active', 'expiry_required', 'display_in_driver_app',
        ],
        filters: [{ op: 'eq', col: 'service_area_id', val: assignedServiceAreaId }],
        limit: 500,
      });
      saRules = rulesData;
    }

    // Assigned SA only — no global is_required fallback, no multi-SA union.
    const requiredTypes = allTypes
      .map((dt) => {
        const saRule = saRules.find((r) => r.doc_type_id === dt.id);
        if (!saRule) return null;
        if (!saRule.is_active || !saRule.mandatory || saRule.display_in_driver_app === false) {
          return null;
        }
        return {
          slug: dt.slug,
          name: dt.name,
          has_expiry: saRule.expiry_required !== false,
        };
      })
      .filter(Boolean) as { slug: string; name: string; has_expiry: boolean }[];

    const documentRecords = (docsPage.rows || []) as DriverDocumentRecord[];
    const driverDocs = documentRecords.filter(
      (doc) => doc.is_current !== false && !doc.superseded_by,
    );

    return {
      requiredTypes,
      driverDocs,
      documentRecords,
      assignedServiceAreaId,
      assignedServiceAreaName,
      rulesConfigured: Boolean(assignedServiceAreaId) && saRules.length > 0,
    };
  };

  const getDocComplianceItems = () => {
    const { requiredTypes, driverDocs } = documentCompliance;

    return requiredTypes.map((dt) => {
      const doc = driverDocs.find((d) => d.document_type === dt.slug);
      if (!doc) {
        return { name: dt.name, slug: dt.slug, status: 'missing' as const, daysLeft: null, fileUrl: null, doc: null };
      }
      const base = { name: dt.name, slug: dt.slug, fileUrl: doc.file_url, doc };

      if (doc.status === 'rejected') return { ...base, status: 'rejected' as const, daysLeft: null };
      if (doc.status !== 'approved') return { ...base, status: 'pending' as const, daysLeft: null };

      if (doc.expiry_date) {
        const daysLeft = getDaysUntilExpiryLondon(doc.expiry_date);
        if (isDocumentExpired(doc.expiry_date)) {
          return { ...base, status: 'expired' as const, daysLeft };
        }
        if (isDocumentExpiringSoon(doc.expiry_date, 30)) {
          return { ...base, status: 'expiring_soon' as const, daysLeft };
        }
      }

      return { ...base, status: 'valid' as const, daysLeft: null };
    });
  };

  const canApproveDriver = () => {
    const items = getDocComplianceItems();
    if (items.length === 0) return true; // No required docs configured
    return items.every((i) => i.status === 'valid' || i.status === 'expiring_soon');
  };

  const fetchTierCategories = async () => {
    const { data } = await supabase
      .from('driver_categories')
      .select('id,name,description,color,icon,commission_pct,min_trips,min_rating,trip_target,category_priority,level_order,display_order,requirements,is_active,created_at,updated_at')
      .eq('is_active', true)
      .order('level_order');
    if (data) setTierCategories(data);
  };

  const fetchDriverCommissionData = async () => {
    if (!driver) return;
    const { rows } = await adminPageSelect('drivers', 'drivers', {
      columns: ['id', 'category_id'],
      filters: [{ op: 'eq', col: 'id', val: driver.id }],
      limit: 1,
    });
    if (rows[0]) {
      setSelectedCategoryId((rows[0] as any).category_id || '');
    }
  };

  const saveCommissionSettings = async () => {
    if (!driver) return;
    setIsSavingCommission(true);
    try {
      await adminPageMutate('drivers', 'drivers', 'update', {
        id: driver.id,
        patch: { category_id: selectedCategoryId || null },
      });
      toast.success('Commission settings saved');
    } catch (err) {
      console.error('Error saving commission:', err);
      toast.error('Failed to save commission settings');
    } finally {
      setIsSavingCommission(false);
    }
  };

  // Old fetchVehicleTypes and fetchDriverCategories removed — now powered by React Query above

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'approved':
        return 'bg-green-500/10 text-green-600 border-green-500/30';
      case 'pending':
        return 'bg-yellow-500/10 text-yellow-600 border-yellow-500/30';
      case 'rejected':
        return 'bg-red-500/10 text-red-600 border-red-500/30';
      default:
        return 'bg-muted text-muted-foreground';
    }
  };

  const updateDriverApprovalStatus = async (newStatus: string) => {
    if (!driver) return;

    setIsUpdating(true);
    try {
      const { row: updated } = await adminPageMutate<{
        approval_status?: string;
        documents_approved?: boolean;
      }>('drivers', 'drivers', 'update', {
        id: driver.id,
        patch: { approval_status: newStatus },
      });

      const docsApproved = updated?.documents_approved ?? false;
      onDriverUpdate({ ...driver, approval_status: newStatus });

      if (newStatus === 'approved') {
        if (docsApproved) {
          toast.success('Driver profile approved', {
            description: 'Identity and vehicle details approved. Documents are valid — driver is eligible to go online.',
          });
        } else {
          toast.success('Driver profile approved (soft approval)', {
            description: 'Identity and vehicle details approved. Documents are still pending review — the driver cannot go online until all required documents are approved on the Driver Documents page.',
          });
        }
        void tryGrantWelcomeCredit(driver.id).then((attempts) => {
          const granted = attempts.filter((a) => a.ok).length;
          const hardFails = attempts.filter((a) => !a.ok && !a.skipped);
          if (granted > 0) {
            toast.message(`Welcome credit granted for ${granted} service area(s)`);
          }
          if (hardFails.length > 0) {
            console.warn('[DriverDetailsDialog] welcome credit soft-fail', hardFails);
            toast.message('Approval saved; welcome credit could not be applied (see console)');
          }
        });
      } else if (newStatus === 'rejected') {
        toast.success('Driver rejected', {
          description: 'Profile marked as rejected. The driver cannot go online.',
        });
      } else {
        toast.success('Driver set to pending', {
          description: 'Profile moved back to pending review.',
        });
      }
    } catch (err) {
      console.error('Error updating driver:', err);
      const message = err instanceof Error ? err.message : 'Failed to update driver status';
      toast.error('Failed to update driver status', { description: message });
    } finally {
      setIsUpdating(false);
    }
  };

  const updateDriverOperationalStatus = async (newStatus: string) => {
    if (!driver) return;

    setIsUpdating(true);
    try {
      // Hard delete: route through admin-delete-account edge function so the
      // Supabase Auth user is removed when no other profiles remain.
      if (newStatus === 'deleted') {
        const { data, error } = await supabase.functions.invoke('admin-delete-account', {
          body: { target: 'driver', profile_id: driver.id },
        });

        if (error) {
          console.error('Hard delete failed:', error);
          toast.error(error.message || 'Failed to delete driver');
          return;
        }

        const authDeleted = (data as { auth_user_deleted?: boolean } | null)?.auth_user_deleted;
        toast.success(
          authDeleted
            ? 'Driver permanently deleted (auth account removed)'
            : 'Driver profile deleted (auth account kept — other roles remain)',
        );

        // Driver no longer exists — close the dialog by clearing the row from parent.
        onDriverUpdate({ ...driver, driver_status: 'deleted', deleted_at: new Date().toISOString() } as Driver);
        return;
      }

      if (newStatus !== 'active' && newStatus !== 'disabled') {
        toast.error('Unsupported driver status');
        return;
      }

      const { adminSetDriverOperationalStatus } = await import(
        '@/lib/adminSetDriverOperationalStatus'
      );
      const result = await adminSetDriverOperationalStatus({
        driverId: driver.id,
        status: newStatus,
      });

      if (result.ok === false) {
        toast.error('Failed to update driver status', { description: result.message });
        return;
      }

      const updates: Partial<Driver> = {
        driver_status: result.driver_status,
        is_online: result.is_online,
      };
      updates.deleted_at = null;

      onDriverUpdate({ ...driver, ...updates } as Driver);

      const labels: Record<string, string> = { active: 'enabled', disabled: 'disabled' };
      toast.success(`Driver ${labels[newStatus] || newStatus} successfully`);
    } catch (err) {
      console.error('Error updating driver:', err);
      const message = err instanceof Error ? err.message : 'Failed to update driver status';
      toast.error('Failed to update driver status', { description: message });
    } finally {
      setIsUpdating(false);
    }
  };

  const updatePetFriendly = async (value: boolean) => {
    if (!driver) return;
    
    setIsPetFriendly(value);
    try {
      await adminPageMutate('drivers', 'drivers', 'update', {
        id: driver.id,
        patch: { is_pet_friendly: value },
      });
      
      onDriverUpdate({ ...driver, is_pet_friendly: value });
      toast.success(`Pet-friendly ${value ? 'enabled' : 'disabled'}`);
    } catch (err) {
      console.error('Error updating driver:', err);
      toast.error('Failed to update driver');
      setIsPetFriendly(!value);
    }
  };

  const approveVehicle = async (vehicleId: string) => {
    setIsUpdating(true);
    try {
      await adminPageMutate('drivers', 'vehicles', 'update', {
        id: vehicleId,
        patch: { approval_status: 'approved' },
      });
      
      const vehicle = vehicles.find(v => v.id === vehicleId);
      if (vehicle) {
        onVehicleUpdate({ ...vehicle, approval_status: 'approved', rejection_reason: null });
      }
      toast.success('Vehicle approved successfully');
    } catch (err) {
      console.error('Error approving vehicle:', err);
      toast.error('Failed to approve vehicle');
    } finally {
      setIsUpdating(false);
    }
  };

  const rejectVehicle = async () => {
    if (!rejectVehicleId || !rejectionReason.trim()) {
      toast.error('Please provide a rejection reason');
      return;
    }

    setIsRejecting(true);
    try {
      await adminPageMutate('drivers', 'vehicles', 'update', {
        id: rejectVehicleId,
        patch: {
          approval_status: 'rejected',
          rejection_reason: rejectionReason.trim(),
        },
      });

      const vehicle = vehicles.find(v => v.id === rejectVehicleId);
      if (vehicle) {
        onVehicleUpdate({ 
          ...vehicle, 
          approval_status: 'rejected', 
          rejection_reason: rejectionReason.trim() 
        });
      }
      toast.success('Vehicle rejected');
      setRejectVehicleId(null);
      setRejectionReason('');
    } catch (err) {
      console.error('Error rejecting vehicle:', err);
      toast.error('Failed to reject vehicle');
    } finally {
      setIsRejecting(false);
    }
  };

  const toggleDriverCategory = async (vehicleTypeId: string, currentlyEnabled: boolean) => {
    if (!driver) return;

    // Admin has full control — no compatibility checks
    const existingCategory = driverCategories.find(dc => dc.vehicle_type_id === vehicleTypeId);

    try {
      if (existingCategory) {
        const { error } = await supabase
          .from('driver_vehicle_categories')
          .update({ is_enabled: !currentlyEnabled })
          .eq('id', existingCategory.id);

        if (error) throw error;
        await refetchDriverCategories();
      } else {
        const { error } = await supabase
          .from('driver_vehicle_categories')
          .insert({
            driver_id: driver.id,
            vehicle_type_id: vehicleTypeId,
            is_enabled: true,
          })
          .select()
          .single();

        if (error) throw error;
        await refetchDriverCategories();
      }
      
      toast.success('Category updated');
    } catch (err) {
      console.error('Error updating category:', err);
      toast.error('Failed to update category');
    }
  };

  const isCategoryEnabled = (vehicleTypeId: string) => {
    return driverCategories.some(dc => dc.vehicle_type_id === vehicleTypeId && dc.is_enabled);
  };

  // Provider onboarding link generation removed with provider retirement.
  // Driver payout onboarding now happens via Payout Ledger / driver payout destinations.


  if (!driver) return null;

  const driverVehicles = vehicles.filter(
    (v) => v.driver_id === driver.id && v.operational_status !== 'archived',
  );
  const anotherVehicleIsActive = driverVehicles.some((v) => v.is_trip_active);

  const refreshDriverDocuments = () => {
    void queryClient.invalidateQueries({ queryKey: ['driver-doc-compliance', driver.id] });
    onDocumentsChanged?.();
  };

  const openDocumentMetadata = (doc: {
    id: string;
    expiry_date: string | null;
    notes?: string | null;
    document_type: string;
    document_name: string;
    status: string;
    file_url?: string | null;
    is_current?: boolean | null;
    superseded_by?: string | null;
    vehicle_id?: string | null;
    ambiguity_review_required?: boolean | null;
    created_at?: string;
    rejection_reason?: string | null;
  }) => {
    setMetaTarget({
      id: doc.id,
      document_type: doc.document_type,
      document_name: doc.document_name,
      status: doc.status,
      expiry_date: doc.expiry_date,
      file_url: doc.file_url ?? null,
      notes: doc.notes ?? null,
      is_current: doc.is_current ?? null,
      superseded_by: doc.superseded_by ?? null,
      vehicle_id: doc.vehicle_id ?? null,
      ambiguity_review_required: doc.ambiguity_review_required ?? null,
      created_at: doc.created_at ?? '',
      rejection_reason: doc.rejection_reason ?? null,
    });
    setMetaExpiry(doc.expiry_date ?? '');
    setMetaNotes(doc.notes ?? '');
  };

  const openAmbiguousVehicleLink = async (doc: { id: string; vehicle_id?: string | null }) => {
    setAmbiguityTarget({
      id: doc.id,
      document_type: '',
      document_name: '',
      status: '',
      expiry_date: null,
      file_url: null,
      notes: null,
      is_current: null,
      superseded_by: null,
      vehicle_id: doc.vehicle_id ?? null,
      ambiguity_review_required: true,
      created_at: '',
      rejection_reason: null,
    });
    setAmbiguityVehicleId(doc.vehicle_id ?? '');
    try {
      const { rows } = await adminPageSelect<{
        id: string;
        make: string | null;
        model: string | null;
        year: number | null;
        license_plate: string | null;
      }>('drivers', 'vehicles', {
        columns: ['id', 'make', 'model', 'year', 'license_plate'],
        filters: [{ op: 'eq', col: 'driver_id', val: driver.id }],
        limit: 50,
      });
      setAmbiguityVehicles(rows);
    } catch {
      setAmbiguityVehicles([]);
      toast.error('Could not load this driver’s vehicles');
    }
  };

  const openDocumentFile = async (fileUrl: string | null) => {
    if (!fileUrl) return;
    const { getSignedDocumentUrl } = await import('@/hooks/useDriverFileUrl');
    const url = await getSignedDocumentUrl(fileUrl);
    if (url) window.open(url, '_blank');
    else toast.error('Document file could not be loaded');
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Driver Details</DialogTitle>
            <DialogDescription>
              View and manage driver information, vehicles, and categories
            </DialogDescription>
          </DialogHeader>
          
          <div className="space-y-6">
            {/* Profile Header */}
            <div className="flex items-start gap-4">
              <Avatar className="h-20 w-20 border-2 border-border">
                <AvatarImage src={resolvedPhotoUrl || driver.profile_photo_url || ''} />
                <AvatarFallback className="text-2xl bg-primary/10 text-primary">
                  {driver.first_name[0]}{driver.last_name[0]}
                </AvatarFallback>
              </Avatar>
              <div className="flex-1">
                <h3 className="text-xl font-semibold">
                  {driver.first_name} {driver.last_name}
                </h3>
                <p className="text-sm text-muted-foreground font-mono">
                  {driver.driver_code || driver.id.slice(0, 8)}
                </p>
                <div className="flex items-center gap-2 mt-2">
                  <Badge className={getStatusColor(driver.approval_status)}>
                    {driver.approval_status}
                  </Badge>
                  {driver.driver_status !== 'active' && (
                    <Badge className={
                      driver.driver_status === 'disabled'
                        ? 'bg-orange-500/10 text-orange-600 border-orange-500/30'
                        : 'bg-red-500/10 text-red-600 border-red-500/30'
                    }>
                      {driver.driver_status}
                    </Badge>
                  )}
                  <Badge
                    className={
                      driver.is_online
                        ? 'bg-green-500/10 text-green-600 border-green-500/30'
                        : 'bg-gray-500/10 text-gray-600 border-gray-500/30'
                    }
                  >
                    {driver.is_online ? 'Online' : 'Offline'}
                  </Badge>
                  {isPetFriendly && (
                    <Badge className="bg-yellow-500/10 text-yellow-700 border-yellow-500/30">
                      <PawPrint className="h-3 w-3 mr-1" />
                      Pet Friendly
                    </Badge>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-1">
                <Star className="h-5 w-5 text-yellow-500 fill-yellow-500" />
                <span className="text-lg font-medium">
                  {driver.rating?.toFixed(2) || 'N/A'}
                </span>
              </div>
            </div>

            {/* Tabs */}
            <Tabs value={activeTab} onValueChange={setActiveTab}>
              <TabsList className="grid w-full grid-cols-4 md:grid-cols-8 h-auto">
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="standards">Driver Standards</TabsTrigger>
                <TabsTrigger value="documents">Documents</TabsTrigger>
                <TabsTrigger value="vehicles">Vehicles ({driverVehicles.length})</TabsTrigger>
                <TabsTrigger value="commission">Commission</TabsTrigger>
                <TabsTrigger value="categories">Categories</TabsTrigger>
                <TabsTrigger value="preferences">Preferences</TabsTrigger>
                <TabsTrigger value="audit">Audit Log</TabsTrigger>
              </TabsList>

              {/* Overview Tab */}
              <TabsContent value="overview" className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg">
                    <Mail className="h-5 w-5 text-muted-foreground" />
                    <div>
                      <p className="text-xs text-muted-foreground">Email</p>
                      <p className="text-sm font-medium">{driver.email}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg">
                    <Phone className="h-5 w-5 text-muted-foreground" />
                    <div>
                      <p className="text-xs text-muted-foreground">Phone</p>
                      <p className="text-sm font-medium">{driver.phone}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg md:col-span-2">
                    <MapPin className="h-5 w-5 text-muted-foreground" />
                    <div>
                      <p className="text-xs text-muted-foreground">Residential Address</p>
                      <p className={`text-sm font-medium ${formatDriverAddressFull(driver) === 'Address missing' ? 'italic text-muted-foreground' : ''}`}>
                        {formatDriverAddressFull(driver)}
                      </p>
                    </div>
                  </div>
                  {driver.country && (
                    <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg">
                      <MapPin className="h-5 w-5 text-muted-foreground" />
                      <div>
                        <p className="text-xs text-muted-foreground">Country</p>
                        <p className="text-sm font-medium">
                          {formatCountryWithFlag(driver.country, driver.country_code)}
                        </p>
                      </div>
                    </div>
                  )}
                  <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg">
                    <MapPin className="h-5 w-5 text-muted-foreground" />
                    <div>
                      <p className="text-xs text-muted-foreground">Region</p>
                      <p className="text-sm font-medium">
                        {regions[driver.region_id]?.name || 'Unknown'}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg">
                    <FileText className="h-5 w-5 text-muted-foreground" />
                    <div>
                      <p className="text-xs text-muted-foreground">Council Licence</p>
                      <p className={`text-sm font-medium ${councilLicence ? '' : 'text-muted-foreground'}`}>
                        {councilLicence ?? 'Not set'}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        Licensing authority for the driver licence (internal)
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg">
                    <Car className="h-5 w-5 text-muted-foreground" />
                    <div>
                      <p className="text-xs text-muted-foreground">Total Trips</p>
                      <p className="text-sm font-medium">{driver.total_trips || 0}</p>
                    </div>
                  </div>
                </div>

                <DriverPayoutPanel
                  driverId={driver.id}
                  regionId={driver.region_id}
                  providerAccountId={null}
                  payoutsEnabled={driver.payouts_enabled}
                  onboardingComplete={true}
                  chargesEnabled={driver.charges_enabled}
                />


                <div className="flex gap-2 pt-4 border-t flex-wrap">
                  <Button 
                    variant="outline"
                    onClick={() => {
                      onOpenChange(false);
                      onEditProfile(driver);
                    }}
                  >
                    <Pencil className="mr-2 h-4 w-4" />
                    Edit Profile
                  </Button>
                  <Button 
                    variant="outline"
                    onClick={() => {
                      onOpenChange(false);
                      onManageServiceAreas(driver);
                    }}
                  >
                    <Map className="mr-2 h-4 w-4" />
                    Service Areas
                  </Button>
                  {/* Approval actions */}
                  {driver.approval_status !== 'approved' && driver.driver_status !== 'deleted' && (
                    <Button 
                      onClick={() => updateDriverApprovalStatus('approved')}
                      disabled={isUpdating}
                      className="bg-green-600 hover:bg-green-700"
                    >
                      {isUpdating ? (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      ) : (
                        <CheckCircle className="mr-2 h-4 w-4" />
                      )}
                      Approve
                    </Button>
                  )}
                  {driver.approval_status === 'pending' && (
                    <Button 
                      variant="destructive"
                      onClick={() => updateDriverApprovalStatus('rejected')}
                      disabled={isUpdating}
                    >
                      {isUpdating ? (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      ) : (
                        <XCircle className="mr-2 h-4 w-4" />
                      )}
                      Reject
                    </Button>
                  )}
                  {/* Operational actions */}
                  {driver.approval_status === 'approved' && driver.driver_status === 'active' && (
                    <Button 
                      variant="outline"
                      onClick={() => updateDriverOperationalStatus('disabled')}
                      disabled={isUpdating}
                      className="text-orange-600 border-orange-300 hover:bg-orange-50"
                    >
                      <Ban className="mr-2 h-4 w-4" />
                      Disable
                    </Button>
                  )}
                  {driver.driver_status === 'disabled' && (
                    <Button 
                      onClick={() => updateDriverOperationalStatus('active')}
                      disabled={isUpdating}
                      className="bg-green-600 hover:bg-green-700"
                    >
                      <Power className="mr-2 h-4 w-4" />
                      Enable
                    </Button>
                  )}
                  {driver.driver_status !== 'deleted' && driver.approval_status === 'approved' && (
                    <Button 
                      variant="destructive"
                      onClick={() => updateDriverOperationalStatus('deleted')}
                      disabled={isUpdating}
                    >
                      <Trash2 className="mr-2 h-4 w-4" />
                      Delete
                    </Button>
                  )}
                </div>
              </TabsContent>

              <TabsContent value="standards" className="space-y-4">
                <DriverStandardsPanel
                  driverId={driver.id}
                  driverName={`${driver.first_name} ${driver.last_name}`.trim()}
                  displayRating={driver.rating}
                />
              </TabsContent>

              {/* Documents Tab — assigned service area rules only */}
              <TabsContent value="documents" className="space-y-4">
                {isLoadingDocs ? (
                  <div className="flex items-center justify-center py-8">
                    <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                  </div>
                ) : (() => {
                  const items = getDocComplianceItems();
                  // Removed drivers: view only, same as the Documents page.
                  const driverRemoved = driver.driver_status === 'deleted' || Boolean(driver.deleted_at);
                  const canAddDocs = canAddDocuments && !driverRemoved;
                  const approvedItems = items.filter(i => i.status === 'valid' || i.status === 'expiring_soon');
                  const complianceMeta = documentCompliance as {
                    assignedServiceAreaId?: string | null;
                    assignedServiceAreaName?: string | null;
                    rulesConfigured?: boolean;
                  };
                  const assignedSaName = complianceMeta.assignedServiceAreaName ?? null;
                  const rulesConfigured = complianceMeta.rulesConfigured !== false;
                  const blocking = items.filter((i) =>
                    ['missing', 'expired', 'rejected', 'pending'].includes(i.status),
                  );

                  return (
                    <div className="space-y-4">
                      <div className="p-3 border rounded-lg bg-muted/50 space-y-2">
                        <div className="flex items-center gap-2 text-sm">
                          <MapPin className="h-4 w-4 text-muted-foreground" />
                          <span className="text-muted-foreground">Assigned service area:</span>
                          <span className="font-medium">{assignedSaName ?? 'Not assigned'}</span>
                        </div>
                        <div className="flex items-center gap-2 text-sm">
                          <FileText className="h-4 w-4 text-muted-foreground" />
                          <span className="text-muted-foreground">Council Licence:</span>
                          <span className={`font-medium ${councilLicence ? '' : 'text-muted-foreground'}`}>
                            {councilLicence ?? 'Not set'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-sm">
                          <FileText className="h-4 w-4 text-muted-foreground" />
                          <span className="text-muted-foreground">Document rules applied:</span>
                          <span className="font-medium">
                            {!assignedSaName
                              ? 'DRIVER_SERVICE_AREA_NOT_ASSIGNED'
                              : !rulesConfigured
                              ? 'SERVICE_AREA_DOCUMENT_RULES_NOT_CONFIGURED'
                              : `${items.length} mandatory for ${assignedSaName}`}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Go-online uses only this service area. No Milton Keynes or global document fallback.
                        </p>
                      </div>

                      {canAddDocs && (
                        <div className="flex justify-end">
                          <Button size="sm" onClick={() => setIsAddDocumentsOpen(true)}>
                            <FileUp className="h-4 w-4 mr-2" />
                            Add Documents
                          </Button>
                        </div>
                      )}

                      <div className="p-3 border rounded-lg bg-muted/50 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <FileText className="h-4 w-4 text-muted-foreground" />
                          <span className="text-sm text-muted-foreground">
                            {approvedItems.length} of {items.length} required document{items.length !== 1 ? 's' : ''} approved
                            {assignedSaName ? ` (${assignedSaName})` : ''}
                          </span>
                        </div>
                        {items.length === 0 && assignedSaName && rulesConfigured ? (
                          <Badge variant="outline" className="text-green-700 bg-green-500/10 border-green-500/30">
                            <CheckCircle className="h-3 w-3 mr-1" />
                            No mandatory docs
                          </Badge>
                        ) : approvedItems.length === items.length && items.length > 0 ? (
                          <Badge variant="outline" className="text-green-700 bg-green-500/10 border-green-500/30">
                            <CheckCircle className="h-3 w-3 mr-1" />
                            All Approved
                          </Badge>
                        ) : blocking.length > 0 ? (
                          <Badge variant="outline" className="text-red-700 bg-red-500/10 border-red-500/30">
                            <AlertTriangle className="h-3 w-3 mr-1" />
                            {blocking.length} blocking
                          </Badge>
                        ) : null}
                      </div>

                      {items.length > 0 ? (
                        <div className="space-y-2">
                          {items.map((item) => {
                            const statusClass =
                              item.status === 'valid'
                                ? 'text-green-700 bg-green-500/10 border-green-500/30'
                                : item.status === 'expiring_soon'
                                ? 'text-yellow-700 bg-yellow-500/10 border-yellow-500/30'
                                : item.status === 'expired' || item.status === 'missing' || item.status === 'rejected'
                                ? 'text-red-700 bg-red-500/10 border-red-500/30'
                                : 'text-amber-700 bg-amber-500/10 border-amber-500/30';
                            const statusLabel =
                              item.status === 'valid'
                                ? 'Approved'
                                : item.status === 'expiring_soon'
                                ? `Expiring in ${item.daysLeft} days`
                                : item.status === 'missing'
                                ? 'Missing'
                                : item.status === 'expired'
                                ? 'Expired'
                                : item.status === 'rejected'
                                ? 'Rejected'
                                : 'Pending';
                            return (
                              <div key={item.slug} className="flex items-center justify-between p-3 border rounded-lg">
                                <div className="flex items-center gap-3">
                                  <FileText className="h-4 w-4 text-muted-foreground" />
                                  <div>
                                    <span className="text-sm font-medium">{item.name}</span>
                                    <p className="text-xs text-muted-foreground">
                                      {item.doc?.expiry_date
                                        ? `Expires ${new Date(`${item.doc.expiry_date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`
                                        : 'No expiry date'}
                                    </p>
                                    {item.doc?.ambiguity_review_required ? (
                                      <Badge variant="outline" className="mt-1 bg-amber-100 text-amber-800 text-xs">
                                        Ambiguous vehicle link
                                      </Badge>
                                    ) : null}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2">
                                  {item.fileUrl && (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 px-2 text-xs"
                                      onClick={async () => {
                                        const { getSignedDocumentUrl } = await import('@/hooks/useDriverFileUrl');
                                        const url = await getSignedDocumentUrl(item.fileUrl);
                                        if (url) {
                                          window.open(url, '_blank');
                                        } else {
                                          toast.error('Document file could not be loaded');
                                        }
                                      }}
                                    >
                                      <Eye className="h-3 w-3 mr-1" />
                                      View
                                    </Button>
                                  )}
                                  {!driverRemoved && item.doc && item.doc.status === 'pending' && (
                                    <>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 px-2 text-xs text-green-700"
                                        onClick={() => setDocReviewTarget({
                                          doc: { ...item.doc!, driver_id: driver.id },
                                          decision: 'approved',
                                        })}
                                      >
                                        <CheckCircle className="h-3 w-3 mr-1" />
                                        Approve
                                      </Button>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 px-2 text-xs text-destructive"
                                        onClick={() => setDocReviewTarget({
                                          doc: { ...item.doc!, driver_id: driver.id },
                                          decision: 'rejected',
                                        })}
                                      >
                                        <XCircle className="h-3 w-3 mr-1" />
                                        Reject
                                      </Button>
                                    </>
                                  )}
                                  {!driverRemoved && item.doc && item.doc.status === 'approved' && (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 px-2 text-xs text-destructive"
                                      onClick={() => setDocReviewTarget({
                                        doc: { ...item.doc!, driver_id: driver.id },
                                        decision: 'rejected',
                                      })}
                                    >
                                      <XCircle className="h-3 w-3 mr-1" />
                                      Re-reject
                                    </Button>
                                  )}
                                  {canAddDocs && ['missing', 'rejected', 'expired'].includes(item.status) && (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 px-2 text-xs"
                                      onClick={() => setIsAddDocumentsOpen(true)}
                                    >
                                      <FileUp className="h-3 w-3 mr-1" />
                                      Add
                                    </Button>
                                  )}
                                  {!driverRemoved && item.doc ? (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 px-2 text-xs"
                                      onClick={() => openDocumentMetadata(item.doc!)}
                                    >
                                      Edit metadata
                                    </Button>
                                  ) : null}
                                  {!driverRemoved && item.doc?.ambiguity_review_required ? (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 px-2 text-xs"
                                      onClick={() => void openAmbiguousVehicleLink(item.doc!)}
                                    >
                                      Resolve vehicle link
                                    </Button>
                                  ) : null}
                                  <Badge variant="outline" className={statusClass}>
                                    {statusLabel}
                                  </Badge>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="text-center py-8 text-muted-foreground text-sm">
                          {!assignedSaName
                            ? 'Driver has no assigned service area (DRIVER_SERVICE_AREA_NOT_ASSIGNED).'
                            : !rulesConfigured
                            ? 'Document rules are not configured for this service area.'
                            : `No mandatory documents for ${assignedSaName}. Driver can go online.`}
                        </div>
                      )}

                      {(() => {
                        const records = documentCompliance.documentRecords ?? [];
                        const versionRows: DocumentVersionRow[] = records.map((doc) => ({
                          ...doc,
                          driver_id: driver.id,
                          is_current: doc.is_current !== false,
                          reviewed_at: null,
                        }));
                        const chains = groupDocumentsIntoVersionChains(versionRows);
                        const checklistIds = new Set(
                          items.filter((item) => item.doc).map((item) => item.doc!.id),
                        );
                        const visibleChains = chains
                          .map((chain) => ({
                            ...chain,
                            versions: showDocHistory
                              ? chain.versions
                              : chain.versions.filter(
                                  (version) =>
                                    Boolean(version.ambiguity_review_required) ||
                                    (version.is_current !== false &&
                                      !version.superseded_by &&
                                      !checklistIds.has(version.id)),
                                ),
                          }))
                          .filter((chain) => chain.versions.length > 0);

                        return (
                          <div className="space-y-3 border rounded-lg p-3">
                            <div className="flex items-center justify-between gap-2">
                              <div>
                                <p className="text-sm font-medium">Document records</p>
                                <p className="text-xs text-muted-foreground">
                                  Files, versions, and vehicle links stay on this driver. Show history for earlier versions.
                                </p>
                              </div>
                              <Button
                                variant={showDocHistory ? 'default' : 'outline'}
                                size="sm"
                                onClick={() => setShowDocHistory((current) => !current)}
                              >
                                {showDocHistory ? 'Hide history' : 'Show history'}
                              </Button>
                            </div>
                            {visibleChains.length === 0 ? (
                              <p className="text-xs text-muted-foreground">
                                {records.length === 0
                                  ? 'No document records yet.'
                                  : 'Required documents are listed above.'}
                              </p>
                            ) : (
                              visibleChains.map((chain) =>
                                chain.versions.map((version, versionIndex) => {
                                  const lifecycle = versionLifecycleLabel(version);
                                  const plate = vehicles.find((vehicle) => vehicle.id === version.vehicle_id)
                                    ?.license_plate;
                                  const isCurrent = version.is_current !== false && !version.superseded_by;
                                  return (
                                    <div
                                      key={version.id}
                                      className={`flex items-start justify-between gap-3 p-3 border rounded-lg ${
                                        versionIndex > 0 ? 'bg-muted/40' : ''
                                      }`}
                                    >
                                      <div className="min-w-0">
                                        <p className="text-sm font-medium truncate">{version.document_name}</p>
                                        <p className="text-xs text-muted-foreground">
                                          {version.document_type}
                                          {version.vehicle_id
                                            ? ` · ${plate || 'registration on file'}`
                                            : ''}
                                        </p>
                                        <div className="mt-1 flex flex-wrap gap-1">
                                          <Badge variant="outline" className="text-xs">
                                            {lifecycle}
                                          </Badge>
                                          <Badge variant="outline" className="text-xs">
                                            {version.status}
                                          </Badge>
                                          {version.ambiguity_review_required ? (
                                            <Badge variant="outline" className="bg-amber-100 text-amber-800 text-xs">
                                              Ambiguous vehicle link
                                            </Badge>
                                          ) : null}
                                        </div>
                                      </div>
                                      <div className="flex flex-wrap justify-end gap-1">
                                        {version.file_url ? (
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            className="h-7 px-2 text-xs"
                                            onClick={() => void openDocumentFile(version.file_url ?? null)}
                                          >
                                            <Eye className="h-3 w-3 mr-1" />
                                            View
                                          </Button>
                                        ) : null}
                                        {!driverRemoved && isCurrent && !checklistIds.has(version.id) && version.status === 'pending' ? (
                                          <>
                                            <Button
                                              variant="ghost"
                                              size="sm"
                                              className="h-7 px-2 text-xs text-green-700"
                                              onClick={() => setDocReviewTarget({
                                                doc: { ...version, driver_id: driver.id },
                                                decision: 'approved',
                                              })}
                                            >
                                              Approve
                                            </Button>
                                            <Button
                                              variant="ghost"
                                              size="sm"
                                              className="h-7 px-2 text-xs text-destructive"
                                              onClick={() => setDocReviewTarget({
                                                doc: { ...version, driver_id: driver.id },
                                                decision: 'rejected',
                                              })}
                                            >
                                              Reject
                                            </Button>
                                          </>
                                        ) : null}
                                        {!driverRemoved && isCurrent && !checklistIds.has(version.id) && version.status === 'approved' ? (
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            className="h-7 px-2 text-xs text-destructive"
                                            onClick={() => setDocReviewTarget({
                                              doc: { ...version, driver_id: driver.id },
                                              decision: 'rejected',
                                            })}
                                          >
                                            Re-reject
                                          </Button>
                                        ) : null}
                                        {!driverRemoved ? (
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            className="h-7 px-2 text-xs"
                                            onClick={() => openDocumentMetadata(version)}
                                          >
                                            Edit metadata
                                          </Button>
                                        ) : null}
                                        {!driverRemoved && version.ambiguity_review_required ? (
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            className="h-7 px-2 text-xs"
                                            onClick={() => void openAmbiguousVehicleLink(version)}
                                          >
                                            Resolve vehicle link
                                          </Button>
                                        ) : null}
                                      </div>
                                    </div>
                                  );
                                }),
                              )
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  );
                })()}
              </TabsContent>

              {/* Commission Tab */}
              <TabsContent value="commission" className="space-y-4">
                <div className="p-3 bg-muted/50 border rounded-lg text-sm text-muted-foreground flex items-start gap-2">
                  <Shield className="h-4 w-4 mt-0.5 shrink-0" />
                  <span>Category and commission are <strong>manually assigned</strong>. Trip progress is visual guidance only — no auto-promotion.</span>
                </div>

                {/* Category Assignment */}
                <div className="space-y-2">
                  <Label>Assign Category</Label>
                  <Select value={selectedCategoryId} onValueChange={setSelectedCategoryId}>
                    <SelectTrigger>
                      <SelectValue placeholder="Select a tier..." />
                    </SelectTrigger>
                    <SelectContent>
                      {tierCategories.map((tc: any) => (
                        <SelectItem key={tc.id} value={tc.id}>
                          {tc.name} — {tc.commission_pct}% commission
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Effective Commission Display */}
                {(() => {
                  const currentTier = tierCategories.find((tc: any) => tc.id === selectedCategoryId);
                  const effectivePct = currentTier?.commission_pct ?? null;

                  return effectivePct !== null ? (
                    <div className="p-3 border rounded-lg bg-primary/5">
                      <p className="text-sm font-medium">Effective Commission: <span className="text-primary font-bold">{effectivePct}%</span></p>
                      <p className="text-xs text-muted-foreground">
                        Using {currentTier?.name} tier rate (PostGIS Dispatch Scoring)
                      </p>
                    </div>
                  ) : null;
                })()}

                {/* Trip Progress (visual only) */}
                {(() => {
                  const currentTier = tierCategories.find((tc: any) => tc.id === selectedCategoryId);
                  const tripTarget = currentTier?.trip_target;
                  const totalTrips = driver?.total_trips || 0;

                  return currentTier && tripTarget ? (
                    <div className="p-4 border rounded-lg space-y-2">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <Target className="h-4 w-4 text-muted-foreground" />
                          <span className="text-sm font-medium">Trip Progress</span>
                        </div>
                        <span className="text-sm font-mono">
                          {totalTrips} / {tripTarget}
                        </span>
                      </div>
                      <Progress value={Math.min((totalTrips / tripTarget) * 100, 100)} className="h-2" />
                      <p className="text-xs text-muted-foreground">
                        Visual guidance only — does not trigger any automatic tier change.
                      </p>
                    </div>
                  ) : null;
                })()}

                <Button onClick={saveCommissionSettings} disabled={isSavingCommission}>
                  {isSavingCommission && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
                  Save Commission Settings
                </Button>
              </TabsContent>

              <TabsContent value="vehicles" className="space-y-4">
                {driverVehicles.length === 0 ? (
                  <div className="text-center py-8 text-muted-foreground">
                    <Car className="h-12 w-12 mx-auto mb-3 opacity-30" />
                    <p>No vehicles registered</p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {driverVehicles.map((vehicle) => (
                      <div 
                        key={vehicle.id} 
                        className="p-4 border rounded-lg space-y-3"
                      >
                        <div className="flex items-start justify-between">
                          <div className="flex items-center gap-3">
                            <div className="h-12 w-12 rounded-lg bg-muted flex items-center justify-center">
                              <Car className="h-6 w-6 text-muted-foreground" />
                            </div>
                            <div>
                              <div className="flex items-center gap-2 flex-wrap">
                                <p className="font-semibold">
                                  {vehicle.year} {vehicle.make} {vehicle.model}
                                </p>
                                {vehicle.is_primary && (
                                  <Badge variant="outline" className="text-xs bg-green-50 text-green-700">
                                    Primary
                                  </Badge>
                                )}
                                {vehicle.is_trip_active && (
                                  <Badge variant="outline" className="text-xs bg-green-100 text-green-800">
                                    Active
                                  </Badge>
                                )}
                                {vehicle.operational_status === 'suspended_under_repair' && (
                                  <Badge variant="outline" className="text-xs bg-red-100 text-red-700">
                                    Suspended — Under repair
                                  </Badge>
                                )}
                                {vehicle.operational_status === 'available_in_fleet' && (
                                  <Badge variant="outline" className="text-xs bg-blue-100 text-blue-700">
                                    Available in fleet
                                  </Badge>
                                )}
                                {vehicle.approval_status === 'pending' && (
                                  <Badge variant="outline" className="text-xs bg-yellow-100 text-yellow-700">
                                    Pending review
                                  </Badge>
                                )}
                              </div>
                              <p className="text-sm text-muted-foreground">
                                {vehicle.color} • {vehicle.license_plate}
                              </p>
                              <p className="text-xs text-muted-foreground mt-1">
                                Vehicle documents retained for Admin history.
                              </p>
                            </div>
                          </div>
                          <Badge className={getStatusColor(vehicle.approval_status)}>
                            {vehicle.approval_status}
                          </Badge>
                        </div>

                        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
                          <div className="flex items-center gap-2 p-2 bg-muted/50 rounded">
                            <Users className="h-4 w-4 text-muted-foreground" />
                            <span>{vehicle.capacity} seats</span>
                          </div>
                          <div className="flex items-center gap-2 p-2 bg-muted/50 rounded">
                            <Car className="h-4 w-4 text-muted-foreground" />
                            <span>{vehicle.color}</span>
                          </div>
                        </div>

                        {vehicle.approval_status === 'rejected' && vehicle.rejection_reason && (
                          <div className="flex items-start gap-2 p-3 bg-red-500/10 rounded-lg text-sm">
                            <AlertTriangle className="h-4 w-4 text-red-600 mt-0.5" />
                            <div>
                              <p className="font-medium text-red-600">Rejection Reason:</p>
                              <p className="text-red-600/80">{vehicle.rejection_reason}</p>
                            </div>
                          </div>
                        )}

                        <div className="flex flex-wrap gap-2 pt-2 border-t">
                          {vehicle.approval_status !== 'approved' && (
                            <Button 
                              size="sm"
                              onClick={() => approveVehicle(vehicle.id)}
                              disabled={isUpdating}
                              className="bg-green-600 hover:bg-green-700"
                            >
                              <CheckCircle className="mr-1 h-3 w-3" />
                              Approve
                            </Button>
                          )}
                          {vehicle.approval_status !== 'rejected' && (
                            <Button 
                              size="sm"
                              variant="destructive"
                              onClick={() => setRejectVehicleId(vehicle.id)}
                              disabled={isUpdating}
                            >
                              <XCircle className="mr-1 h-3 w-3" />
                              Reject
                            </Button>
                          )}
                          {vehicle.approval_status !== 'pending' && (
                            <Button 
                              size="sm"
                              variant="outline"
                              onClick={async () => {
                                setIsUpdating(true);
                                try {
                                  await adminPageMutate('drivers', 'vehicles', 'update', {
                                    id: vehicle.id,
                                    patch: { approval_status: 'pending' },
                                  });
                                  onVehicleUpdate({ ...vehicle, approval_status: 'pending', rejection_reason: null });
                                  toast.success('Vehicle set to pending');
                                } catch {
                                  toast.error('Failed to update vehicle');
                                } finally {
                                  setIsUpdating(false);
                                }
                              }}
                              disabled={isUpdating}
                            >
                              Set Pending
                            </Button>
                          )}
                          {vehicle.operational_status === 'suspended_under_repair' && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={lifecycleBusyId === vehicle.id}
                              onClick={() => {
                                const temp = openAssignments[0];
                                setLifecycleBusyId(vehicle.id);
                                void adminReactivateDriverVehicle({
                                  vehicleId: vehicle.id,
                                  releaseTemporaryVehicleId: temp?.vehicle_id ?? null,
                                })
                                  .then((result) => {
                                    if (result.ok) {
                                      toast.success('Vehicle reactivated; temporary release applied when present');
                                      onVehicleUpdate({
                                        ...vehicle,
                                        operational_status: 'active',
                                        is_trip_active: true,
                                        is_primary: true,
                                        approval_status: 'approved',
                                      });
                                      void adminListOpenVehicleAssignments(driver.id).then(setOpenAssignments);
                                    } else {
                                      toast.error(result.message);
                                    }
                                  })
                                  .finally(() => setLifecycleBusyId(null));
                              }}
                            >
                              {lifecycleBusyId === vehicle.id ? (
                                <Loader2 className="h-3 w-3 animate-spin mr-1" />
                              ) : null}
                              Reactivate (council clearance)
                            </Button>
                          )}
                          {vehicle.approval_status === 'approved' &&
                          vehicle.operational_status !== 'suspended_under_repair' &&
                          !vehicle.is_trip_active ? (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                setVehicleReasonAction({ kind: 'set_active', vehicle })
                              }
                            >
                              Set Active
                            </Button>
                          ) : null}
                          {vehicle.operational_status !== 'suspended_under_repair' &&
                          vehicle.operational_status !== 'available_in_fleet' &&
                          vehicle.operational_status !== 'archived' ? (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                setVehicleReasonAction({ kind: 'suspend', vehicle })
                              }
                            >
                              Suspend
                            </Button>
                          ) : null}
                          {!vehicle.is_trip_active &&
                          (!vehicle.is_primary || anotherVehicleIsActive) ? (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                setVehicleReasonAction({ kind: 'archive', vehicle })
                              }
                            >
                              Remove vehicle
                            </Button>
                          ) : null}
                          {openAssignments.some((a) => a.vehicle_id === vehicle.id) ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={lifecycleBusyId === `ret-${vehicle.id}`}
                              onClick={() => {
                                const asg = openAssignments.find((a) => a.vehicle_id === vehicle.id);
                                if (!asg) return;
                                setVehicleReasonAction({
                                  kind: 'return',
                                  vehicle,
                                  assignmentId: asg.id,
                                });
                              }}
                            >
                              Return to fleet
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </TabsContent>

              <TabsContent value="audit" className="space-y-4">
                <DriverComplianceAuditLog driverId={driver.id} />
              </TabsContent>

              {/* Categories Tab */}
              <TabsContent value="categories" className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  Service categories this driver is approved to accept.
                </p>

                {(() => {
                  // Filter out default types (ONECAB) - they're always assigned automatically
                  const assignableTypes = vehicleTypes.filter(vt => !vt.is_default);
                  const defaultTypes = vehicleTypes.filter(vt => vt.is_default);
                  const enabledTypes = assignableTypes.filter(vt => isCategoryEnabled(vt.id));
                  const disabledTypes = assignableTypes.filter(vt => !isCategoryEnabled(vt.id));

                  return (
                    <>
                      {/* Default categories (always visible) */}
                      {defaultTypes.length > 0 && (
                        <div className="space-y-2">
                          {defaultTypes.map((vt) => (
                            <div 
                              key={vt.id}
                              className="flex items-center justify-between p-3 border rounded-lg border-green-500/50 bg-green-500/5"
                            >
                              <div className="flex items-center gap-3">
                                <div className="h-10 w-10 rounded-lg flex items-center justify-center bg-green-500/10 text-green-600">
                                  <Crown className="h-5 w-5" />
                                </div>
                                <div>
                                  <p className="font-medium">{vt.name}</p>
                                  <p className="text-xs text-muted-foreground">
                                    Default category • Always active
                                  </p>
                                </div>
                              </div>
                              <Badge className="bg-green-500/10 text-green-600 border-green-500/30">Default</Badge>
                            </div>
                          ))}
                        </div>
                      )}

                      {enabledTypes.length === 0 && defaultTypes.length === 0 ? (
                        <div className="text-center py-8 text-muted-foreground">
                          <Truck className="h-12 w-12 mx-auto mb-3 opacity-30" />
                          <p>No categories assigned to this driver</p>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {enabledTypes.map((vt) => (
                            <div 
                              key={vt.id}
                              className="flex items-center justify-between p-3 border rounded-lg border-primary/50 bg-primary/5"
                            >
                              <div className="flex items-center gap-3">
                                <div className="h-10 w-10 rounded-lg flex items-center justify-center bg-primary/10 text-primary">
                                  <Truck className="h-5 w-5" />
                                </div>
                                <div>
                                  <p className="font-medium">{vt.name}</p>
                                  <p className="text-xs text-muted-foreground">
                                    {vt.capacity} passengers • {vt.categories?.join(', ') || 'Standard'}
                                  </p>
                                </div>
                              </div>
                              <div className="flex items-center gap-3">
                                <Switch
                                  checked={true}
                                  onCheckedChange={() => toggleDriverCategory(vt.id, true)}
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {disabledTypes.length > 0 && (
                        <>
                          <Button 
                            variant="outline" 
                            size="sm" 
                            onClick={() => setShowManageCategories(!showManageCategories)}
                            className="w-full"
                          >
                            {showManageCategories ? 'Hide available categories' : `Add categories (${disabledTypes.length} available)`}
                          </Button>

                          {showManageCategories && (
                            <div className="space-y-2">
                              {disabledTypes.map((vt) => (
                                <div 
                                  key={vt.id}
                                  className="flex items-center justify-between p-3 border rounded-lg"
                                >
                                  <div className="flex items-center gap-3">
                                    <div className="h-10 w-10 rounded-lg flex items-center justify-center bg-muted text-muted-foreground">
                                      <Truck className="h-5 w-5" />
                                    </div>
                                    <div>
                                      <p className="font-medium">{vt.name}</p>
                                      <p className="text-xs text-muted-foreground">
                                        {vt.capacity} passengers • {vt.categories?.join(', ') || 'Standard'}
                                      </p>
                                    </div>
                                  </div>
                                  <Switch
                                    checked={false}
                                    onCheckedChange={() => toggleDriverCategory(vt.id, false)}
                                  />
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      )}

                      {vehicleTypes.length === 0 && (
                        <div className="text-center py-8 text-muted-foreground">
                          <Truck className="h-12 w-12 mx-auto mb-3 opacity-30" />
                          <p>No vehicle types configured</p>
                        </div>
                      )}
                    </>
                  );
                })()}
              </TabsContent>

              {/* Preferences Tab */}
              <TabsContent value="preferences" className="space-y-4">
                <div className="flex items-center justify-between p-4 border rounded-lg">
                  <div className="flex items-center gap-3">
                    <div className="h-10 w-10 rounded-lg bg-yellow-500/10 flex items-center justify-center">
                      <PawPrint className="h-5 w-5 text-yellow-600" />
                    </div>
                    <div>
                      <p className="font-medium">Pet Friendly</p>
                      <p className="text-xs text-muted-foreground">
                        Accept rides with pets. This affects trip matching for pet-friendly requests.
                      </p>
                    </div>
                  </div>
                  <Switch
                    checked={isPetFriendly}
                    onCheckedChange={updatePetFriendly}
                  />
                </div>

                <div className="p-4 border rounded-lg bg-muted/30">
                  <div className="flex items-center gap-2 mb-2">
                    <Shield className="h-4 w-4 text-muted-foreground" />
                    <p className="text-sm font-medium">Coming Soon</p>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Additional driver preferences (wheelchair accessible, child seat, luggage capacity) 
                    will be available in a future update.
                  </p>
                </div>
              </TabsContent>
            </Tabs>
          </div>
        </DialogContent>
      </Dialog>

      <AdminVehicleReasonDialog
        open={Boolean(vehicleReasonAction)}
        title={
          vehicleReasonAction?.kind === 'suspend'
            ? 'Suspend vehicle?'
            : vehicleReasonAction?.kind === 'set_active'
              ? 'Set Active trip vehicle?'
              : vehicleReasonAction?.kind === 'archive'
                ? 'Remove vehicle?'
                : 'Return shared vehicle to fleet?'
        }
        description={
          vehicleReasonAction?.kind === 'suspend'
            ? 'Marks the vehicle suspended under repair and clears Active. Documents stay on this vehicle.'
            : vehicleReasonAction?.kind === 'set_active'
              ? 'Makes this the driver’s Active trip vehicle. Documents are not moved or overwritten.'
              : vehicleReasonAction?.kind === 'archive'
                ? 'Removes this vehicle from the current list by archiving it. Documents and audit history stay on the vehicle and can be used if it is reinstated.'
                : 'Ends the shared assignment. Driver-private documents stay private.'
        }
        confirmLabel={
          vehicleReasonAction?.kind === 'suspend'
            ? 'Suspend'
            : vehicleReasonAction?.kind === 'set_active'
              ? 'Set Active'
              : vehicleReasonAction?.kind === 'archive'
                ? 'Remove vehicle'
                : 'Return to fleet'
        }
        destructive={
          vehicleReasonAction?.kind === 'archive' || vehicleReasonAction?.kind === 'suspend'
        }
        busy={vehicleReasonBusy}
        onClose={() => {
          if (!vehicleReasonBusy) setVehicleReasonAction(null);
        }}
        onConfirm={(reason) => {
          if (!vehicleReasonAction) return;
          setVehicleReasonBusy(true);
          const run =
            vehicleReasonAction.kind === 'suspend'
              ? adminSuspendDriverVehicle(vehicleReasonAction.vehicle.id, reason)
              : vehicleReasonAction.kind === 'set_active'
                ? adminSetTripActiveVehicle(vehicleReasonAction.vehicle.id, reason)
                : vehicleReasonAction.kind === 'archive'
                  ? adminArchiveDriverVehicle(vehicleReasonAction.vehicle.id, reason)
                  : adminReturnSharedVehicleAssignment(
                      vehicleReasonAction.assignmentId ?? '',
                      reason,
                    );
          void run
            .then((result) => {
              if (!result.ok) {
                toast.error(result.message);
                return;
              }
              const v = vehicleReasonAction.vehicle;
              if (vehicleReasonAction.kind === 'suspend') {
                onVehicleUpdate({
                  ...v,
                  operational_status: 'suspended_under_repair',
                  is_trip_active: false,
                });
                toast.success('Vehicle suspended');
              } else if (vehicleReasonAction.kind === 'set_active') {
                vehicles.forEach((other) => {
                  if (other.id !== v.id && other.is_trip_active) {
                    onVehicleUpdate({ ...other, is_trip_active: false });
                  }
                });
                onVehicleUpdate({
                  ...v,
                  is_trip_active: true,
                  operational_status: 'active',
                });
                toast.success('Active vehicle updated');
              } else if (vehicleReasonAction.kind === 'archive') {
                if (v.is_primary) {
                  vehicles.forEach((other) => {
                    if (
                      other.driver_id === v.driver_id &&
                      other.id !== v.id &&
                      other.is_trip_active
                    ) {
                      onVehicleUpdate({ ...other, is_primary: true });
                    }
                  });
                }
                onVehicleUpdate({
                  ...v,
                  operational_status: 'archived',
                  is_trip_active: false,
                  is_primary: false,
                });
                toast.success('Vehicle removed from the current list. Documents and history kept.');
              } else {
                onVehicleUpdate({
                  ...v,
                  operational_status: 'available_in_fleet',
                  is_trip_active: false,
                  is_primary: false,
                });
                toast.success('Shared vehicle returned to fleet');
                void adminListOpenVehicleAssignments(driver.id).then(setOpenAssignments);
              }
              setVehicleReasonAction(null);
            })
            .finally(() => setVehicleReasonBusy(false));
        }}
      />

      {/* Vehicle Rejection Dialog */}
      <AlertDialog open={!!rejectVehicleId} onOpenChange={(open) => !open && setRejectVehicleId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reject Vehicle</AlertDialogTitle>
            <AlertDialogDescription>
              Please provide a reason for rejecting this vehicle. This will be visible to the driver.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="py-4">
            <Label htmlFor="rejection_reason">Rejection Reason</Label>
            <Textarea
              id="rejection_reason"
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value)}
              placeholder="e.g., Vehicle does not meet minimum age requirements, Insurance expired..."
              className="mt-2"
              rows={3}
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isRejecting}>Cancel</AlertDialogCancel>
            <AlertDialogAction 
              onClick={rejectVehicle}
              disabled={isRejecting || !rejectionReason.trim()}
              className="bg-destructive hover:bg-destructive/90"
            >
              {isRejecting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Reject Vehicle
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {driver && (
        <>
          <DocumentReviewDialog
            open={Boolean(docReviewTarget)}
            onOpenChange={(next) => { if (!next) setDocReviewTarget(null); }}
            document={docReviewTarget?.doc ?? null}
            decision={docReviewTarget?.decision ?? null}
            driverName={`${driver.first_name} ${driver.last_name}`.trim()}
            pageSlug="drivers"
            onReviewed={refreshDriverDocuments}
          />
          <AdminAddDriverDocumentsDialog
            open={isAddDocumentsOpen}
            onOpenChange={setIsAddDocumentsOpen}
            driver={driver}
            canUpload={canAddDocuments}
            onSubmitted={refreshDriverDocuments}
          />
          <Dialog
            open={Boolean(metaTarget)}
            onOpenChange={(next) => {
              if (!next) setMetaTarget(null);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Edit document metadata</DialogTitle>
                <DialogDescription>
                  Update the expiry date and notes. The file, earlier versions, and the audit record stay in place.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="driver-doc-meta-expiry">Expiry date</Label>
                  <Input
                    id="driver-doc-meta-expiry"
                    type="date"
                    value={metaExpiry}
                    onChange={(event) => setMetaExpiry(event.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="driver-doc-meta-notes">Notes</Label>
                  <Textarea
                    id="driver-doc-meta-notes"
                    value={metaNotes}
                    onChange={(event) => setMetaNotes(event.target.value)}
                    rows={3}
                  />
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setMetaTarget(null)} disabled={metaBusy}>
                  Cancel
                </Button>
                <Button
                  disabled={metaBusy || !metaTarget}
                  onClick={() => {
                    if (!metaTarget) return;
                    setMetaBusy(true);
                    void adminPageMutate('drivers', 'documents', 'update', {
                      id: metaTarget.id,
                      patch: {
                        expiry_date: metaExpiry.trim() || null,
                        notes: metaNotes.trim() || null,
                      },
                    })
                      .then(() => {
                        toast.success('Document metadata updated');
                        setMetaTarget(null);
                        refreshDriverDocuments();
                      })
                      .catch((err: Error) => toast.error(err.message || 'Update failed'))
                      .finally(() => setMetaBusy(false));
                  }}
                >
                  {metaBusy ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                  Save
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <Dialog
            open={Boolean(ambiguityTarget)}
            onOpenChange={(next) => {
              if (!next) {
                setAmbiguityTarget(null);
                setAmbiguityVehicles([]);
                setAmbiguityVehicleId('');
              }
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Resolve vehicle document link</DialogTitle>
                <DialogDescription>
                  This document could not be associated automatically. Choose the vehicle it belongs to.
                  Confirm only when the registration is certain.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <Label>Vehicle</Label>
                <Select value={ambiguityVehicleId} onValueChange={setAmbiguityVehicleId}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select vehicle" />
                  </SelectTrigger>
                  <SelectContent>
                    {ambiguityVehicles.map((vehicle) => (
                      <SelectItem key={vehicle.id} value={vehicle.id}>
                        {vehicle.license_plate || '—'} · {[vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ')}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setAmbiguityTarget(null)}
                  disabled={ambiguityBusy}
                >
                  Cancel
                </Button>
                <Button
                  disabled={ambiguityBusy || !ambiguityTarget || !ambiguityVehicleId}
                  onClick={() => {
                    if (!ambiguityTarget) return;
                    setAmbiguityBusy(true);
                    void adminResolveDocumentVehicleLink(ambiguityTarget.id, ambiguityVehicleId)
                      .then((result) => {
                        if (result.ok) {
                          toast.success('Vehicle link resolved');
                          setAmbiguityTarget(null);
                          refreshDriverDocuments();
                          return;
                        }
                        toast.error(
                          'message' in result ? result.message : 'Could not resolve the vehicle link',
                        );
                      })
                      .finally(() => setAmbiguityBusy(false));
                  }}
                >
                  {ambiguityBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Confirm link'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}
    </>
  );
}

