-- Behavioural tests execute the migrated RPC, not a rewritten model.
DO $$
DECLARE r jsonb; r2 jsonb; doc_id uuid; att_id uuid; old_path text;
BEGIN
 PERFORM public.test_reset();
 r := public.test_upload('first.pdf'); doc_id := (r->>'document_id')::uuid; att_id := (r->>'attachment_id')::uuid;
 PERFORM public.test_assert(r->>'success'='true' AND (SELECT count(*)=1 FROM documents WHERE is_current),'first upload creates exactly one current document');
 PERFORM public.test_assert((SELECT status='pending' AND uploaded_by=auth.uid() AND admin_staff_id IS NOT NULL FROM documents WHERE id=doc_id),'upload stays pending with staff attribution');
 PERFORM public.test_assert(coalesce(current_setting('onecab.document_inplace_overwrite',true),'')='','overwrite bypass restored after submission');

 UPDATE documents SET status='rejected', rejection_reason='bad scan', reviewed_by=auth.uid(), reviewed_at=now() WHERE id=doc_id;
 r2 := public.test_upload('rejected-replacement.pdf');
 PERFORM public.test_assert(r2->>'success'='true' AND (r2->>'document_id')::uuid=doc_id AND (r2->>'attachment_id')::uuid=att_id,'rejected replacement preserves document and side identity');
 PERFORM public.test_assert((SELECT count(*)=1 FROM documents WHERE is_current) AND (SELECT status='pending' AND reviewed_by IS NULL AND reviewed_at IS NULL AND rejection_reason IS NULL FROM documents WHERE id=doc_id),'rejected replacement clears review outcome without duplicating current rows');
 PERFORM public.test_assert(EXISTS(SELECT 1 FROM document_storage_cleanup_queue WHERE object_path LIKE '%/first.pdf'),'unreferenced replaced file queued for cleanup');

 UPDATE documents SET status='approved', expiry_date=current_date-1 WHERE id=doc_id;
 r2 := public.test_upload('expired-replacement.pdf');
 PERFORM public.test_assert(r2->>'success'='true' AND (r2->>'document_id')::uuid=doc_id,'expired approved document replaces in place');
 r2 := public.test_upload('same-side.pdf');
 PERFORM public.test_assert(r2->>'success'='true' AND (r2->>'attachment_id')::uuid=att_id AND (SELECT count(*)=1 FROM document_attachments),'pending same-side resubmission overwrites existing attachment');
 old_path := (SELECT file_url FROM documents WHERE id=doc_id);
 r2 := public.test_upload('back.pdf','back');
 PERFORM public.test_assert(r2->>'success'='true' AND (SELECT count(*)=2 FROM document_attachments WHERE document_id=doc_id AND is_current) AND (SELECT file_url=old_path FROM documents WHERE id=doc_id),'adding back preserves front and primary file');

 UPDATE documents SET status='approved', expiry_date=current_date+365 WHERE id=doc_id;
 r2 := public.test_upload('blocked.pdf');
 PERFORM public.test_assert(r2->>'error'='REPLACEMENT_NOT_ALLOWED' AND (SELECT status='approved' AND file_url=old_path FROM documents WHERE id=doc_id),'valid approved document remains unchanged and protected');

 PERFORM public.test_reset();
 PERFORM set_config('test.allowed','false',false); r := public.test_upload('forbidden.pdf');
 PERFORM public.test_assert(r->>'error'='FORBIDDEN' AND NOT EXISTS(SELECT 1 FROM documents),'unauthorized staff cannot create documents');
 PERFORM set_config('test.allowed','true',false); PERFORM set_config('test.registered','false',false);
 r := public.test_upload('ineligible.pdf');
 PERFORM public.test_assert(r->>'error'='DRIVER_NOT_ELIGIBLE','registration eligibility remains required');
 PERFORM set_config('test.registered','true',false); UPDATE document_types SET has_expiry=true;
 r := public.admin_submit_driver_document('20000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001/admin/ineligible.pdf');
 PERFORM public.test_assert(r->>'error'='EXPIRY_REQUIRED','required expiry remains enforced');
 r := public.admin_submit_driver_document('20000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000001','someone-else/file.pdf');
 PERFORM public.test_assert(r->>'error'='STORAGE_OWNERSHIP','cross-driver storage path remains forbidden');

 PERFORM public.test_reset();
 r := public.test_upload('retry.pdf','front','30000000-0000-0000-0000-000000000001',NULL,'50000000-0000-0000-0000-000000000001');
 r2 := public.test_upload('retry-again.pdf','front','30000000-0000-0000-0000-000000000001',NULL,'50000000-0000-0000-0000-000000000001');
 PERFORM public.test_assert(r2->>'idempotent'='true' AND r2->>'document_id'=r->>'document_id' AND (SELECT count(*)=1 FROM document_attachments),'retry returns original attachment without replacing it');

 PERFORM public.test_reset();
 r := public.test_upload('held.pdf'); doc_id := (r->>'document_id')::uuid;
 UPDATE documents SET legal_hold=true WHERE id=doc_id;
 r2 := public.test_upload('held-replacement.pdf');
 PERFORM public.test_assert(r2->>'success'='true' AND NOT EXISTS(SELECT 1 FROM document_storage_cleanup_queue),'legal-hold replacement never queues prior binary deletion');

 PERFORM public.test_reset();
 r := public.test_upload('mot-front.pdf','front','30000000-0000-0000-0000-000000000002','40000000-0000-0000-0000-000000000001');
 doc_id := (r->>'document_id')::uuid;
 r := public.test_upload('mot-back.pdf','back','30000000-0000-0000-0000-000000000002','40000000-0000-0000-0000-000000000001');
 r2 := public.test_upload('different-vehicle.pdf','front','30000000-0000-0000-0000-000000000002','40000000-0000-0000-0000-000000000002');
 PERFORM public.test_assert(r2->>'success'='true' AND (r2->>'document_id')::uuid=doc_id AND (SELECT vehicle_id='40000000-0000-0000-0000-000000000002'::uuid FROM documents WHERE id=doc_id),'confirmed vehicle replacement updates same logical document');
 PERFORM public.test_assert((SELECT count(*)=1 FROM document_attachments WHERE document_id=doc_id AND is_current) AND NOT EXISTS(SELECT 1 FROM document_attachments WHERE side='back' AND is_current),'old vehicle back is not carried into new vehicle');
 PERFORM public.test_assert((SELECT count(*)=2 FROM document_storage_cleanup_queue),'both unreferenced old vehicle files queued');
 r2 := public.test_upload('foreign-vehicle.pdf','front','30000000-0000-0000-0000-000000000002','40000000-0000-0000-0000-000000000003');
 PERFORM public.test_assert(r2->>'error'='VEHICLE_NOT_SELECTABLE','another drivers vehicle remains forbidden');

 PERFORM public.test_reset();
 r := public.test_upload('held-mot.pdf','front','30000000-0000-0000-0000-000000000002','40000000-0000-0000-0000-000000000001');
 doc_id := (r->>'document_id')::uuid; UPDATE documents SET legal_hold=true WHERE id=doc_id;
 r2 := public.test_upload('held-new-vehicle.pdf','front','30000000-0000-0000-0000-000000000002','40000000-0000-0000-0000-000000000002');
 PERFORM public.test_assert(r2->>'success'='true' AND (SELECT count(*)=1 FROM document_attachments WHERE NOT is_current) AND NOT EXISTS(SELECT 1 FROM document_storage_cleanup_queue),'vehicle switch retains held old locators but hides them from new vehicle');
END $$;