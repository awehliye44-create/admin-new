/**
 * Lock: Driver Details sheet reuses the existing document actions
 * (Add Documents, Approve, Reject, Re-reject) — one shared review flow, no copy.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(p, 'utf8');
const DETAILS = read('src/components/drivers/DriverDetailsDialog.tsx');
const APP = read('src/App.tsx');
const SIDEBAR = read('src/components/layout/AdminSidebar.tsx');
const MANAGEMENT = read('src/pages/DocumentManagement.tsx');
const REVIEW = read('src/components/documents/DocumentReviewDialog.tsx');

describe('Driver Details document actions', () => {
  it('uses the existing Add Documents dialog and the shared review dialog', () => {
    expect(DETAILS).toMatch(/<AdminAddDriverDocumentsDialog/);
    expect(DETAILS).toMatch(/<DocumentReviewDialog/);
    expect(DETAILS).toContain('Edit metadata');
    expect(DETAILS).toContain('Show history');
    expect(DETAILS).toContain('Resolve vehicle link');
    expect(DETAILS).toContain('Ambiguous vehicle link');
    expect(APP).not.toMatch(/path="documents"/);
    expect(SIDEBAR).not.toContain('Document Review');
    expect(MANAGEMENT).toContain('Document Management');
  });

  it('offers Approve and Reject only for pending documents, Re-reject only for approved ones', () => {
    expect(DETAILS).toMatch(/!driverRemoved && item\.doc && item\.doc\.status === 'pending'[\s\S]{0,1500}Approve[\s\S]{0,800}Reject/);
    expect(DETAILS).toMatch(/!driverRemoved && item\.doc && item\.doc\.status === 'approved'[\s\S]{0,700}Re-reject/);
  });

  it('offers Add on missing, rejected and expired rows only to staff allowed to upload', () => {
    expect(DETAILS).toMatch(
      /canAddDocs && \['missing', 'not_uploaded', 'rejected', 'expired'\]\.includes\(item\.status\)[\s\S]{0,300}setIsAddDocumentsOpen\(true\)/,
    );
  });

  it('removed drivers get no review or add buttons', () => {
    expect(DETAILS).toMatch(/const driverRemoved = driver\.driver_status === 'deleted' \|\| Boolean\(driver\.deleted_at\)/);
    expect(DETAILS).toMatch(/const canAddDocs = canAddDocuments && !driverRemoved/);
    expect(DETAILS).toMatch(/!driverRemoved && item\.doc && item\.doc\.status === 'pending'/);
  });

  it('re-rejecting an approved document clears the file so the driver must re-upload', () => {
    expect(REVIEW).toMatch(/document\?\.status === 'approved' && decision === 'rejected'/);
    expect(REVIEW).toMatch(/updatePayload\.file_url = null/);
  });

  it('Driver Details edits metadata without deleting document rows', () => {
    expect(DETAILS).toContain("adminPageMutate('drivers', 'documents', 'update'");
    expect(DETAILS).toContain('expiry_date: metaExpiry.trim() || null');
    expect(DETAILS).not.toMatch(/adminPageMutate\('drivers', 'documents', 'delete'/);
    expect(DETAILS).not.toContain('adminRetireDocument');
    expect(DETAILS).not.toContain('Delete permanently');
  });
});
