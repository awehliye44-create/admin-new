import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AdminLayout } from '@/components/layout/AdminLayout';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { supabase } from '@/integrations/supabase/client';
import { adminPageSelect, adminServiceAreasLookup } from '@/lib/adminPageGatedData';
import { 
  ArrowLeft, 
  Save, 
  Loader2, 
  Car, 
  Banknote,
  Phone,
  Globe,
  Calculator,
  Gift,
  Crown,
  ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import { ServiceAreaPaymentConfig } from '@/components/payment/ServiceAreaPaymentConfig';
import { ServiceAreaPaymentGatewayConfig } from '@/components/payment/ServiceAreaPaymentGatewayConfig';
import { ServiceAreaMobileWalletMethodsConfig } from '@/components/payment/ServiceAreaMobileWalletMethodsConfig';
import { ServiceAreaDriverWalletConfig } from '@/components/finance/ServiceAreaDriverWalletConfig';
import { ServiceAreaCommissionWalletConfig } from '@/components/finance/ServiceAreaCommissionWalletConfig';
import { PreauthBufferConfig } from '@/components/payment/PreauthBufferConfig';
import { getCurrencySymbol } from '@/lib/regionSettings';
import { PresetOffersConfig } from '@/components/pricing/PresetOffersConfig';
import { FareEngineConfig } from '@/components/pricing/FareEngineConfig';
import { ServiceAreaTripsTab } from '@/components/payment/ServiceAreaTripsTab';
import { VehicleTypePricingRow } from '@/components/pricing/VehicleTypePricingRow';
import { ServiceAreaDriverTiersConfig } from '@/components/pricing/ServiceAreaDriverTiersConfig';
import { ServiceAreaCommunicationConfig } from '@/components/communication/ServiceAreaCommunicationConfig';
import { ServiceAreaCustomerIdentityConfig } from '@/components/identity/ServiceAreaCustomerIdentityConfig';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  scheduledFeePenceToPoundsInput,
  validateScheduledBookingFeeAdmin,
} from '@/lib/scheduledBookingFeeAdmin';

interface VehicleType {
  id: string;
  name: string;
  slug: string;
  capacity: number;
  features: string[];
  is_active: boolean;
}

interface VehiclePricingAssignment {
  id?: string;
  vehicle_type_id: string;
  is_enabled: boolean;
}

interface ServiceArea {
  id: string;
  name: string;
  region_id: string;
  is_active: boolean;
  tips_enabled: boolean;
  early_cashout_enabled: boolean;
  scheduled_booking_fee_enabled?: boolean;
  scheduled_booking_fee_pence?: number;
  region?: { 
    name: string;
    currency_code: string;
    distance_unit: string;
  };
}

export default function ServiceAreaPricing() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const serviceAreaIdFromParams = searchParams.get('id');

  const [serviceAreas, setServiceAreas] = useState<ServiceArea[]>([]);
  const [selectedServiceAreaId, setSelectedServiceAreaId] = useState<string>(serviceAreaIdFromParams || '');



  // Vehicle pricing assignments (SSOT: service_area_vehicle_pricing)
  // Only used here to compute the "assigned" badge count; the row component owns its own state.
  const [allVehicleTypes, setAllVehicleTypes] = useState<VehicleType[]>([]);
  const [pricingAssignments, setPricingAssignments] = useState<Record<string, VehiclePricingAssignment>>({});
  const [vehicleTypesLoading, setVehicleTypesLoading] = useState(false);

  
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);
  const [customerPaymentGateway, setCustomerPaymentGateway] = useState<string | null>(null);
  const [scheduledFeeEnabled, setScheduledFeeEnabled] = useState(false);
  const [scheduledFeePoundsText, setScheduledFeePoundsText] = useState('0.00');

  const selectedServiceArea = serviceAreas.find(sa => sa.id === selectedServiceAreaId);
  // Region is the SINGLE SOURCE OF TRUTH for currency — never read from service_area
  const regionCurrency = selectedServiceArea?.region?.currency_code || '';

  useEffect(() => {
    fetchInitialData();
  }, []);

  useEffect(() => {
    if (selectedServiceAreaId) {
      fetchPricingData(selectedServiceAreaId);
      fetchPricingAssignments(selectedServiceAreaId);
    }
  }, [selectedServiceAreaId]);

  const fetchInitialData = async (isBackground = false) => {
    try {
      if (!isBackground) setIsLoading(true);
      const [areasPage, vtRes] = await Promise.all([
        adminServiceAreasLookup('service-area-pricing', {}),
        supabase
          .from('vehicle_types')
          .select('id, name, slug, capacity, features, is_active')
          .order('display_order'),
      ]);

      if (vtRes.error) throw vtRes.error;

      const areasData = (areasPage.rows || []) as unknown as ServiceArea[];
      setServiceAreas(areasData);
      setAllVehicleTypes(vtRes.data || []);

      if (serviceAreaIdFromParams && areasData.some(sa => sa.id === serviceAreaIdFromParams)) {
        setSelectedServiceAreaId(serviceAreaIdFromParams);
      } else if (areasData.length > 0) {
        setSelectedServiceAreaId(areasData[0].id);
      }
    } catch (err) {
      console.error('Error fetching data:', err);
      toast.error('Failed to load data');
    } finally {
      setIsLoading(false);
    }
  };

  const fetchPricingData = async (serviceAreaId: string) => {
    setHasChanges(false);
    try {
      const { data, error } = await supabase
        .from('service_areas')
        .select('scheduled_booking_fee_enabled, scheduled_booking_fee_pence')
        .eq('id', serviceAreaId)
        .maybeSingle();
      if (error) throw error;
      const enabled = data?.scheduled_booking_fee_enabled === true;
      const pence = Math.max(0, Math.round(Number(data?.scheduled_booking_fee_pence) || 0));
      setScheduledFeeEnabled(enabled);
      setScheduledFeePoundsText(scheduledFeePenceToPoundsInput(pence));
      setServiceAreas((prev) =>
        prev.map((sa) =>
          sa.id === serviceAreaId
            ? {
                ...sa,
                scheduled_booking_fee_enabled: enabled,
                scheduled_booking_fee_pence: pence,
              }
            : sa,
        ),
      );
    } catch (err) {
      console.error('Error fetching scheduled booking fee:', err);
      setScheduledFeeEnabled(false);
      setScheduledFeePoundsText('0.00');
    }
  };

  // SSOT: Read vehicle assignments from service_area_vehicle_pricing
  const fetchPricingAssignments = async (serviceAreaId: string) => {
    try {
      setVehicleTypesLoading(true);
      const { rows } = await adminPageSelect<{
        id: string;
        vehicle_type_id: string;
        is_enabled: boolean;
      }>('service-area-pricing', 'service_area_vehicle_pricing', {
        columns: ['id', 'vehicle_type_id', 'is_enabled'],
        filters: [{ op: 'eq', col: 'service_area_id', val: serviceAreaId }],
        limit: 500,
      });

      const map: Record<string, VehiclePricingAssignment> = {};
      rows.forEach((row) => {
        map[row.vehicle_type_id] = {
          id: row.id,
          vehicle_type_id: row.vehicle_type_id,
          is_enabled: row.is_enabled,
        };
      });
      setPricingAssignments(map);
    } catch (err) {
      console.error('Error fetching pricing assignments:', err);
    } finally {
      setVehicleTypesLoading(false);
    }
  };

  // Per-vehicle toggle + pricing is owned by <VehicleTypePricingRow />.


  const updateTipsEnabled = (enabled: boolean) => {
    setServiceAreas(prev => prev.map(sa =>
      sa.id === selectedServiceAreaId
        ? { ...sa, tips_enabled: enabled }
        : sa
    ));
    setHasChanges(true);
  };

  const updateEarlyCashoutEnabled = (enabled: boolean) => {
    // Optimistic UI — authoritative persist is persistEarlyCashoutEnabled.
    setServiceAreas(prev => prev.map(sa =>
      sa.id === selectedServiceAreaId
        ? { ...sa, early_cashout_enabled: enabled }
        : sa
    ));
    void persistEarlyCashoutEnabled(enabled);
  };

  /**
   * Persist Driver Withdrawals immediately (same column as Payout Ledger panel).
   * Must check PostgREST error AND returned row — RLS can yield 0 rows with no thrown error.
   */
  const persistEarlyCashoutEnabled = async (enabled: boolean) => {
    if (!selectedServiceAreaId) return;
    const serviceAreaId = selectedServiceAreaId;
    const { data, error } = await supabase
      .from('service_areas')
      .update({ early_cashout_enabled: enabled })
      .eq('id', serviceAreaId)
      .select('id, early_cashout_enabled')
      .maybeSingle();

    if (error) {
      console.error('early_cashout_enabled persist failed', error);
      setServiceAreas(prev => prev.map(sa =>
        sa.id === serviceAreaId
          ? { ...sa, early_cashout_enabled: !enabled }
          : sa
      ));
      toast.error(error.message || 'Failed to update Driver Withdrawals');
      return;
    }
    if (!data) {
      setServiceAreas(prev => prev.map(sa =>
        sa.id === serviceAreaId
          ? { ...sa, early_cashout_enabled: !enabled }
          : sa
      ));
      toast.error(
        'Driver Withdrawals update did not persist (no row returned). Check admin role / RLS.',
      );
      return;
    }
    setServiceAreas(prev => prev.map(sa =>
      sa.id === serviceAreaId
        ? { ...sa, early_cashout_enabled: data.early_cashout_enabled === true }
        : sa
    ));
    toast.success(
      data.early_cashout_enabled
        ? 'Driver Withdrawals enabled for this service area'
        : 'Driver Withdrawals disabled for this service area',
    );
  };

  const handleSave = async () => {
    if (!selectedServiceAreaId) return;

    const feeCheck = validateScheduledBookingFeeAdmin({
      enabled: scheduledFeeEnabled,
      poundsText: scheduledFeePoundsText,
    });
    if (feeCheck.ok === false) {
      toast.error(feeCheck.error);
      return;
    }

    setIsSaving(true);
    try {
      if (selectedServiceArea) {
        const { data, error } = await supabase
          .from('service_areas')
          .update({
            tips_enabled: selectedServiceArea.tips_enabled,
            early_cashout_enabled: selectedServiceArea.early_cashout_enabled ?? false,
            scheduled_booking_fee_enabled: feeCheck.enabled,
            scheduled_booking_fee_pence: feeCheck.pence,
          })
          .eq('id', selectedServiceAreaId)
          .select(
            'id, tips_enabled, early_cashout_enabled, scheduled_booking_fee_enabled, scheduled_booking_fee_pence',
          )
          .maybeSingle();

        if (error) throw error;
        if (!data) {
          throw new Error(
            'Service area save did not persist (no row returned). Check admin role / RLS.',
          );
        }
        setScheduledFeeEnabled(data.scheduled_booking_fee_enabled === true);
        setScheduledFeePoundsText(
          scheduledFeePenceToPoundsInput(
            Math.max(0, Math.round(Number(data.scheduled_booking_fee_pence) || 0)),
          ),
        );
        setServiceAreas(prev => prev.map(sa =>
          sa.id === selectedServiceAreaId
            ? {
                ...sa,
                tips_enabled: data.tips_enabled === true,
                early_cashout_enabled: data.early_cashout_enabled === true,
                scheduled_booking_fee_enabled: data.scheduled_booking_fee_enabled === true,
                scheduled_booking_fee_pence: Math.max(
                  0,
                  Math.round(Number(data.scheduled_booking_fee_pence) || 0),
                ),
              }
            : sa
        ));
      }

      toast.success('Service area pricing saved successfully');
      setHasChanges(false);
    } catch (err: any) {
      console.error('Error saving:', err);
      toast.error(err.message || 'Failed to save pricing');
    } finally {
      setIsSaving(false);
    }
  };

  if (isLoading) {
    return (
      <AdminLayout title="Services" description="Loading...">
        <div className="flex items-center justify-center py-20">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      </AdminLayout>
    );
  }

  const assignedCount = Object.values(pricingAssignments).filter(a => a.is_enabled).length;

  return (
    <AdminLayout 
      title="Services" 
      description="Service Areas › Pricing & Fares"
    >
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-4">
          <p className="text-sm text-muted-foreground">
            Configure pricing for each service area. <strong>Fare Engine</strong> is the single source of truth for all fare calculations.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground">Service Area:</span>
            <Select value={selectedServiceAreaId} onValueChange={setSelectedServiceAreaId}>
              <SelectTrigger className="w-[200px]">
                <Globe className="h-4 w-4 mr-2" />
                <SelectValue placeholder="Select service area" />
              </SelectTrigger>
              <SelectContent>
                {serviceAreas.map(area => (
                  <SelectItem key={area.id} value={area.id}>
                    {area.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button variant="outline" onClick={() => navigate('/services')}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back to Services
          </Button>
          <Button onClick={handleSave} disabled={isSaving || !hasChanges}>
            {isSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
            Save Service Area
          </Button>
        </div>
      </div>

      {/* Fare Engine Authority Banner */}
      <div className="mb-6 flex items-start gap-3 rounded-lg border border-primary/30 bg-primary/5 p-4">
        <Calculator className="h-5 w-5 text-primary mt-0.5 shrink-0" />
        <div>
          <p className="font-semibold text-sm text-foreground">Fare Engine is the single source of truth</p>
          <p className="text-sm text-muted-foreground mt-1">
            All fare calculations — for the Customer App, Driver App, Corporate Portal, and Admin Panel — are powered exclusively by the Fare Engine.
            Vehicle Types define metadata only (name, icon, capacity, features) and do not control pricing.
            <strong className="text-foreground"> Currency ({getCurrencySymbol(regionCurrency)} {regionCurrency}) and distance units are inherited from the parent Region.</strong>
          </p>
        </div>
      </div>

      {/* Main Tabs */}
      <Tabs defaultValue="fare-engine" className="space-y-6">
        <TabsList>
          <TabsTrigger value="fare-engine" className="flex items-center gap-2">
            <Calculator className="h-4 w-4" />
            Fare Engine
            <Badge variant="default" className="ml-1 text-[10px] px-1.5 py-0">PRIMARY</Badge>
          </TabsTrigger>
          <TabsTrigger value="vehicle-types" className="flex items-center gap-2">
            <Car className="h-4 w-4" />
            Vehicle Types
            {assignedCount > 0 && (
              <Badge variant="secondary" className="ml-1 text-[10px] px-1.5 py-0">{assignedCount}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="driver-tiers" className="flex items-center gap-2">
            <Crown className="h-4 w-4" />
            Driver Tiers
          </TabsTrigger>
          <TabsTrigger value="offers" className="flex items-center gap-2">
            <Banknote className="h-4 w-4" />
            Offers & Payment
          </TabsTrigger>
          <TabsTrigger value="communication" className="flex items-center gap-2">
            <Phone className="h-4 w-4" />
            Communication (SSOT)
          </TabsTrigger>
          <TabsTrigger value="customer-identity" className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4" />
            Customer ID
          </TabsTrigger>
          <TabsTrigger value="trips" className="flex items-center gap-2">
            <Banknote className="h-4 w-4" />
            Trips & Payments
          </TabsTrigger>
        </TabsList>

        {/* Fare Engine Tab (PRIMARY) */}
        <TabsContent value="fare-engine">
          {selectedServiceAreaId && (
            <div className="space-y-6">
              <Card>
                <CardContent className="p-6 space-y-4">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <h3 className="text-lg font-semibold">Scheduled booking fee</h3>
                      <p className="text-sm text-muted-foreground mt-1">
                        Fixed platform fee added once on Book Schedule for this service area.
                        Book now is always £0. Default is off — leave disabled until Customer
                        builds can show the fee line before confirm.
                      </p>
                    </div>
                    <Switch
                      checked={scheduledFeeEnabled}
                      onCheckedChange={(enabled) => {
                        setScheduledFeeEnabled(enabled);
                        setHasChanges(true);
                      }}
                      aria-label="Scheduled booking fee enabled"
                    />
                  </div>
                  <div className="max-w-xs space-y-2">
                    <Label htmlFor="scheduled-booking-fee-amount">
                      Fee amount ({getCurrencySymbol(regionCurrency)} {regionCurrency || 'GBP'})
                    </Label>
                    <Input
                      id="scheduled-booking-fee-amount"
                      inputMode="decimal"
                      value={scheduledFeePoundsText}
                      disabled={!scheduledFeeEnabled}
                      onChange={(e) => {
                        setScheduledFeePoundsText(e.target.value);
                        setHasChanges(true);
                      }}
                      placeholder="0.00"
                    />
                    <p className="text-xs text-muted-foreground">
                      Stored as integer pence. ONECAB retains this fee — it is not driver earnings
                      or commission base.
                    </p>
                  </div>
                </CardContent>
              </Card>
              <FareEngineConfig
                serviceAreaId={selectedServiceAreaId}
                regionCurrencyCode={regionCurrency}
                regionDistanceUnit={selectedServiceArea?.region?.distance_unit}
              />
            </div>
          )}
        </TabsContent>

        {/* Vehicle Types Tab */}
        <TabsContent value="vehicle-types">
          <Card>
            <CardContent className="p-6">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h3 className="text-lg font-semibold">Vehicle Types for this Service Area</h3>
                  <p className="text-sm text-muted-foreground mt-1">
                    Toggle vehicle types on/off for this service area. All pricing — base fare,
                    per-distance rates, distance bands, minimum fare, airport charge and driver offer
                    chips — is configured exclusively in the <strong>Fare Engine</strong> tab.
                  </p>
                </div>
              </div>

              {vehicleTypesLoading ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="h-6 w-6 animate-spin text-primary" />
                </div>
              ) : (
                <div className="space-y-3">
                  {allVehicleTypes.map(vt => (
                    <VehicleTypePricingRow
                      key={vt.id}
                      serviceAreaId={selectedServiceAreaId}
                      vehicleType={vt}
                      currencyCode={regionCurrency}
                      onChanged={() => fetchPricingAssignments(selectedServiceAreaId)}
                    />
                  ))}

                  {allVehicleTypes.length === 0 && (
                    <div className="text-center py-8 text-muted-foreground">
                      <Car className="h-8 w-8 mx-auto mb-2 opacity-50" />
                      <p>No vehicle types configured yet.</p>
                      <p className="text-sm">Go to Vehicle Types to create some first.</p>
                    </div>
                  )}
                </div>
              )}

              <div className="mt-4 pt-4 border-t">
                <p className="text-xs text-muted-foreground">
                  <strong>Note:</strong> Only assigned and active vehicle types will appear in the Customer and Driver apps for this service area.
                  All fare calculations are powered by the Fare Engine.
                </p>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Driver Tiers Tab */}
        <TabsContent value="driver-tiers" className="space-y-6">
          {selectedServiceAreaId && (
            <ServiceAreaDriverTiersConfig
              serviceAreaId={selectedServiceAreaId}
              serviceAreaName={selectedServiceArea?.name}
            />
          )}
        </TabsContent>

        {/* Offers & Payment Tab */}
        <TabsContent value="offers" className="space-y-6">
          <Card>
            <CardContent className="p-6">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 bg-primary/10 rounded-lg flex items-center justify-center">
                    <Gift className="h-5 w-5 text-primary" />
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold">Passenger tips</h3>
                    <p className="text-sm text-muted-foreground">
                      When enabled, card trips show a tip step after completion and defer fare capture for the 2-minute tip window.
                      When disabled, passengers rate only and fare captures immediately at trip end.
                    </p>
                  </div>
                </div>
                <Switch
                  checked={selectedServiceArea?.tips_enabled ?? false}
                  onCheckedChange={updateTipsEnabled}
                />
              </div>
            </CardContent>
          </Card>
          {selectedServiceAreaId && (
            <PresetOffersConfig
              serviceAreaId={selectedServiceAreaId}
              currencySymbol={getCurrencySymbol(regionCurrency)}
            />
          )}
          {selectedServiceAreaId && (
            <ServiceAreaDriverWalletConfig
              serviceAreaId={selectedServiceAreaId}
              enabled={selectedServiceArea?.early_cashout_enabled ?? false}
              onChange={updateEarlyCashoutEnabled}
              serviceAreaName={selectedServiceArea?.name}
              disabled={isSaving}
            />
          )}
          {selectedServiceAreaId && (
            <ServiceAreaCommissionWalletConfig
              serviceAreaId={selectedServiceAreaId}
              serviceAreaName={selectedServiceArea?.name}
              regionCurrency={regionCurrency}
            />
          )}
          {selectedServiceAreaId && (
            <ServiceAreaPaymentGatewayConfig
              serviceAreaId={selectedServiceAreaId}
              serviceAreaName={selectedServiceArea?.name}
              onCustomerGatewayChange={setCustomerPaymentGateway}
            />
          )}
          {selectedServiceAreaId && (
            <ServiceAreaPaymentConfig
              serviceAreaId={selectedServiceAreaId}
              serviceAreaName={selectedServiceArea?.name}
            />
          )}
          {selectedServiceAreaId && (
            <ServiceAreaMobileWalletMethodsConfig
              serviceAreaId={selectedServiceAreaId}
              serviceAreaName={selectedServiceArea?.name}
              customerPaymentGateway={customerPaymentGateway}
            />
          )}
          {selectedServiceAreaId && regionCurrency && (
            <PreauthBufferConfig
              serviceAreaId={selectedServiceAreaId}
              serviceAreaName={selectedServiceArea?.name}
              regionCurrencyCode={regionCurrency}
            />
          )}
        </TabsContent>

        <TabsContent value="communication">
          {selectedServiceAreaId && (
            <ServiceAreaCommunicationConfig
              serviceAreaId={selectedServiceAreaId}
              serviceAreaName={selectedServiceArea?.name}
              currencyCode={regionCurrency}
            />
          )}
        </TabsContent>

        <TabsContent value="customer-identity">
          {selectedServiceAreaId && (
            <ServiceAreaCustomerIdentityConfig
              serviceAreaId={selectedServiceAreaId}
              serviceAreaName={selectedServiceArea?.name}
            />
          )}
        </TabsContent>

        <TabsContent value="trips">
          {selectedServiceAreaId && (
            <ServiceAreaTripsTab serviceAreaId={selectedServiceAreaId} currencyCode={regionCurrency} />
          )}
        </TabsContent>
      </Tabs>
    </AdminLayout>
  );
}
