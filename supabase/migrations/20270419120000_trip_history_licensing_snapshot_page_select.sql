-- Trip History list reads the journey's preserved registration and licensing council.
-- Snapshot columns already exist; this only allowlists them on admin_page_select.
-- Does not rewrite booking rows or recreate retention tables.

CREATE OR REPLACE FUNCTION public._admin_page_columns(p_table text)
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'extensions'
AS $function$
  SELECT CASE lower(p_table)
    WHEN 'trips' THEN ARRAY[
      'id','trip_code','trip_number','status','financial_outcome','passenger_id','passenger_name',
      'passenger_phone','pickup_address','pickup_latitude','pickup_longitude','dropoff_address',
      'dropoff_latitude','dropoff_longitude','estimated_fare','fare','gross_fare_pence',
      'commission_pence','driver_net_pence','final_fare_pence','final_customer_fare_pence',
      'capture_amount_pence','commissionable_fare_pence','no_show_charge_pence',
      'locked_base_fare_pence','accepted_preset_offer_fare_pence','accepted_driver_offer_fare_pence',
      'customer_modification_charge_pence','destination_change_adjustment_pence',
      'modification_delta_pence','modification_status','modified_dropoff_address',
      'offer_discount_pence','voucher_discount_pence','discount_pence','applied_offer_code',
      'provider_fee_pence','onecab_net_pence','payment_status','payment_method','payment_provider',
      'provider_order_id','provider_payment_id','currency_code','estimated_distance_km',
      'estimated_duration_minutes','refund_amount_pence','refunded_at','total_stops','stops',
      'created_at','started_at','completed_at','cancelled_at','cancellation_reason',
      'surge_multiplier','driver_id','previous_driver_id','driver_location_lat','driver_location_lng',
      'stacked_trip_id','corporate_account_id','region_id','service_area_id','financial_model',
      'cancellation_fee_pence','pricing_mode','fare_locked','vehicle_type_id','vehicle_type',
      'fare_engine_config_id','waiting_charge_pence','pickup_waiting_charge_pence',
      'stop_waiting_charge_pence','total_waiting_charge_pence','stop_charge_total_pence',
      'waiting_minutes','fare_breakdown','tip_pence','tip_amount_pence','airport_charge_pence',
      'other_pass_through_charges_pence','accepted_commission_percent','driver_tier_commission_percent',
      'commission_pct','estimated_total_pence','fare_snapshot_json','arrival_cancellation_applied',
      'arrival_cancellation_fee','is_scheduled','scheduled_status','searching_expires_at',
      'invoice_no','invoice_pdf_url','invoice_generated_at','invoice_email_sent',
      'invoice_email_sent_at','invoice_email_status','invoice_email_error','invoice_pdf_error',
      'invoice_total_paid_pence','invoice_regenerated_at','invoice_payment_classification',
      'invoice_paid_pence','invoice_outstanding_pence','invoice_delivery_eligible',
      'trip_history_event_at','missed_cancelled_event_at',
      'scheduled_at','scheduled_broadcast_at','scheduled_accepted_at','scheduled_convert_at',
      'confirmed_driver_id','pending_release_kind','pending_release_at','pending_release_driver_id',
      'dispatch_mode','special_instructions','payment_type','job_type','trip_type','booking_source',
      'arrived_at','pickup_waiting_started_at','cancelled_by','cancelled_by_role','cancel_reason',
      'cancellation_note','late_cancel_fee_pence','arrival_cancellation_applied_at',
      'arrival_cancellation_reason','authorised_amount_pence','discount_source',
      'dispatch_status','broadcast_enabled','current_broadcast_round','updated_at',
      'commission_wallet_enabled',
      'vehicle_registration_snapshot','licensing_council_snapshot','licensing_council_verified'
    ]
    WHEN 'drivers' THEN ARRAY[
      'id','driver_code','user_id','first_name','last_name','email','phone','is_online',
      'approval_status','driver_status','deleted_at','rating','total_trips','profile_photo_url',
      'created_at','updated_at','region_id','residential_address','postcode','city','country',
      'country_code','service_area_id','is_pet_friendly','documents_approved','category_id',
      'current_trip_id','onboarding_complete','current_lat','current_lng','heading',
      'last_location_updated_at','last_seen_at','payouts_enabled','payout_operational_paused',
      'charges_enabled','email_verified','phone_verified','terms_accepted_at','terms_version'
    ]
    WHEN 'customers' THEN ARRAY[
      'id','user_id','customer_code','first_name','last_name','phone','created_at','updated_at',
      'rider_status','email_verified','phone_verified','identity_verified_at','identity_provider',
      'name_edit_locked','name_unlocked_at','deleted_at','default_payment_method','wallet_balance'
    ]
    WHEN 'documents' THEN ARRAY[
      'id','driver_id','document_type','document_type_id','document_name','file_url','status',
      'expiry_date','notes','rejection_reason','reviewed_at','reviewed_by','created_at','updated_at',
      'is_current','superseded_by','last_reminded_at','reminder_sent_days','submission_idempotency_key',
      'upload_source','uploaded_by','admin_staff_id','uploaded_at',
      'vehicle_id','ambiguity_review_required'
    ]
    WHEN 'vehicles' THEN ARRAY[
      'id','driver_id','make','model','year','license_plate','color','approval_status','is_primary',
      'capacity','vehicle_type_id','rejection_reason','created_at','updated_at','is_enabled',
      'operational_status','is_trip_active','fleet_shared','suspended_reason','ambiguity_review_required'
    ]
    WHEN 'driver_service_areas' THEN ARRAY[
      'id','driver_id','service_area_id','created_at'
    ]
    WHEN 'fare_pricing_settings' THEN ARRAY[
      'id','service_area_id','vehicle_type_id','pricing_mode','currency_code',
      'base_fare_pence','per_km_rate_pence','per_min_rate_pence','booking_fee_pence',
      'minimum_fare_pence','free_waiting_minutes','waiting_per_minute_pence',
      'extra_stop_flat_fee_pence','recalculate_on_waiting','recalculate_on_stop_added',
      'recalculate_on_dropoff_changed','enable_surge','surge_multiplier_default',
      'peak_hour_multiplier','zone_multiplier','traffic_multiplier','demand_supply_multiplier',
      'distance_pricing_bands','cancellation_grace_period_minutes','cancellation_fee_pence',
      'cancellation_apply_after_arrival_only','late_cancel_enabled','late_cancel_threshold_minutes',
      'late_cancel_fee_pence','late_cancel_airport_protection_enabled',
      'late_cancel_airport_fare_threshold_pence','late_cancel_airport_fee_type',
      'late_cancel_airport_fee_percentage','late_cancel_airport_protection_trigger',
      'no_show_wait_time_minutes','no_show_fee_pence','no_show_apply_after_arrival_only',
      'arrival_cancellation_enabled','arrival_cancellation_fee_pence',
      'arrival_cancellation_apply_after_free_waiting_expired',
      'arrival_cancellation_after_arrival_only',
      'stop_waiting_grace_period_minutes','stop_waiting_rate_pence_per_minute',
      'created_at','updated_at'
    ]
    WHEN 'corporate_fare_rules' THEN ARRAY[
      'id','name','description','corporate_account_id','rule_type','discount_percentage',
      'fixed_rate','fare_cap','applies_to_vehicle_types','applies_to_regions',
      'time_restrictions','booking_restrictions','priority','is_active',
      'valid_from','valid_until','created_at','updated_at'
    ]
    WHEN 'document_types' THEN ARRAY[
      'id','name','slug','description','is_required','has_expiry','show_in_driver_app',
      'reminder_days_before_expiry','display_order','is_active','created_at','updated_at'
    ]
    WHEN 'service_area_document_rules' THEN ARRAY[
      'id','service_area_id','doc_type_id','display_in_driver_app','mandatory',
      'expiry_required','sort_order','is_active','created_at','updated_at'
    ]
    WHEN 'stop_waiting_settings' THEN ARRAY[
      'id','service_area_id','stop_radius_enabled','stop_radius_meters',
      'stop_waiting_grace_period_seconds','stop_waiting_charge_interval_seconds',
      'stop_waiting_rate_pence_per_minute','stop_waiting_max_minutes','created_at','updated_at'
    ]
    WHEN 'dispatch_settings' THEN ARRAY[
      'id','service_area_id','enable_stop_waiting_charge','stop_radius_enabled','stop_radius_meters',
      'stop_waiting_charge_interval_seconds','stop_waiting_grace_period_seconds',
      'stop_waiting_rate_pence_per_minute','stop_waiting_max_minutes',
      'max_driver_find_time_minutes','stacked_rides_enabled',
      'wave1_offer_expiry_seconds','wave2_offer_expiry_seconds','wave3_offer_expiry_seconds',
      'wave1_size','wave2_size','wave3_size','distance_penalty_per_km',
      'waiting_bonus_per_minute','max_waiting_bonus_minutes','fairness_idle_minutes',
      'fairness_boost_score','search_radius_start_km','search_radius_expand_km',
      'search_radius_max_km','updated_at','created_at'
    ]
    WHEN 'service_area_cancellation_fees' THEN ARRAY[
      'id','service_area_id','free_cancellation_window_minutes','cancellation_fee',
      'no_show_fee','currency_code','created_at','updated_at'
    ]
    WHEN 'service_area_vehicle_pricing' THEN ARRAY[
      'id','service_area_id','vehicle_type_id','is_enabled','base_fare','minimum_fare',
      'currency_code','per_km_rate_pence','per_min_rate_pence','airport_charge_pence',
      'created_at','updated_at'
    ]
    ELSE ARRAY[]::text[]
  END;
$function$;
