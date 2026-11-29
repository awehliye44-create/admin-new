import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ sign: vi.fn(), getDocument: vi.fn(), destroy: vi.fn() }));
vi.mock('@/hooks/useDriverFileUrl', () => ({ getSignedDocumentUrl: mocks.sign }));
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, getDocument: mocks.getDocument }));
import { DriverDocumentPreviewDialog } from './DriverDocumentPreviewDialog';

describe('private driver document preview', () => {
  beforeEach(() => {
    mocks.sign.mockReset();
    mocks.getDocument.mockReset();
    mocks.destroy.mockReset();
    vi.stubGlobal('fetch', vi.fn());
    URL.createObjectURL = vi.fn(() => 'blob:private-document');
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('never fetches a file when the existing signed-url access check fails', async () => {
    mocks.sign.mockResolvedValue(null);
    render(<DriverDocumentPreviewDialog document={{ name: 'Insurance', fileUrl: 'driver/insurance.pdf' }} onClose={vi.fn()} />);
    await waitFor(() => expect(mocks.sign).toHaveBeenCalledWith('driver/insurance.pdf'));
    await screen.findByRole('alert');
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.getDocument).not.toHaveBeenCalled();
  });

  it('passes fetched PDF bytes to PDF.js instead of navigating to a signed storage URL', async () => {
    mocks.sign.mockResolvedValue('https://storage.example/signed-private.pdf');
    vi.mocked(fetch).mockResolvedValue(new Response('%PDF-fixture', { headers: { 'Content-Type': 'application/pdf' } }));
    mocks.getDocument.mockReturnValue({ promise: Promise.reject(new Error('Invalid fixture PDF')), destroy: mocks.destroy });
    const open = vi.spyOn(window, 'open');
    const view = render(<DriverDocumentPreviewDialog document={{ name: 'Insurance', fileUrl: 'driver/insurance.pdf' }} onClose={vi.fn()} />);
    await waitFor(() => expect(mocks.getDocument).toHaveBeenCalledWith({ data: expect.any(Uint8Array), isEvalSupported: false }));
    expect(open).not.toHaveBeenCalled();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(click).toHaveBeenCalledOnce();
    const downloadedLink = click.mock.instances[0] as HTMLAnchorElement;
    expect(downloadedLink.download).toBe('insurance.pdf');
    expect(downloadedLink.href).toBe('blob:private-document');
    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:private-document');
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it('retries a blocked fetch with a fresh signed URL', async () => {
    mocks.sign.mockResolvedValue('https://storage.example/signed-private.pdf');
    vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
    render(<DriverDocumentPreviewDialog document={{ name: 'Insurance', fileUrl: 'driver/insurance.pdf' }} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(mocks.sign).toHaveBeenCalledTimes(2));
    expect(mocks.getDocument).not.toHaveBeenCalled();
  });
});