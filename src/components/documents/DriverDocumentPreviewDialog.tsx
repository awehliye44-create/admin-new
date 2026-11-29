import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, Loader2, RotateCw, ZoomIn, ZoomOut } from 'lucide-react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { getSignedDocumentUrl } from '@/hooks/useDriverFileUrl';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type DriverDocumentPreviewTarget = { fileUrl: string; name: string };

export function DriverDocumentPreviewDialog({ document, onClose }: {
  document: DriverDocumentPreviewTarget | null;
  onClose: () => void;
}) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [file, setFile] = useState<{ url: string; filename: string; image: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [retry, setRetry] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!document) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    let pdfTask: ReturnType<typeof getDocument> | null = null;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setPdf(null);
    setFile(null);
    setPage(1);
    setZoom(1);

    void (async () => {
      try {
        const signedUrl = await getSignedDocumentUrl(document.fileUrl);
        if (cancelled) return;
        if (!signedUrl) throw new Error('Document access failed. Refresh your session and try again.');
        const response = await fetch(signedUrl, { signal: controller.signal });
        if (!response.ok) throw new Error(`Document could not be loaded (${response.status}). Please retry.`);
        const blob = await response.blob();
        if (cancelled) return;
        const filename = decodeURIComponent(document.fileUrl.split('?')[0].split('/').pop() || 'document');
        const image = blob.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(filename);
        objectUrl = URL.createObjectURL(blob);
        setFile({ url: objectUrl, filename, image });
        if (blob.type === 'application/pdf' || /\.pdf$/i.test(filename)) {
          pdfTask = getDocument({ data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false });
          const loaded = await pdfTask.promise;
          if (!cancelled) setPdf(loaded);
        } else if (!image) {
          throw new Error('Preview is unavailable for this file type. Download the file to review it.');
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Document could not be loaded. Please retry.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (pdfTask) void pdfTask.destroy();
    };
  }, [document, retry]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!pdf || !canvas || !container) return;
    let cancelled = false;
    let renderTask: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | null = null;
    const render = async () => {
      setRendering(true);
      try {
        const pdfPage = await pdf.getPage(page);
        if (cancelled) return;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Document preview is unavailable in this browser. Download the file instead.');
        const base = pdfPage.getViewport({ scale: 1 });
        const width = Math.max(200, container.clientWidth - 32);
        const viewport = pdfPage.getViewport({ scale: Math.min(width / base.width, 1.5) * zoom });
        const ratio = window.devicePixelRatio || 1;
        canvas.width = Math.floor(viewport.width * ratio);
        canvas.height = Math.floor(viewport.height * ratio);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        renderTask = pdfPage.render({ canvasContext: context, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
        await renderTask.promise;
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Preview failed. Download the file instead.');
      } finally {
        if (!cancelled) setRendering(false);
      }
    };
    void render();
    return () => { cancelled = true; renderTask?.cancel(); };
  }, [pdf, page, zoom]);

  const download = () => {
    if (!file) return;
    const link = window.document.createElement('a');
    link.href = file.url;
    link.download = file.filename;
    link.click();
  };

  return (
    <Dialog open={Boolean(document)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex h-[90dvh] w-[calc(100vw-2rem)] max-w-5xl flex-col overflow-hidden">
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>Document Preview</DialogTitle>
          <DialogDescription className="break-words">{document?.name}</DialogDescription>
        </DialogHeader>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b pb-2">
          <div className="flex items-center gap-1">
            {pdf && <>
              <Button variant="ghost" size="icon" title="Previous page" aria-label="Previous page" disabled={page <= 1 || rendering} onClick={() => setPage(p => p - 1)}><ChevronLeft className="h-4 w-4" /></Button>
              <span className="min-w-20 text-center text-sm">{page} / {pdf.numPages}</span>
              <Button variant="ghost" size="icon" title="Next page" aria-label="Next page" disabled={page >= pdf.numPages || rendering} onClick={() => setPage(p => p + 1)}><ChevronRight className="h-4 w-4" /></Button>
              <Button variant="ghost" size="icon" title="Zoom out" aria-label="Zoom out" disabled={zoom <= 0.5 || rendering} onClick={() => setZoom(z => z - 0.25)}><ZoomOut className="h-4 w-4" /></Button>
              <Button variant="ghost" size="icon" title="Zoom in" aria-label="Zoom in" disabled={zoom >= 2 || rendering} onClick={() => setZoom(z => z + 0.25)}><ZoomIn className="h-4 w-4" /></Button>
            </>}
          </div>
          <Button variant="outline" size="sm" disabled={!file || loading} onClick={download}><Download className="mr-2 h-4 w-4" />Download</Button>
        </div>
        <div ref={containerRef} className="min-h-0 flex-1 overflow-auto bg-muted p-4" aria-busy={loading || rendering}>
          {loading && <div role="status" className="flex justify-center gap-2 py-10 text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin" />Loading document…</div>}
          {error && <div role="alert" className="space-y-3 py-8 text-center"><p className="text-destructive">{error}</p><Button variant="outline" onClick={() => setRetry(n => n + 1)}><RotateCw className="mr-2 h-4 w-4" />Retry</Button></div>}
          {pdf && !error && <canvas ref={canvasRef} className="mx-auto" aria-label={`Document page ${page}`} />}
          {file?.image && !loading && !error && <img src={file.url} alt={document?.name || 'Driver document'} className="mx-auto max-h-full max-w-full object-contain" onError={() => setError('Image could not be displayed. Download the file instead.')} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}