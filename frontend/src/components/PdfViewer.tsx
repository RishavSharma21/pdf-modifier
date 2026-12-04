import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
// @ts-ignore
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { EditableText, ImageObject, PageMeta } from '../types/pdf';
import { TextFormattingSubbar } from './TextFormattingSubbar';
import { InlineTextEditor } from './InlineTextEditor';
import { AddTextBox } from './AddTextBox';
import { ImageEditorSubbar } from './ImageEditorSubbar';
import { ImageCropModal, type CropBoxData } from './ImageCropModal';
import { Image as ImageIcon, Type, Wand2 } from 'lucide-react';
import { useToast } from './Toast';
import { getAiSuggestions, getPdfImageUrl } from '../services/api';
import {
  computeAlignedTextMetrics,
  getCharIndexAtClickX,
  getWordRangeAtCharIndex,
  normalizeCanonicalFontFamily,
  resolveCssFontFamily,
} from '../utils/textMetrics';

// Set up worker
pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

// Helper: map font attributes to CSS (aligned with InlineTextEditor)
const getFontTypography = (font: any) => {
  const clean = (font?.family || '').toLowerCase().trim();
  const isBold = font?.weight === 'bold' || /bold|heavy|black/i.test(clean);
  const isItalic = font?.style === 'italic' || /italic|oblique/i.test(clean);

  return {
    family: resolveCssFontFamily(font?.family),
    fontWeight: isBold ? 700 : 400,
    fontStyle: (isItalic ? 'italic' : 'normal') as 'italic' | 'normal',
  };
};

// Word-level search highlight calculator
const computeWordHighlights = (
  text: string,
  query: string,
  font: any,
  totalBoxWidth: number,
  scale: number
): Array<{ left: number; width: number }> => {
  if (!query || !query.trim() || !text) return [];
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const qLen = lowerQuery.length;
  if (qLen === 0) return [];

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];

  const typo = getFontTypography(font || {});
  const isItalic = typo.fontStyle === 'italic';
  const isBold = typo.fontWeight >= 700;
  const fontSize = Math.max((font?.size || 10) * scale, 1);
  ctx.font = `${isItalic ? 'italic ' : ''}${isBold ? 'bold ' : ''}${fontSize}px ${typo.family}`;

  const measuredTotal = ctx.measureText(text).width || 1;
  const ratio = (totalBoxWidth * scale) / measuredTotal;

  const highlights: Array<{ left: number; width: number }> = [];
  let pos = 0;
  while ((pos = lowerText.indexOf(lowerQuery, pos)) !== -1) {
    const beforeStr = text.substring(0, pos);
    const matchStr = text.substring(pos, pos + qLen);
    const beforeW = ctx.measureText(beforeStr).width * ratio;
    const matchW = ctx.measureText(matchStr).width * ratio;

    highlights.push({
      left: Math.max(0, beforeW - 0.5),
      width: Math.max(matchW + 1, 8),
    });
    pos += qLen;
  }
  return highlights;
};

export interface ImageAdjustmentState {
  x: number;
  y: number;
  width: number;
  height: number;
  replacementFile: File | Blob | null;
  previewUrl: string | null;
  cropBox: CropBoxData | null;
  isModified: boolean;
}

export interface PendingNewImage {
  pageNum: number;
  x: number;
  y: number;
  width: number;
  height: number;
  file: File | Blob;
  previewUrl: string;
  cropBox: CropBoxData | null;
}

async function prepareImageForPdf(file: File): Promise<{
  uploadFile: File | Blob;
  previewUrl: string;
  aspect: number;
}> {
  const rawUrl = URL.createObjectURL(file);
  const isSvg =
    file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg');

  try {
    const dims = await new Promise<{ img: HTMLImageElement; w: number; h: number }>((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || img.width || 400;
        const h = img.naturalHeight || img.height || 300;
        resolve({ img, w, h });
      };
      img.onerror = () => reject(new Error('Unsupported or unreadable image file.'));
      img.src = rawUrl;
    });

    const aspect = dims.w / Math.max(1, dims.h);
    const maxDim = Math.max(dims.w, dims.h);
    const needsResize = maxDim > 1600;
    const isLargeRaster = file.size > 250_000 || dims.w * dims.h > 250_000;
    const isWebpOrOther = !['image/png', 'image/jpeg'].includes(file.type);

    if (isSvg || needsResize || isLargeRaster || isWebpOrOther) {
      const targetMax = isSvg ? Math.max(dims.w, dims.h, 800) : Math.min(maxDim, 1600);
      const outW = dims.w >= dims.h ? targetMax : Math.max(1, Math.round(targetMax * aspect));
      const outH = dims.h > dims.w ? targetMax : Math.max(1, Math.round(targetMax / aspect));
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(dims.img, 0, 0, outW, outH);
        let hasAlpha = false;
        if (file.type !== 'image/jpeg') {
          try {
            const px = ctx.getImageData(0, 0, outW, outH).data;
            for (let i = 3; i < px.length; i += 16) {
              if (px[i] < 252) {
                hasAlpha = true;
                break;
              }
            }
          } catch {
            hasAlpha = true;
          }
        }
        const outMime = !hasAlpha && outW * outH > 160_000 ? 'image/jpeg' : 'image/png';
        const outBlob = await new Promise<Blob | null>((res) =>
          canvas.toBlob(res, outMime, outMime === 'image/jpeg' ? 0.88 : undefined)
        );
        if (outBlob && (isSvg || isWebpOrOther || needsResize || outBlob.size < file.size)) {
          URL.revokeObjectURL(rawUrl);
          return {
            uploadFile: outBlob,
            previewUrl: URL.createObjectURL(outBlob),
            aspect,
          };
        }
      }
    }

    return { uploadFile: file, previewUrl: rawUrl, aspect };
  } catch (err) {
    URL.revokeObjectURL(rawUrl);
    throw err;
  }
}

function computeCroppedPdfBox(
  prevBox: { x: number; y: number; width: number; height: number },
  cropBoxData: CropBoxData,
  croppedAspect?: number,
  rotation: number = 0
): { x: number; y: number; width: number; height: number } {
  const isQuarterTurn = rotation % 180 !== 0;

  if (!isQuarterTurn) {
    const pctX = rotation === 180 ? 100 - cropBoxData.x - cropBoxData.width : cropBoxData.x;
    const pctY = rotation === 180 ? 100 - cropBoxData.y - cropBoxData.height : cropBoxData.y;
    const nextW = Math.max(12, Math.round((cropBoxData.width / 100) * prevBox.width * 10) / 10);
    const nextH =
      croppedAspect && croppedAspect > 0
        ? Math.max(12, Math.round((nextW / croppedAspect) * 10) / 10)
        : Math.max(12, Math.round((cropBoxData.height / 100) * prevBox.height * 10) / 10);
    const nextX = Math.round((prevBox.x + (pctX / 100) * prevBox.width) * 10) / 10;
    const nextY = Math.round((prevBox.y + (pctY / 100) * prevBox.height) * 10) / 10;
    return { x: nextX, y: nextY, width: nextW, height: nextH };
  }

  // Quarter turn rotated: preserve center and scale smoothly to the rotated cropped aspect
  const cx = prevBox.x + prevBox.width / 2;
  const cy = prevBox.y + prevBox.height / 2;
  const refW = prevBox.height * (cropBoxData.width / 100);
  const nextW = Math.max(12, Math.round(refW * 10) / 10);
  const nextH =
    croppedAspect && croppedAspect > 0
      ? Math.max(12, Math.round((nextW / croppedAspect) * 10) / 10)
      : Math.max(12, Math.round(prevBox.width * (cropBoxData.height / 100) * 10) / 10);
  return {
    x: Math.max(0, Math.round((cx - nextW / 2) * 10) / 10),
    y: Math.max(0, Math.round((cy - nextH / 2) * 10) / 10),
    width: nextW,
    height: nextH,
  };
}

export interface OptimisticTextPatch {
  id: string;
  targetId?: string;
  pageNum: number;
  text: string;
  bbox: { x: number; y: number; width: number; height: number };
  font?: {
    family?: string;
    size?: number;
    weight?: string;
    color?: [number, number, number];
    style?: string;
  };
  underlined?: boolean;
  origin?: [number, number];
  baseDoc: any;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Single PDF Page Component (Stacked continuously in the document)
// ---------------------------------------------------------------------------
interface PdfPageItemProps {
  pageNum: number;
  pageMeta?: PageMeta;
  totalPages: number;
  pdfDoc: any;
  scale: number;
  editableObjects: EditableText[];
  imageObjects: ImageObject[];
  activeObj: EditableText | null;
  activeSelectionRange?: [number, number];
  activeText: string;
  activeColor: string;
  selectedImage: ImageObject | null;
  adjustmentState: ImageAdjustmentState | null;
  activeSnapshotUrl: string | null;
  pendingNewImage?: PendingNewImage | null;
  onPointerDownNewImage?: (
    e: React.PointerEvent,
    type: 'move' | 'nw' | 'ne' | 'se' | 'sw'
  ) => void;
  activeMatchKey: string | null;
  allSearchMatchIds?: string[];
  searchQuery?: string;
  onStartEdit: (obj: EditableText, selectionRange?: [number, number]) => void;
  onSelectImageWithSnapshot: (img: ImageObject, snapshotUrl: string | null) => void;
  onPointerDownImage: (
    e: React.PointerEvent,
    type: 'move' | 'nw' | 'ne' | 'se' | 'sw'
  ) => void;
  isAddTextMode?: boolean;
  isUnderlined?: boolean;
  activeFontSize?: number;
  activeFontFamily?: string;
  pendingInsert?: {
    x: number;
    y: number;
    pageNum: number;
    text: string;
    fontSize: number;
    fontWeight: 'normal' | 'bold';
    fontFamily: string;
    color: string;
    isUnderlined: boolean;
  } | null;
  modifiedPage?: number | null;
  onNewTextBoxRequest?: (x: number, y: number, pageNum: number) => void;
  onCommitPendingText?: (overrideText?: string) => void;
  onCancelPendingText?: () => void;
  onRelocatePendingText?: (newX: number, newY: number) => void;
  onCommitEdit?: (newText?: string) => void;
  onCancelEdit?: () => void;
  activeFontWeight?: 'normal' | 'bold';
  onLiveTextChange?: (text: string) => void;
  optimisticPatches?: OptimisticTextPatch[];
  onPageCanvasPainted?: (pageNum: number, paintedDoc: any) => void;
  activeTextSyncKey?: number;
  insertTextSyncKey?: number;
}

const PdfPageItem: React.FC<PdfPageItemProps> = ({
  pageNum,
  pageMeta,
  totalPages,
  pdfDoc,
  scale,
  editableObjects,
  imageObjects,
  activeObj,
  activeSelectionRange,
  activeText,
  activeColor,
  activeFontSize,
  activeFontFamily,
  activeFontWeight = 'normal',
  selectedImage,
  adjustmentState,
  activeSnapshotUrl,
  pendingNewImage,
  onPointerDownNewImage,
  activeMatchKey,
  allSearchMatchIds,
  searchQuery,
  onStartEdit,
  onSelectImageWithSnapshot,
  onPointerDownImage,
  isAddTextMode = false,
  isUnderlined = false,
  pendingInsert,
  modifiedPage,
  onNewTextBoxRequest,
  onCommitPendingText,
  onCancelPendingText,
  onRelocatePendingText,
  onLiveTextChange,
  onCommitEdit,
  onCancelEdit,
  optimisticPatches,
  onPageCanvasPainted,
  activeTextSyncKey = 0,
  insertTextSyncKey = 0,
}) => {
  const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const touchHandledRef = useRef<boolean>(false);
  const [isNearViewport, setIsNearViewport] = useState<boolean>(pageNum <= 4);
  const [isRendered, setIsRendered] = useState<boolean>(false);
  const renderedDocRef = useRef<any>(null);
  const renderedScaleRef = useRef<number>(scale);
  const renderedRotationRef = useRef<number>(pageMeta?.rotation ?? 0);
  const modifiedPageRef = useRef<number | null | undefined>(modifiedPage);
  useEffect(() => {
    modifiedPageRef.current = modifiedPage;
  }, [modifiedPage]);

  // Exact dimensions calculated from PageMeta so scrollbar height is physically 100% accurate
  const baseWidth = pageMeta?.width || 595.28;
  const baseHeight = pageMeta?.height || 841.89;
  const targetWidthPx = Math.round(baseWidth * scale);
  const targetHeightPx = Math.round(baseHeight * scale);

  // IntersectionObserver to lazy-render pages near the viewport (blazing fast, buttery 60fps)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const viewportEl = el.closest('.canvas-viewport') || null;
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            setIsNearViewport(true);
          }
        });
      },
      { root: viewportEl, rootMargin: '1800px 0px 1800px 0px', threshold: 0.01 }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Render Page on Canvas via PDF.js with double-buffering
  useEffect(() => {
    if (!isNearViewport || !pdfDoc || !canvasRef.current) return;

    // If already rendered at this scale, and a document edit occurred on a DIFFERENT page (and rotation unchanged), skip re-render!
    const curModifiedPage = modifiedPageRef.current;
    if (
      isRendered &&
      renderedDocRef.current !== pdfDoc &&
      renderedScaleRef.current === scale &&
      renderedRotationRef.current === (pageMeta?.rotation ?? 0) &&
      curModifiedPage !== null &&
      curModifiedPage !== undefined &&
      curModifiedPage !== pageNum
    ) {
      renderedDocRef.current = pdfDoc;
      return;
    }

    let renderTask: any = null;
    let isCancelled = false;

    const render = async () => {
      try {
        const page = await pdfDoc.getPage(pageNum);
        if (isCancelled) return;

        const pageRotation = pageMeta?.rotation ?? 0;
        const cssViewport = page.getViewport({ scale, rotation: pageRotation });

        // Calculate native device pixel ratio for crystal-clear retina rendering
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        // Crisp HiDPI rendering with optimal balance between sharpness and blazing rendering speed
        let outputScale = Math.min(Math.max(dpr, 1.25), 2.0);

        // Hardware safety clamp for WebKit memory limit (4096px / 16MP)
        const MAX_DIM = 4096;
        const MAX_AREA = 16_000_000;
        const estW = cssViewport.width * outputScale;
        const estH = cssViewport.height * outputScale;
        if (estW > MAX_DIM || estH > MAX_DIM || estW * estH > MAX_AREA) {
          const downscale = Math.min(MAX_DIM / Math.max(estW, estH), Math.sqrt(MAX_AREA / (estW * estH)));
          outputScale *= downscale;
        }

        // Render with true HiDPI scaled viewport directly in PDF.js for razor-sharp vector & text rasterization
        const scaledViewport = page.getViewport({ scale: scale * outputScale, rotation: pageRotation });
        const w = Math.ceil(scaledViewport.width);
        const h = Math.ceil(scaledViewport.height);

        let offscreen: HTMLCanvasElement | null = document.createElement('canvas');
        offscreen.width = w;
        offscreen.height = h;
        const offCtx = offscreen.getContext('2d');
        if (!offCtx) {
          offscreen.width = 0;
          offscreen.height = 0;
          offscreen = null;
          return;
        }

        renderTask = page.render({ canvasContext: offCtx, viewport: scaledViewport });
        await renderTask.promise;
        if (isCancelled) {
          offscreen.width = 0;
          offscreen.height = 0;
          offscreen = null;
          return;
        }

        const visibleCanvas = canvasRef.current;
        if (!visibleCanvas) {
          offscreen.width = 0;
          offscreen.height = 0;
          offscreen = null;
          return;
        }
        if (visibleCanvas.width !== w || visibleCanvas.height !== h) {
          visibleCanvas.width = w;
          visibleCanvas.height = h;
        }
        visibleCanvas.style.width = Math.round(cssViewport.width) + 'px';
        visibleCanvas.style.height = Math.round(cssViewport.height) + 'px';

        const visibleCtx = visibleCanvas.getContext('2d');
        if (visibleCtx) {
          visibleCtx.drawImage(offscreen, 0, 0);
        }

        // Immediately release offscreen GPU backing store
        offscreen.width = 0;
        offscreen.height = 0;
        offscreen = null;

        renderedDocRef.current = pdfDoc;
        renderedScaleRef.current = scale;
        renderedRotationRef.current = pageRotation;
        setIsRendered(true);
        onPageCanvasPainted?.(pageNum, pdfDoc);
      } catch (err: any) {
        if (err?.name !== 'RenderingCancelledException') {
          console.error(`Error rendering page ${pageNum}:`, err);
        }
      } finally {
        if (!isCancelled) {
          setIsRendered(true);
        }
      }
    };

    render();
    return () => {
      isCancelled = true;
      if (renderTask) renderTask.cancel();
    };
  }, [isNearViewport, pdfDoc, pageNum, scale, pageMeta?.rotation]);

  // Filter text & image objects belonging to this page
  const pageObjects = editableObjects.filter((o) => (o.pageNumber || 1) === pageNum);
  const pageImages = imageObjects.filter((img: any) => (img.pageNumber || 1) === pageNum);

  return (
    <div
      className={`pdf-page-wrapper ${isAddTextMode ? 'is-add-text-mode' : ''}`}
      ref={containerRef}
      id={`pdf-page-${pageNum}`}
      data-page-num={pageNum}
      style={{
        width: `${targetWidthPx}px`,
        height: `${targetHeightPx}px`,
        cursor: !isMobile && isAddTextMode ? 'crosshair' : 'default',
      }}
      onTouchStart={(e) => {
        if (!isMobile && isAddTextMode && e.touches.length === 1) {
          touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        }
      }}
      onTouchEnd={(e) => {
        if (!isMobile && isAddTextMode && onNewTextBoxRequest && touchStartRef.current && e.changedTouches.length === 1) {
          const touch = e.changedTouches[0];
          const dist = Math.hypot(touch.clientX - touchStartRef.current.x, touch.clientY - touchStartRef.current.y);
          if (dist < 15) {
            touchHandledRef.current = true;
            setTimeout(() => {
              touchHandledRef.current = false;
            }, 450);
            const rect = containerRef.current?.getBoundingClientRect();
            if (rect) {
              const clickX = Math.round(((touch.clientX - rect.left) / scale) * 10) / 10;
              const clickY = Math.round(((touch.clientY - rect.top) / scale) * 10) / 10;
              onNewTextBoxRequest(clickX, clickY, pageNum);
            }
          }
          touchStartRef.current = null;
        }
      }}
      onClick={(e) => {
        if (touchHandledRef.current) return;
        if (!isMobile && isAddTextMode && onNewTextBoxRequest) {
          const rect = containerRef.current?.getBoundingClientRect();
          if (rect) {
            const clickX = Math.round(((e.clientX - rect.left) / scale) * 10) / 10;
            const clickY = Math.round(((e.clientY - rect.top) / scale) * 10) / 10;
            onNewTextBoxRequest(clickX, clickY, pageNum);
          }
          return;
        }
      }}
      onDoubleClick={(e) => {
        if (isMobile) return;
        const target = e.target as HTMLElement;
        if (
          target.closest('.editable-span-overlay') ||
          target.closest('.image-box-overlay') ||
          target.closest('.canvas-inline-text-wrapper') ||
          target.closest('.active-inline-editor-wrapper') ||
          target.closest('.insert-text-canvas-wrapper')
        ) {
          return;
        }
        if (activeObj || pendingInsert) {
          return;
        }
        const rect = containerRef.current?.getBoundingClientRect();
        if (rect && onNewTextBoxRequest) {
          const clickX = Math.round(((e.clientX - rect.left) / scale) * 10) / 10;
          const clickY = Math.round(((e.clientY - rect.top) / scale) * 10) / 10;
          onNewTextBoxRequest(clickX, clickY, pageNum);
        }
      }}
    >
      {/* Page Number Badge (clean document separation like Google Drive) */}
      <div className="page-number-tag">
        Page {pageNum} of {totalPages}
      </div>

      {/* Canvas */}
      <canvas
        ref={canvasRef}
        className="pdf-canvas"
        id={`pdf-canvas-${pageNum}`}
        style={{
          width: `${targetWidthPx}px`,
          height: `${targetHeightPx}px`,
        }}
      />

      {/* Rich document skeleton with animated shimmer wave while page is loading */}
      {!isRendered && (
        <div className="page-paper-placeholder">
          <div className="skeleton-shimmer-wave" />
          <div className="skeleton-content-mock">
            <div className="skeleton-line skeleton-title" style={{ width: '42%' }} />
            <div className="skeleton-line skeleton-subtitle" style={{ width: '65%' }} />
            <div className="skeleton-gap" />
            <div className="skeleton-line skeleton-p1" />
            <div className="skeleton-line skeleton-p2" />
            <div className="skeleton-line skeleton-p3" />
            <div className="skeleton-gap" />
            <div className="skeleton-line skeleton-p2" />
            <div className="skeleton-line skeleton-p1" />
            <div className="skeleton-gap" />
            <div className="skeleton-line skeleton-p3" />
            <div className="skeleton-line skeleton-p2" />
            <div className="skeleton-gap" />
            <div className="skeleton-line skeleton-p1" />
            <div className="skeleton-line skeleton-p3" />
          </div>
          <div className="placeholder-page-label">Page {pageNum}</div>
        </div>
      )}

      {/* Interactive Image / Logo Overlays */}
      {pageImages.map((img) => {
        const bbox = img.boundingBox;
        const isSelected = selectedImage?.id === img.id;

        const curX = isSelected && adjustmentState ? adjustmentState.x : bbox.x;
        const curY = isSelected && adjustmentState ? adjustmentState.y : bbox.y;
        const curW = isSelected && adjustmentState ? adjustmentState.width : bbox.width;
        const curH = isSelected && adjustmentState ? adjustmentState.height : bbox.height;

        const left = curX * scale;
        const top = curY * scale;
        const width = curW * scale;
        const height = curH * scale;

        const isModifiedSelected = isSelected && Boolean(adjustmentState?.isModified);

        return (
          <React.Fragment key={img.id}>
            {/* White cover mask over original location to prevent ghosting/double-image bleed-through when moved, cropped, or replaced */}
            {isModifiedSelected && (
              <div
                style={{
                  position: 'absolute',
                  left: `${bbox.x * scale}px`,
                  top: `${bbox.y * scale}px`,
                  width: `${bbox.width * scale}px`,
                  height: `${bbox.height * scale}px`,
                  background: 'rgba(255, 255, 255, 0.92)',
                  border: '1.5px dashed #94a3b8',
                  borderRadius: '2px',
                  zIndex: 25,
                  pointerEvents: 'none',
                  boxSizing: 'border-box',
                }}
              />
            )}

            <div
              className={`image-object-overlay ${isSelected ? 'selected-image' : ''}`}
              style={{
                position: 'absolute',
                left: `${left}px`,
                top: `${top}px`,
                width: `${width}px`,
                height: `${height}px`,
                zIndex: isSelected ? 35 : 15,
                cursor: isSelected ? 'move' : 'pointer',
                touchAction: isSelected ? 'none' : 'auto',
                boxSizing: 'border-box',
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (!isSelected) {
                  // Capture snapshot of this image from the rendered canvas as instant fallback
                  let snap: string | null = null;
                  const canvas = canvasRef.current;
                  if (canvas && targetWidthPx > 0 && targetHeightPx > 0) {
                    try {
                      const ratioX = canvas.width / targetWidthPx;
                      const ratioY = canvas.height / targetHeightPx;
                      const sx = bbox.x * scale * ratioX;
                      const sy = bbox.y * scale * ratioY;
                      const sw = bbox.width * scale * ratioX;
                      const sh = bbox.height * scale * ratioY;
                      if (sw > 0 && sh > 0) {
                        const off = document.createElement('canvas');
                        off.width = Math.max(Math.round(sw), 1);
                        off.height = Math.max(Math.round(sh), 1);
                        const ctx = off.getContext('2d');
                        if (ctx) {
                          ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, off.width, off.height);
                          snap = off.toDataURL('image/png');
                        }
                      }
                    } catch {}
                  }
                  onSelectImageWithSnapshot(img, snap);
                }
              }}
              onPointerDown={(e) => {
                if (isSelected) {
                  onPointerDownImage(e, 'move');
                }
              }}
            >
              {/* Visual preview of moving / replaced / cropped image BEFORE saving */}
              {isModifiedSelected && (adjustmentState?.previewUrl || activeSnapshotUrl) && (
                <img
                  src={adjustmentState?.previewUrl || activeSnapshotUrl || ''}
                  alt="Image preview"
                  style={{
                    width: '100%',
                    height: '100%',
                    objectFit: 'contain',
                    pointerEvents: 'none',
                    background: 'transparent',
                    borderRadius: '2px',
                    display: 'block',
                  }}
                  draggable={false}
                />
              )}

              <div className="image-badge">
                <ImageIcon size={10} />
                <span>Image</span>
              </div>

              {isSelected && (
                <>
                  {/* 4 Corner Drag & Proportional Resize Handles */}
                  <div
                    className="resize-handle-corner resize-handle-nw"
                    onPointerDown={(e) => onPointerDownImage(e, 'nw')}
                    title="Drag to resize"
                  />
                  <div
                    className="resize-handle-corner resize-handle-ne"
                    onPointerDown={(e) => onPointerDownImage(e, 'ne')}
                    title="Drag to resize"
                  />
                  <div
                    className="resize-handle-corner resize-handle-se"
                    onPointerDown={(e) => onPointerDownImage(e, 'se')}
                    title="Drag to resize"
                  />
                  <div
                    className="resize-handle-corner resize-handle-sw"
                    onPointerDown={(e) => onPointerDownImage(e, 'sw')}
                    title="Drag to resize"
                  />
                </>
              )}
            </div>
          </React.Fragment>
        );
      })}

      {/* Interactive Text Run Overlay Boxes for Click-to-Edit */}
      {pageObjects.map((obj) => {
        const isEditing = activeObj?.id === obj.id;
        const bbox = obj.boundingBox || (obj as any).bounding_box;
        const bboxLeft = bbox.x * scale;
        const bboxTop = bbox.y * scale;
        const bboxWidth = bbox.width * scale;
        const bboxHeight = bbox.height * scale;

        if (isEditing) {
          const origRgb = obj.font.color || [0, 0, 0];
          const origHex = `#${Math.round(origRgb[0] * 255).toString(16).padStart(2, '0')}${Math.round(origRgb[1] * 255).toString(16).padStart(2, '0')}${Math.round(origRgb[2] * 255).toString(16).padStart(2, '0')}`;
          const curColor = activeColor || origHex;
          const pageWidthPx = (pageMeta?.width || 595.28) * scale;

          return (
            <React.Fragment key={obj.id}>
              {/* Opaque white background mask over original text on canvas to eliminate ghosting/bleed-through */}
              <div
                className="canvas-original-text-mask"
                style={{
                  position: 'absolute',
                  left: `${bboxLeft - 1}px`,
                  top: `${bboxTop - 0.5}px`,
                  width: `${bboxWidth + 2}px`,
                  height: `${bboxHeight + 1}px`,
                  background: '#ffffff',
                  zIndex: 60,
                  pointerEvents: 'none',
                }}
              />
              <InlineTextEditor
                key={obj.id}
                initialText={activeText}
                externalTextSyncKey={activeTextSyncKey}
                initialSelectionRange={activeSelectionRange}
                font={obj.font}
                scale={scale}
                color={curColor}
                fontSize={activeFontSize || obj.font?.size || 12}
                fontFamily={activeFontFamily || obj.font?.family || 'Helvetica'}
                isBold={activeFontWeight === 'bold'}
                isUnderlined={Boolean(isUnderlined)}
                origin={obj.origin}
                leftPx={bboxLeft}
                topPx={bboxTop}
                pageWidthPx={pageWidthPx}
                initialWidth={bboxWidth}
                initialHeight={bboxHeight}
                onLiveChange={onLiveTextChange}
                onCommit={(txt) => onCommitEdit?.(txt)}
                onCancel={() => onCancelEdit?.()}
                isNew={false}
              />
            </React.Fragment>
          );
        }

        const activeObjId = activeMatchKey ? activeMatchKey.split('__occ_')[0] : null;
        const isMatching = allSearchMatchIds?.includes(obj.id) ?? false;
        const isActiveLine = activeObjId === obj.id;

        const bboxW = obj.boundingBox?.width || (obj as any).bounding_box?.width || 0;
        const wordHighlights = isMatching && searchQuery
          ? computeWordHighlights(obj.text, searchQuery, obj.font, bboxW, scale)
          : [];

        const typo = getFontTypography(obj.font || {});
        const spanFontSizePx = (obj.font?.size || 12) * scale;

        return (
          <React.Fragment key={obj.id}>
            <div
              className={`editable-span-overlay ${isActiveLine ? 'search-match-active' : ''} ${isMatching ? 'search-match-other' : ''}`}
              style={{
                position: 'absolute',
                left: `${bboxLeft}px`,
                top: `${bboxTop}px`,
                width: `${Math.max(bboxWidth, 14)}px`,
                height: `${bboxHeight}px`,
                zIndex: 25,
                pointerEvents: 'auto',
              }}
            onClick={(e) => {
              if (touchHandledRef.current) return;
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              const clickX = e.clientX - rect.left;
              const charIdx = getCharIndexAtClickX({
                text: obj.text || '',
                clickX,
                bboxWidthPx: bboxWidth,
                fontSizePx: spanFontSizePx,
                fontFamily: obj.font?.family || 'Helvetica',
                isBold: typo.fontWeight >= 700,
                isItalic: typo.fontStyle === 'italic',
              });
              onStartEdit(obj, [charIdx, charIdx]);
            }}
            onDoubleClick={(e) => {
              if (touchHandledRef.current) return;
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              const clickX = e.clientX - rect.left;
              const charIdx = getCharIndexAtClickX({
                text: obj.text || '',
                clickX,
                bboxWidthPx: bboxWidth,
                fontSizePx: spanFontSizePx,
                fontFamily: obj.font?.family || 'Helvetica',
                isBold: typo.fontWeight >= 700,
                isItalic: typo.fontStyle === 'italic',
              });
              const wordRange = getWordRangeAtCharIndex(obj.text, charIdx);
              onStartEdit(obj, wordRange);
            }}
            id={`editable-${obj.id}`}
          >
            {wordHighlights.map((hl, occIdx) => {
              const matchKey = `${obj.id}__occ_${occIdx}`;
              const isActiveWord = activeMatchKey === matchKey;
              return (
                <span
                  key={occIdx}
                  className={`search-word-highlight ${isActiveWord ? 'active-word-match' : 'secondary-word-match'}`}
                  style={{
                    left: `${hl.left}px`,
                    width: `${hl.width}px`,
                  }}
                />
              );
            })}
          </div>
        </React.Fragment>
      );
    })}

      {/* 0ms Persistent Optimistic Text Patches - Masks canvas until new PDF has painted */}
      {(optimisticPatches || [])
        .filter((p) => p.pageNum === pageNum)
        .map((patch) => {
          const left = patch.bbox.x * scale;
          const top = patch.bbox.y * scale;
          const width = Math.max(patch.bbox.width * scale, 1);
          const height = Math.max(patch.bbox.height * scale, 1);
          const fontSizePx = (patch.font?.size || 12) * scale;
          const typo = getFontTypography(patch.font || {});
          const rgb = patch.font?.color;
          const colorStr = rgb
            ? `rgb(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)})`
            : '#000000';
          const isInsertPatch = patch.id.startsWith('insert_');
          const lines = patch.text.split('\n');
          const lineCount = Math.max(lines.length, 1);

          const baselineOffset = patch.origin
            ? (patch.origin[1] - patch.bbox.y) * scale
            : (lineCount > 1 ? (height / lineCount) * 0.8 : height * 0.8);
          const aligned = computeAlignedTextMetrics({
            text: lines[0] || '',
            fontSizePx,
            fontFamily: patch.font?.family || 'Helvetica',
            isBold: typo.fontWeight >= 700,
            isItalic: typo.fontStyle === 'italic',
            baselineOffsetPx: baselineOffset,
          });
          const coverWidth = Math.max(width, aligned.textWidth + 4);
          const computedLineHeight = lineCount > 1 ? `${height / lineCount}px` : `${fontSizePx}px`;
          const patchTopOffset = lineCount > 1 ? 0 : aligned.topOffset;
          const patchPaddingTop = lineCount > 1 ? 0 : aligned.paddingTop;

          return (
            <React.Fragment key={patch.id}>
              {!isInsertPatch && (
                <div
                  style={{
                    position: 'absolute',
                    left: `${left - 1}px`,
                    top: `${top - 1}px`,
                    width: `${width + 2}px`,
                    height: `${height + 2}px`,
                    backgroundColor: '#ffffff',
                    zIndex: 25,
                    pointerEvents: 'none',
                  }}
                />
              )}
              <div
                className="optimistic-text-patch"
                style={{
                  position: 'absolute',
                  left: `${left}px`,
                  top: `${top + patchTopOffset}px`,
                  minWidth: `${coverWidth}px`,
                  height: `${Math.max(height - patchTopOffset, fontSizePx * 1.25)}px`,
                  lineHeight: computedLineHeight,
                  paddingTop: `${patchPaddingTop}px`,
                  paddingLeft: '1px',
                  paddingRight: '1px',
                  paddingBottom: 0,
                  backgroundColor: 'transparent',
                  zIndex: 26,
                  pointerEvents: 'none',
                  display: 'block',
                  margin: 0,
                  boxSizing: 'border-box',
                  overflow: 'visible',
                  whiteSpace: 'pre',
                  fontSize: `${fontSizePx}px`,
                  fontFamily: typo.family,
                  fontWeight: typo.fontWeight,
                  fontStyle: typo.fontStyle,
                  textDecoration: patch.underlined ? 'underline' : 'none',
                  color: colorStr,
                }}
              >
                {patch.text}
              </div>
            </React.Fragment>
          );
        })}

      {/* Active New Text Insertion Box on Canvas */}
      {/* Professional Movable Add Text Box on Canvas (Canva / Figma Style) */}
      {pendingInsert && pendingInsert.pageNum === pageNum && (
        <AddTextBox
          initialText={pendingInsert.text || ''}
          externalTextSyncKey={insertTextSyncKey}
          x={pendingInsert.x}
          y={pendingInsert.y}
          pageNum={pageNum}
          scale={scale}
          fontSize={pendingInsert.fontSize}
          fontFamily={pendingInsert.fontFamily}
          fontWeight={pendingInsert.fontWeight}
          isUnderlined={Boolean(pendingInsert.isUnderlined)}
          color={pendingInsert.color}
          pageWidth={pageMeta?.width || 595.28}
          pageHeight={pageMeta?.height || 841.89}
          snapTargets={{
            xs: Array.from(new Set(pageObjects.map((o) => Math.round((o.boundingBox?.x || 0) * 10) / 10))),
            ys: Array.from(new Set(pageObjects.map((o) => Math.round((o.boundingBox?.y || 0) * 10) / 10))),
          }}
          onLiveChange={onLiveTextChange}
          onCommit={(txt) => onCommitPendingText?.(txt)}
          onCancel={() => onCancelPendingText?.()}
          onRelocate={(newX, newY) => {
            onRelocatePendingText?.(newX, newY);
          }}
        />
      )}

      {/* Interactive Placement Overlay for Newly Added Image */}
      {pendingNewImage && pendingNewImage.pageNum === pageNum && (
        <div
          className="image-object-overlay selected-image"
          style={{
            position: 'absolute',
            left: `${pendingNewImage.x * scale}px`,
            top: `${pendingNewImage.y * scale}px`,
            width: `${pendingNewImage.width * scale}px`,
            height: `${pendingNewImage.height * scale}px`,
            zIndex: 38,
            cursor: 'move',
            touchAction: 'none',
            boxSizing: 'border-box',
          }}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => onPointerDownNewImage?.(e, 'move')}
        >
          <img
            src={pendingNewImage.previewUrl}
            alt="New image placement preview"
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              pointerEvents: 'none',
              background: 'transparent',
              borderRadius: '2px',
              display: 'block',
            }}
            draggable={false}
          />
          <div className="image-badge">
            <ImageIcon size={10} />
            <span>New Image</span>
          </div>
          <div
            className="resize-handle-corner resize-handle-nw"
            onPointerDown={(e) => onPointerDownNewImage?.(e, 'nw')}
            title="Drag to resize"
          />
          <div
            className="resize-handle-corner resize-handle-ne"
            onPointerDown={(e) => onPointerDownNewImage?.(e, 'ne')}
            title="Drag to resize"
          />
          <div
            className="resize-handle-corner resize-handle-se"
            onPointerDown={(e) => onPointerDownNewImage?.(e, 'se')}
            title="Drag to resize"
          />
          <div
            className="resize-handle-corner resize-handle-sw"
            onPointerDown={(e) => onPointerDownNewImage?.(e, 'sw')}
            title="Drag to resize"
          />
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Continuous Multi-Page PDF Viewer Component
// ---------------------------------------------------------------------------
interface PdfViewerProps {
  sessionId?: string;
  pdfUrl: string;
  pdfDoc?: any;
  onPdfDocLoaded?: (doc: any) => void;
  currentPage: number;
  totalPages?: number;
  pages?: PageMeta[];
  scale: number;
  editableObjects: EditableText[];
  imageObjects?: ImageObject[];
  isProcessing?: boolean;
  forceSkeleton?: boolean;
  activeMatchKey?: string | null;
  allSearchMatchIds?: string[];
  searchQuery?: string;
  modifiedPage?: number | null;
  onPageChange?: (page: number, shouldScroll?: boolean) => void;
  onCommitEdit: (
    originalText: string,
    newText: string,
    color?: string,
    targetTextId?: string,
    boundingBox?: any,
    origin?: [number, number],
    pageNumber?: number,
    underlined?: boolean,
    fontSize?: number,
    fontFamily?: string,
    fontWeight?: string
  ) => Promise<void>;
  onDeleteImage?: (boundingBox: any, pageNumber?: number) => Promise<void>;
  onReplaceImage?: (boundingBox: any, file: File) => Promise<boolean | void>;
  onAdjustImage?: (
    originalBoundingBox: any,
    newBoundingBox: any,
    file?: File | Blob | null,
    cropBox?: any,
    pageNumber?: number
  ) => Promise<boolean | void>;
  onInsertImage?: (
    pageNumber: number,
    boundingBox: any,
    file: File | Blob
  ) => Promise<boolean | void>;
  onRedactArea?: (boundingBox: any, pageNumber?: number) => Promise<void>;
  onActiveEditChange?: (isEditing: boolean) => void;
  isAddTextMode?: boolean;
  onToggleAddText?: () => void;
  onInsertText?: (
    text: string,
    x: number,
    y: number,
    pageNumber?: number,
    fontSize?: number,
    fontWeight?: string,
    fontFamily?: string,
    color?: string,
    underlined?: boolean
  ) => Promise<void>;
  onExitAddTextMode?: () => void;
  isMobile?: boolean;
  aiGeneratedText?: string;
  onClearAiGeneratedText?: () => void;
  onOpenAiReview?: () => void;
}

export const PdfViewer: React.FC<PdfViewerProps> = ({
  sessionId,
  pdfUrl,
  pdfDoc: externalPdfDoc,
  onPdfDocLoaded,
  currentPage,
  totalPages,
  pages,
  scale,
  editableObjects,
  imageObjects = [],
  isProcessing = false,
  forceSkeleton: _forceSkeleton = false,
  activeMatchKey,
  allSearchMatchIds,
  searchQuery,
  modifiedPage,
  onPageChange,
  onCommitEdit,
  onDeleteImage,
  onReplaceImage,
  onAdjustImage,
  onInsertImage,
  onRedactArea,
  onActiveEditChange,
  isAddTextMode = false,
  onToggleAddText,
  onInsertText,
  onExitAddTextMode,
  isMobile: externalIsMobile,
  aiGeneratedText,
  onClearAiGeneratedText,
  onOpenAiReview,
}) => {
  const isMobile = externalIsMobile ?? (typeof window !== 'undefined' ? window.innerWidth <= 768 : false);
  const { showToast } = useToast();
  const imageFileInputRef = useRef<HTMLInputElement>(null);
  const newImageFileInputRef = useRef<HTMLInputElement>(null);
  const imageFetchSeqRef = useRef<number>(0);
  const managedBlobUrlsRef = useRef<Set<string>>(new Set());

  const registerBlobUrl = useCallback((url: string | null | undefined) => {
    if (url && url.startsWith('blob:')) {
      managedBlobUrlsRef.current.add(url);
    }
  }, []);

  const revokeBlobUrl = useCallback((url: string | null | undefined) => {
    if (url && url.startsWith('blob:') && managedBlobUrlsRef.current.has(url)) {
      URL.revokeObjectURL(url);
      managedBlobUrlsRef.current.delete(url);
    }
  }, []);

  useEffect(() => {
    const urls = managedBlobUrlsRef.current;
    return () => {
      urls.forEach((u) => URL.revokeObjectURL(u));
      urls.clear();
    };
  }, []);

  const [pdfDoc, setPdfDoc] = useState<any>(externalPdfDoc || null);
  const [activeFontFamily, setActiveFontFamily] = useState<string>('Helvetica');

  // Sync external pdfDoc
  useEffect(() => {
    if (externalPdfDoc) {
      setPdfDoc(externalPdfDoc);
    }
  }, [externalPdfDoc]);

  // Active in-place editing state
  const [activeObj, setActiveObj] = useState<EditableText | null>(null);
  const activeObjRef = useRef<EditableText | null>(null);
  useEffect(() => {
    activeObjRef.current = activeObj;
  }, [activeObj]);
  const [activeSelectionRange, setActiveSelectionRange] = useState<[number, number] | undefined>(undefined);
  const [activeText, setActiveText] = useState<string>('');
  const [activeColor, setActiveColor] = useState<string>('');
  const [activeFontSize, setActiveFontSize] = useState<number>(10);
  const [activeFontWeight, setActiveFontWeight] = useState<'normal' | 'bold'>('normal');
  const [activeTextSyncKey, setActiveTextSyncKey] = useState<number>(0);
  const [insertTextSyncKey, setInsertTextSyncKey] = useState<number>(0);
  const currentEditingTextRef = useRef<string>('');

  // Selected Image & Transformation State
  const [selectedImage, setSelectedImage] = useState<ImageObject | null>(null);
  const [adjustmentState, setAdjustmentState] = useState<ImageAdjustmentState | null>(null);
  const [activeSnapshotUrl, setActiveSnapshotUrl] = useState<string | null>(null);
  const [pendingNewImage, setPendingNewImage] = useState<PendingNewImage | null>(null);
  const [isCropModalOpen, setIsCropModalOpen] = useState<boolean>(false);
  const [dismissedScannedPages, setDismissedScannedPages] = useState<Set<number>>(new Set());
  const [isUnderlined, setIsUnderlined] = useState<boolean>(false);
  const [optimisticPatches, setOptimisticPatches] = useState<Record<string, OptimisticTextPatch>>({});

  const handleGetAiSuggestions = async (): Promise<string[]> => {
    if (!sessionId) throw new Error('No active session');
    const text = currentEditingTextRef.current;
    if (!text || !text.trim()) {
      throw new Error('Text is empty. Please type something first.');
    }
    if (activeObj) {
      return getAiSuggestions(sessionId, text.trim(), 'llama3.2:1b', {
        page: activeObj.pageNumber || currentPage,
        targetTextId: activeObj.id,
        fontSize: activeFontSize,
        fontFamily: activeFontFamily,
        fontWeight: activeFontWeight,
      });
    }
    if (pendingInsert) {
      const pageWidth = pages?.find((p) => p.page === pendingInsert.pageNum)?.width || 595.28;
      return getAiSuggestions(sessionId, text.trim(), 'llama3.2:1b', {
        page: pendingInsert.pageNum,
        fontSize: pendingInsert.fontSize,
        fontFamily: pendingInsert.fontFamily,
        fontWeight: pendingInsert.fontWeight,
        maxWidthPt: Math.max(pageWidth - pendingInsert.x - 24, 60),
      });
    }
    return getAiSuggestions(sessionId, text.trim(), 'llama3.2:1b');
  };

  const handlePageCanvasPainted = useCallback((paintedPageNum: number, paintedDoc: any) => {
    setOptimisticPatches((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [id, patch] of Object.entries(prev)) {
        if (patch.pageNum === paintedPageNum && patch.baseDoc !== paintedDoc) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // Cleanup stale optimistic patches after 15s timeout
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      setOptimisticPatches((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [id, patch] of Object.entries(prev)) {
          if (now - patch.createdAt > 15000) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 5000);
    return () => clearInterval(timer);
  }, []);

  // Helper to extract clean human-readable font family name
  const cleanPdfFontFamily = (raw?: string): string => {
    if (!raw) return 'Helvetica';
    let name = raw.split('+').pop() || raw;
    name = name.replace(/-(Bold|Italic|BoldItalic|Regular|MT|PS|Roman|SemiBold|Light)/gi, '');
    name = name.replace(/([a-z])([A-Z])/g, '$1 $2').trim();
    if (/helv/i.test(name)) return 'Helvetica';
    if (/arial/i.test(name)) return 'Arial';
    if (/times/i.test(name)) return 'Times New Roman';
    if (/cour/i.test(name)) return 'Courier';
    return name || 'Helvetica';
  };

  const [pendingInsert, setPendingInsert] = useState<{
    x: number;
    y: number;
    pageNum: number;
    text: string;
    fontSize: number;
    fontWeight: 'normal' | 'bold';
    fontFamily: string;
    color: string;
    isUnderlined: boolean;
    detectedFontFamily?: string;
    availableDocumentFonts?: string[];
    isSameAsPdf?: boolean;
  } | null>(null);

  // Add Text is desktop-only. On mobile devices, always clear pendingInsert!
  useEffect(() => {
    const isMobileDevice = typeof window !== 'undefined' && window.innerWidth <= 768;
    if (isMobileDevice || !isAddTextMode) {
      setPendingInsert(null);
      currentEditingTextRef.current = '';
      if (!activeObj) {
        onActiveEditChange?.(false);
      }
    }
  }, [isAddTextMode, activeObj, onActiveEditChange]);

  const handleNewTextBoxRequest = (x: number, y: number, pageNum: number) => {
    if (typeof window !== 'undefined' && window.innerWidth <= 768) return;
    if (activeObj) {
      commitObject(activeObj, currentEditingTextRef.current || activeText);
      setActiveObj(null);
    }
    if (pendingInsert) {
      const currentText = (currentEditingTextRef.current !== undefined ? currentEditingTextRef.current : pendingInsert.text).trim();
      if (currentText) {
        // Stick current text right where it is, then place a fresh box at the new click!
        handleCommitPendingText(currentText, true);
      } else {
        // Empty box: just move it to the newly clicked location
        const centeredY = Math.max(8, Math.round((y - pendingInsert.fontSize * 0.6) * 10) / 10);
        setPendingInsert((prev) => (prev ? { ...prev, x, y: centeredY, pageNum } : null));
        return;
      }
    }
    setSelectedImage(null);
    setAdjustmentState(null);

    // 1. Gather unique document fonts from editableObjects
    const docFonts = Array.from(
      new Set(
        editableObjects
          .map((o) => cleanPdfFontFamily(o.font?.family))
          .filter(Boolean)
      )
    );

    // 2. Find nearest text object on this page to (x, y) to auto-detect typography
    const pageObjs = editableObjects.filter((o) => (o.pageNumber || 1) === pageNum);
    let nearestObj: EditableText | null = null;
    let minDistance = Infinity;

    for (const obj of pageObjs) {
      const bbox = obj.boundingBox || (obj as any).bounding_box;
      if (!bbox) continue;
      const cx = bbox.x + bbox.width / 2;
      const cy = bbox.y + bbox.height / 2;
      const dist = Math.hypot(x - cx, y - cy);
      if (dist < minDistance) {
        minDistance = dist;
        nearestObj = obj;
      }
    }

    const detectedFam = cleanPdfFontFamily(nearestObj?.font?.family || docFonts[0] || 'Helvetica');
    const detectedSize = nearestObj?.font?.size
      ? Math.min(Math.max(Math.round(nearestObj.font.size * 10) / 10, 8), 72)
      : 14;
    const detectedWeight: 'normal' | 'bold' = nearestObj?.font?.weight === 'bold' ? 'bold' : 'normal';
    let detectedColor = '#000000';
    if (nearestObj?.font?.color && Array.isArray(nearestObj.font.color) && nearestObj.font.color.length >= 3) {
      const rgb = nearestObj.font.color;
      detectedColor = `#${Math.round(rgb[0] * 255).toString(16).padStart(2, '0')}${Math.round(rgb[1] * 255).toString(16).padStart(2, '0')}${Math.round(rgb[2] * 255).toString(16).padStart(2, '0')}`;
    }

    const centeredY = Math.max(8, Math.round((y - detectedSize * 0.6) * 10) / 10);

    setPendingInsert({
      x,
      y: centeredY,
      pageNum,
      text: aiGeneratedText || '',
      fontSize: detectedSize,
      fontWeight: detectedWeight,
      fontFamily: detectedFam,
      color: detectedColor,
      isUnderlined: false,
      detectedFontFamily: detectedFam,
      availableDocumentFonts: docFonts,
      isSameAsPdf: true,
    });
    currentEditingTextRef.current = aiGeneratedText || '';
    setInsertTextSyncKey(0);
    if (aiGeneratedText && onClearAiGeneratedText) {
      onClearAiGeneratedText();
    }
    onActiveEditChange?.(true);
  };

  const handleCommitPendingText = async (overrideText?: string, keepAddMode: boolean = false) => {
    const textToInsert = (overrideText !== undefined ? overrideText : currentEditingTextRef.current || pendingInsert?.text || '').trim();
    if (!pendingInsert || !textToInsert) {
      setPendingInsert(null);
      currentEditingTextRef.current = '';
      onActiveEditChange?.(false);
      if (isAddTextMode && !keepAddMode) {
        onExitAddTextMode?.();
      }
      return;
    }
    const { x, y, pageNum, fontSize, fontWeight, fontFamily, color, isUnderlined: insertUnderlined } = pendingInsert;
    // Direct exact coordinate mapping: text sticks precisely where typed on screen
    const actualX = Math.round(x * 10) / 10;
    const actualY = Math.round(y * 10) / 10;
    setPendingInsert(null);
    currentEditingTextRef.current = '';
    onActiveEditChange?.(false);
    if (isAddTextMode && !keepAddMode) {
      onExitAddTextMode?.();
    }

    const hexToRgb = (hex: string): [number, number, number] => {
      const clean = hex.replace('#', '');
      const r = parseInt(clean.substring(0, 2), 16) / 255;
      const g = parseInt(clean.substring(2, 4), 16) / 255;
      const b = parseInt(clean.substring(4, 6), 16) / 255;
      return [isNaN(r) ? 0 : r, isNaN(g) ? 0 : g, isNaN(b) ? 0 : b];
    };

    const patchId = `insert_${Date.now()}`;
    const lines = textToInsert.split('\n');
    const longestLine = Math.max(...lines.map((l) => l.length), 0);
    const patchFont = {
      family: fontFamily,
      size: fontSize,
      weight: fontWeight,
      color: color ? hexToRgb(color) : ([0, 0, 0] as [number, number, number]),
      style: 'normal' as const,
    };

    setOptimisticPatches((prev) => ({
      ...prev,
      [patchId]: {
        id: patchId,
        pageNum,
        text: textToInsert,
        bbox: {
          x: actualX,
          y: actualY,
          width: Math.max(longestLine * fontSize * 0.58, 20),
          height: lines.length * fontSize * 1.35,
        },
        origin: [actualX, actualY + fontSize * 0.85],
        font: patchFont,
        underlined: Boolean(insertUnderlined),
        baseDoc: pdfDoc,
        createdAt: Date.now(),
      },
    }));

    try {
      if (onInsertText) {
        await onInsertText(textToInsert, actualX, actualY, pageNum, fontSize, fontWeight, fontFamily, color, insertUnderlined);
      }
    } catch {
      setOptimisticPatches((prev) => {
        const next = { ...prev };
        delete next[patchId];
        return next;
      });
      showToast('Failed to insert text', 'error');
    }
  };

  const handleCancelPendingText = () => {
    setPendingInsert(null);
    currentEditingTextRef.current = '';
    onActiveEditChange?.(false);
    if (isAddTextMode) {
      onExitAddTextMode?.();
    }
  };

  // Preserve scroll position across PDF reloads
  const savedScrollTopRef = useRef<number>(0);
  useEffect(() => {
    const viewport = document.getElementById('canvas-viewport');
    if (viewport && viewport.scrollTop > 0) {
      savedScrollTopRef.current = viewport.scrollTop;
    }
  }, [pdfUrl]);

  // Load PDF Document if not provided by parent
  useEffect(() => {
    if (externalPdfDoc) return;
    let isCancelled = false;
    const loadDoc = async () => {
      try {
        const loadingTask = pdfjsLib.getDocument({
          url: pdfUrl,
          disableStream: true,
          disableRange: true,
          disableAutoFetch: false,
          cMapUrl: '/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/standard_fonts/',
          wasmUrl: '/wasm/',
        });
        const doc = await loadingTask.promise;
        if (!isCancelled) {
          setPdfDoc(doc);
          onPdfDocLoaded?.(doc);
          requestAnimationFrame(() => {
            const viewport = document.getElementById('canvas-viewport');
            if (viewport && savedScrollTopRef.current > 0 && Math.abs(viewport.scrollTop - savedScrollTopRef.current) > 30) {
              viewport.scrollTop = savedScrollTopRef.current;
            }
          });
        }
      } catch (err) {
        console.error('Error loading PDF in PDF.js:', err);
      }
    };

    loadDoc();
    return () => {
      isCancelled = true;
    };
  }, [externalPdfDoc, pdfUrl, onPdfDocLoaded]);

  // Ensure viewport stays on currentPage if currentPage > 1
  useEffect(() => {
    if (currentPage > 1) {
      const timer = setTimeout(() => {
        const viewport = document.getElementById('canvas-viewport');
        if (viewport && viewport.scrollTop === 0) {
          const pageEl = document.getElementById(`pdf-page-${currentPage}`);
          if (pageEl) {
            pageEl.scrollIntoView({ behavior: 'auto', block: 'start' });
          }
        }
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [currentPage, pdfDoc]);


  // Auto-scroll to matching overlay on canvas when search match changes
  useEffect(() => {
    if (!activeMatchKey) return;
    const objId = activeMatchKey.split('__occ_')[0];
    const el = document.getElementById(`editable-${objId}`);
    if (el) {
      isProgrammaticScrollRef.current = true;
      el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      const timer = setTimeout(() => {
        isProgrammaticScrollRef.current = false;
      }, 550);
      return () => clearTimeout(timer);
    }
  }, [activeMatchKey]);

  // Continuous Scroll: Track which page is in viewport and update currentPage in Toolbar
  const isProgrammaticScrollRef = useRef<boolean>(false);
  useEffect(() => {
    const viewport = document.getElementById('canvas-viewport');
    if (!viewport || !pages || pages.length <= 1) return;

    let debounceTimer: any;
    const handleScroll = () => {
      if (isProgrammaticScrollRef.current) return;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (isProgrammaticScrollRef.current) return;
        const viewportRect = viewport.getBoundingClientRect();
        const midY = viewportRect.top + viewportRect.height / 2;

        let closestPage = currentPage;
        let minDistance = Infinity;

        pages.forEach((p) => {
          const el = document.getElementById(`pdf-page-${p.page}`);
          if (el) {
            const rect = el.getBoundingClientRect();
            const pageMidY = rect.top + rect.height / 2;
            const distance = Math.abs(midY - pageMidY);
            if (distance < minDistance) {
              minDistance = distance;
              closestPage = p.page;
            }
          }
        });

        if (closestPage !== currentPage) {
          onPageChange?.(closestPage, false);
        }
      }, 70);
    };

    viewport.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      viewport.removeEventListener('scroll', handleScroll);
      clearTimeout(debounceTimer);
    };
  }, [pages, currentPage, onPageChange]);

  // Active in-place editing state
  const isColorModifiedRef = useRef<boolean>(false);
  const origUnderlinedRef = useRef<boolean>(false);
  const origFontWeightRef = useRef<'normal' | 'bold'>('normal');

  // Relocate pending inserted text box position
  const handleRelocatePendingText = (newX: number, newY: number) => {
    setPendingInsert((prev) => (prev ? { ...prev, x: Math.round(newX * 10) / 10, y: Math.round(newY * 10) / 10 } : null));
  };

  // Commit a specific object cleanly without state race conditions
  const commitObject = async (obj: EditableText, newTextVal?: string) => {
    const origText = obj.text;
    const newText = newTextVal !== undefined ? newTextVal : origText;
    const color = isColorModifiedRef.current ? activeColor : undefined;
    const targetId = obj.id;
    const bbox = obj.boundingBox || (obj as any).bounding_box;
    const origin = obj.origin;
    const pageNum = obj.pageNumber || currentPage;
    const origSize = Math.round((obj.font?.size || 10) * 10) / 10;
    const fontSize = activeFontSize !== origSize ? activeFontSize : undefined;
    const origFont = obj.font?.family || 'Helvetica';
    const cleanActiveFont = normalizeCanonicalFontFamily(activeFontFamily);
    const newFontFamily = cleanActiveFont !== origFont ? cleanActiveFont : undefined;
    const isUnderlineModified = isUnderlined !== origUnderlinedRef.current;
    const isWeightModified = activeFontWeight !== origFontWeightRef.current;
    const newFontWeight = isWeightModified ? activeFontWeight : undefined;

    if (origText === newText && !color && fontSize === undefined && !newFontFamily && !isUnderlineModified && !isWeightModified) return;

    const hexToRgb = (hex: string): [number, number, number] => {
      const clean = hex.replace('#', '');
      const r = parseInt(clean.substring(0, 2), 16) / 255;
      const g = parseInt(clean.substring(2, 4), 16) / 255;
      const b = parseInt(clean.substring(4, 6), 16) / 255;
      return [isNaN(r) ? 0 : r, isNaN(g) ? 0 : g, isNaN(b) ? 0 : b];
    };

    const patchId = `patch_${targetId}_${Date.now()}`;
    const patchFont = {
      family: newFontFamily || obj.font?.family,
      size: fontSize !== undefined ? fontSize : obj.font?.size,
      weight: newFontWeight || (obj.font?.weight === 'bold' ? 'bold' : 'normal'),
      color: color ? hexToRgb(color) : obj.font?.color,
      style: obj.font?.style,
    };

    setOptimisticPatches((prev) => ({
      ...prev,
      [patchId]: {
        id: patchId,
        targetId,
        pageNum,
        text: newText,
        bbox: { ...bbox },
        origin: origin ? [origin[0], origin[1]] : undefined,
        font: patchFont,
        underlined: Boolean(isUnderlined),
        baseDoc: pdfDoc,
        createdAt: Date.now(),
      },
    }));

    try {
      await onCommitEdit(origText, newText, color, targetId, bbox, origin, pageNum, isUnderlined, fontSize, newFontFamily, newFontWeight);
    } catch {
      setOptimisticPatches((prev) => {
        const next = { ...prev };
        delete next[patchId];
        return next;
      });
      showToast('Failed to save changes. Please try again.', 'error');
    }
  };

  // Start in-place edit
  const handleStartEdit = (obj: EditableText, selectionRange?: [number, number]) => {
    if (activeObjRef.current && activeObjRef.current.id !== obj.id) {
      const prevObj = activeObjRef.current;
      const prevText = currentEditingTextRef.current;
      activeObjRef.current = null;
      commitObject(prevObj, prevText);
    }
    setActiveSelectionRange(selectionRange);
    if (pendingInsert) {
      const currentText = (currentEditingTextRef.current || pendingInsert.text || '').trim();
      if (currentText) {
        handleCommitPendingText(currentText);
      } else {
        setPendingInsert(null);
      }
    }
    if (isAddTextMode && onExitAddTextMode) {
      onExitAddTextMode();
    }
    isColorModifiedRef.current = false;
    setActiveObj(obj);
    setActiveFontSize(Math.round((obj.font?.size || 10) * 10) / 10);
    setActiveFontFamily(obj.font?.family || 'Helvetica');
    const hasUnderscoreLine =
      Boolean((obj as any).underlined) ||
      obj.font?.style === 'underline';
    setIsUnderlined(hasUnderscoreLine);
    origUnderlinedRef.current = hasUnderscoreLine;

    // Preserve exact original text faithfully without destructive alterations
    const initialText = obj.text;
    setActiveText(initialText);
    setActiveTextSyncKey(0);
    currentEditingTextRef.current = initialText;
    const initialWeight = obj.font?.weight === 'bold' ? 'bold' : 'normal';
    setActiveFontWeight(initialWeight);
    origFontWeightRef.current = initialWeight;

    const origRgb = obj.font.color || [0, 0, 0];
    const origHex = `#${Math.round(origRgb[0] * 255).toString(16).padStart(2, '0')}${Math.round(origRgb[1] * 255).toString(16).padStart(2, '0')}${Math.round(origRgb[2] * 255).toString(16).padStart(2, '0')}`;
    setActiveColor(origHex);
    onActiveEditChange?.(true);
    setSelectedImage(null);
    setAdjustmentState(null);

    // On small screens, keep line visible without jumping or centering the viewport
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      setTimeout(() => {
        const el = document.getElementById(`editable-${obj.id}`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }, 70);
    }
  };

  const handleCommit = async (overrideText?: string) => {
    const objToCommit = activeObjRef.current;
    if (!objToCommit) return;
    activeObjRef.current = null;
    const textToCommit = overrideText !== undefined ? overrideText : currentEditingTextRef.current;

    setActiveObj(null);
    setActiveSelectionRange(undefined);
    currentEditingTextRef.current = '';
    onActiveEditChange?.(false);

    await commitObject(objToCommit, textToCommit);
  };



  const handleDeleteLine = async () => {
    if (!activeObj) return;
    const origText = activeObj.text;
    const targetId = activeObj.id;
    const bbox = activeObj.boundingBox || (activeObj as any).bounding_box;
    const origin = activeObj.origin;
    const pageNum = activeObj.pageNumber || currentPage;

    setActiveObj(null);
    onActiveEditChange?.(false);

    const patchId = `delete_${targetId}_${Date.now()}`;
    setOptimisticPatches((prev) => ({
      ...prev,
      [patchId]: {
        id: patchId,
        targetId,
        pageNum,
        text: '',
        bbox: { ...bbox },
        baseDoc: pdfDoc,
        createdAt: Date.now(),
      },
    }));

    try {
      await onCommitEdit(origText, '', undefined, targetId, bbox, origin, pageNum);
    } catch {
      setOptimisticPatches((prev) => {
        const next = { ...prev };
        delete next[patchId];
        return next;
      });
      showToast('Failed to delete line', 'error');
    }
  };

  const handleRedactLine = async () => {
    if (!activeObj) return;
    const targetId = activeObj.id;
    const bbox = activeObj.boundingBox || (activeObj as any).bounding_box;
    const pageNum = activeObj.pageNumber || currentPage;

    setActiveObj(null);
    onActiveEditChange?.(false);

    const patchId = `redact_${targetId}_${Date.now()}`;
    setOptimisticPatches((prev) => ({
      ...prev,
      [patchId]: {
        id: patchId,
        targetId,
        pageNum,
        text: '',
        bbox: { ...bbox },
        baseDoc: pdfDoc,
        createdAt: Date.now(),
      },
    }));

    try {
      if (onRedactArea) {
        await onRedactArea(bbox, pageNum);
      }
    } catch {
      setOptimisticPatches((prev) => {
        const next = { ...prev };
        delete next[patchId];
        return next;
      });
      showToast('Failed to redact text', 'error');
    }
  };

  // Track active blob URLs outside React state updaters (StrictMode-safe)
  const activeSnapshotUrlRef = useRef<string | null>(null);
  const adjustmentPreviewUrlRef = useRef<string | null>(null);
  const pendingNewImageUrlRef = useRef<string | null>(null);

  useEffect(() => {
    activeSnapshotUrlRef.current = activeSnapshotUrl;
  }, [activeSnapshotUrl]);

  useEffect(() => {
    adjustmentPreviewUrlRef.current = adjustmentState?.previewUrl ?? null;
  }, [adjustmentState?.previewUrl]);

  useEffect(() => {
    pendingNewImageUrlRef.current = pendingNewImage?.previewUrl ?? null;
  }, [pendingNewImage?.previewUrl]);

  // Image Selection with Canvas Snapshot + crisp background native PNG fetch
  const handleSelectImageWithSnapshot = (img: ImageObject, snapshotUrl: string | null) => {
    const seq = ++imageFetchSeqRef.current;
    if (pendingNewImage) {
      revokeBlobUrl(pendingNewImageUrlRef.current);
      setPendingNewImage(null);
    }
    revokeBlobUrl(adjustmentPreviewUrlRef.current);
    revokeBlobUrl(activeSnapshotUrlRef.current);

    setSelectedImage(img);
    setActiveSnapshotUrl(snapshotUrl);
    setAdjustmentState({
      x: img.boundingBox.x,
      y: img.boundingBox.y,
      width: img.boundingBox.width,
      height: img.boundingBox.height,
      replacementFile: null,
      previewUrl: null,
      cropBox: null,
      isModified: false,
    });
    setActiveObj(null);

    if (sessionId) {
      const targetPage = img.pageNumber || currentPage;
      const url = getPdfImageUrl(sessionId, targetPage, img.xref ?? 0, img.boundingBox);
      fetch(url)
        .then((res) => (res.ok ? res.blob() : null))
        .then((blob) => {
          if (!blob || seq !== imageFetchSeqRef.current) return;
          const cleanUrl = URL.createObjectURL(blob);
          registerBlobUrl(cleanUrl);
          revokeBlobUrl(activeSnapshotUrlRef.current);
          activeSnapshotUrlRef.current = cleanUrl;
          setActiveSnapshotUrl(cleanUrl);
        })
        .catch(() => {
          // Keep canvas snapshot fallback silently
        });
    }
  };

  // Shared pointer drag & proportional resize helper for selected and newly added images
  const startImageBoxDrag = (
    e: React.PointerEvent,
    dragType: 'move' | 'nw' | 'ne' | 'se' | 'sw',
    initialBox: { x: number; y: number; width: number; height: number },
    onUpdate: (nextBox: { x: number; y: number; width: number; height: number }) => void
  ) => {
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const aspect = Math.max(0.1, initialBox.width / (initialBox.height || 1));

    const handlePointerMove = (moveEvt: PointerEvent) => {
      const deltaX = (moveEvt.clientX - startClientX) / scale;
      const deltaY = (moveEvt.clientY - startClientY) / scale;

      let nextX = initialBox.x;
      let nextY = initialBox.y;
      let nextW = initialBox.width;
      let nextH = initialBox.height;

      if (dragType === 'move') {
        nextX = Math.round((initialBox.x + deltaX) * 10) / 10;
        nextY = Math.round((initialBox.y + deltaY) * 10) / 10;
      } else if (dragType === 'se') {
        nextW = Math.max(15, Math.round((initialBox.width + deltaX) * 10) / 10);
        nextH = Math.max(10, Math.round((nextW / aspect) * 10) / 10);
      } else if (dragType === 'sw') {
        const maxDelta = initialBox.width - 15;
        const clamped = Math.min(maxDelta, deltaX);
        nextX = Math.round((initialBox.x + clamped) * 10) / 10;
        nextW = Math.max(15, Math.round((initialBox.width - clamped) * 10) / 10);
        nextH = Math.max(10, Math.round((nextW / aspect) * 10) / 10);
      } else if (dragType === 'ne') {
        nextW = Math.max(15, Math.round((initialBox.width + deltaX) * 10) / 10);
        nextH = Math.max(10, Math.round((nextW / aspect) * 10) / 10);
        nextY = Math.round((initialBox.y + initialBox.height - nextH) * 10) / 10;
      } else if (dragType === 'nw') {
        const maxDelta = initialBox.width - 15;
        const clamped = Math.min(maxDelta, deltaX);
        nextX = Math.round((initialBox.x + clamped) * 10) / 10;
        nextW = Math.max(15, Math.round((initialBox.width - clamped) * 10) / 10);
        nextH = Math.max(10, Math.round((nextW / aspect) * 10) / 10);
        nextY = Math.round((initialBox.y + initialBox.height - nextH) * 10) / 10;
      }

      onUpdate({ x: nextX, y: nextY, width: nextW, height: nextH });
    };

    const handlePointerUp = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
  };

  // Interactive Drag & Proportional Resize Pointer Listener
  const handlePointerDownImage = (
    e: React.PointerEvent,
    dragType: 'move' | 'nw' | 'ne' | 'se' | 'sw'
  ) => {
    e.stopPropagation();
    e.preventDefault();
    if (!adjustmentState) return;
    startImageBoxDrag(e, dragType, adjustmentState, (nextBox) => {
      setAdjustmentState((prev) => (prev ? { ...prev, ...nextBox, isModified: true } : null));
    });
  };

  const handlePointerDownNewImage = (
    e: React.PointerEvent,
    dragType: 'move' | 'nw' | 'ne' | 'se' | 'sw'
  ) => {
    e.stopPropagation();
    e.preventDefault();
    if (!pendingNewImage) return;
    startImageBoxDrag(e, dragType, pendingNewImage, (nextBox) => {
      setPendingNewImage((prev) => (prev ? { ...prev, ...nextBox } : null));
    });
  };

  const handleResetAdjustment = () => {
    if (!selectedImage) return;
    revokeBlobUrl(adjustmentState?.previewUrl);
    setAdjustmentState({
      x: selectedImage.boundingBox.x,
      y: selectedImage.boundingBox.y,
      width: selectedImage.boundingBox.width,
      height: selectedImage.boundingBox.height,
      replacementFile: null,
      previewUrl: null,
      cropBox: null,
      isModified: false,
    });
  };

  const handleCancelSelectedImage = useCallback(() => {
    imageFetchSeqRef.current++;
    revokeBlobUrl(adjustmentState?.previewUrl);
    revokeBlobUrl(activeSnapshotUrl);
    setSelectedImage(null);
    setAdjustmentState(null);
    setActiveSnapshotUrl(null);
  }, [activeSnapshotUrl, adjustmentState?.previewUrl, revokeBlobUrl]);

  const handleCancelNewImage = useCallback(() => {
    revokeBlobUrl(pendingNewImage?.previewUrl);
    setPendingNewImage(null);
  }, [pendingNewImage?.previewUrl, revokeBlobUrl]);

  const handleSaveAdjustment = async () => {
    if (!selectedImage || !adjustmentState) return;
    try {
      const pageNum = selectedImage.pageNumber || currentPage;
      let ok: boolean | void = true;
      if (onAdjustImage) {
        ok = await onAdjustImage(
          selectedImage.boundingBox,
          {
            x: adjustmentState.x,
            y: adjustmentState.y,
            width: adjustmentState.width,
            height: adjustmentState.height,
          },
          adjustmentState.replacementFile,
          adjustmentState.cropBox,
          pageNum
        );
      } else if (adjustmentState.replacementFile && onReplaceImage) {
        await onReplaceImage(selectedImage.boundingBox, adjustmentState.replacementFile as File);
      }
      if (ok !== false) {
        handleCancelSelectedImage();
      }
    } catch {
      showToast('Failed to save image changes. Please try again.', 'error');
    }
  };

  const handleSaveNewImage = async () => {
    if (!pendingNewImage || !onInsertImage) return;
    try {
      const ok = await onInsertImage(
        pendingNewImage.pageNum,
        {
          x: pendingNewImage.x,
          y: pendingNewImage.y,
          width: pendingNewImage.width,
          height: pendingNewImage.height,
        },
        pendingNewImage.file
      );
      if (ok !== false) {
        handleCancelNewImage();
      }
    } catch {
      showToast('Failed to insert image. Please try again.', 'error');
    }
  };

  const handleApplyCrop = (
    croppedBlob: Blob,
    cropBoxData: CropBoxData,
    croppedAspect?: number,
    meta?: { rotation: number }
  ) => {
    const preview = URL.createObjectURL(croppedBlob);
    registerBlobUrl(preview);
    const rot = meta?.rotation || 0;

    if (pendingNewImage) {
      revokeBlobUrl(pendingNewImageUrlRef.current);
      pendingNewImageUrlRef.current = preview;
      setPendingNewImage((prev) => {
        if (!prev) return null;
        const nextBox = computeCroppedPdfBox(prev, cropBoxData, croppedAspect, rot);
        return {
          ...prev,
          ...nextBox,
          file: croppedBlob,
          previewUrl: preview,
          cropBox: cropBoxData,
        };
      });
      setIsCropModalOpen(false);
      return;
    }

    revokeBlobUrl(adjustmentPreviewUrlRef.current);
    adjustmentPreviewUrlRef.current = preview;
    setAdjustmentState((prev) => {
      if (!prev) return null;
      const nextBox = computeCroppedPdfBox(prev, cropBoxData, croppedAspect, rot);
      return {
        ...prev,
        ...nextBox,
        replacementFile: croppedBlob,
        previewUrl: preview,
        cropBox: cropBoxData,
        isModified: true,
      };
    });
    setIsCropModalOpen(false);
  };

  // Image deletion
  const handleDeleteSelectedImage = async () => {
    if (!selectedImage || !onDeleteImage) return;
    try {
      const pageNum = (selectedImage as any).pageNumber || currentPage;
      await onDeleteImage(selectedImage.boundingBox, pageNum);
      handleCancelSelectedImage();
    } catch {
      showToast('Failed to delete image', 'error');
    }
  };

  const handleImageFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (imageFileInputRef.current) imageFileInputRef.current.value = '';
    if (!file || (!selectedImage && !pendingNewImage)) return;

    try {
      const { uploadFile, previewUrl, aspect } = await prepareImageForPdf(file);
      registerBlobUrl(previewUrl);

      if (pendingNewImage) {
        revokeBlobUrl(pendingNewImageUrlRef.current);
        pendingNewImageUrlRef.current = previewUrl;
        setPendingNewImage((prev) => {
          if (!prev) return null;
          const nextH =
            aspect > 0 ? Math.max(12, Math.round((prev.width / aspect) * 10) / 10) : prev.height;
          return {
            ...prev,
            height: nextH,
            file: uploadFile,
            previewUrl,
            cropBox: null,
          };
        });
        return;
      }

      revokeBlobUrl(adjustmentPreviewUrlRef.current);
      adjustmentPreviewUrlRef.current = previewUrl;
      setAdjustmentState((prev) => {
        if (!prev) return null;
        const nextH =
          aspect > 0 ? Math.max(12, Math.round((prev.width / aspect) * 10) / 10) : prev.height;
        return {
          ...prev,
          height: nextH,
          replacementFile: uploadFile,
          previewUrl,
          cropBox: null,
          isModified: true,
        };
      });
    } catch (err: any) {
      showToast(err?.message || 'Could not load image file.', 'error');
    }
  };

  const handleNewImageFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (newImageFileInputRef.current) newImageFileInputRef.current.value = '';
    if (!file) return;

    try {
      const { uploadFile, previewUrl, aspect } = await prepareImageForPdf(file);
      registerBlobUrl(previewUrl);

      const activePageMeta =
        pages?.find((p) => p.page === currentPage) || { page: currentPage, width: 595.28, height: 841.89 };
      const pageW = activePageMeta.width || 595.28;
      const pageH = activePageMeta.height || 841.89;

      let defaultW = Math.round(Math.min(pageW * 0.34, 210));
      let defaultH = Math.round((defaultW / Math.max(0.1, aspect)) * 10) / 10;
      const maxH = pageH * 0.42;
      if (defaultH > maxH) {
        defaultH = Math.round(maxH);
        defaultW = Math.max(24, Math.round(defaultH * aspect * 10) / 10);
      }

      const defaultX = Math.max(12, Math.round(((pageW - defaultW) / 2) * 10) / 10);
      const defaultY = Math.max(24, Math.round((pageH * 0.22) * 10) / 10);

      handleCancelSelectedImage();
      setActiveObj(null);
      setPendingInsert(null);
      onExitAddTextMode?.();

      setPendingNewImage({
        pageNum: currentPage,
        x: defaultX,
        y: defaultY,
        width: defaultW,
        height: defaultH,
        file: uploadFile,
        previewUrl,
        cropBox: null,
      });
    } catch (err: any) {
      showToast(err?.message || 'Could not load image file.', 'error');
    }
  };

  useEffect(() => {
    const handleEscImage = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isCropModalOpen) return;
      if (pendingNewImage) {
        handleCancelNewImage();
      } else if (selectedImage) {
        handleCancelSelectedImage();
      }
    };
    window.addEventListener('keydown', handleEscImage);
    return () => window.removeEventListener('keydown', handleEscImage);
  }, [
    isCropModalOpen,
    pendingNewImage,
    selectedImage,
    handleCancelNewImage,
    handleCancelSelectedImage,
  ]);

  // Determine list of pages to render
  const numPages = totalPages || pages?.length || 1;
  const pageList: PageMeta[] = pages && pages.length > 0
    ? pages
    : Array.from({ length: numPages }, (_, i) => ({
        page: i + 1,
        width: 595.28,
        height: 841.89,
        rotation: 0,
      }));

  // Notice for scanned/image pages without selectable text
  const isScannedNoticeVisible =
    !isProcessing &&
    pdfDoc != null &&
    editableObjects.length === 0 &&
    !dismissedScannedPages.has(currentPage);

  return (
    <div className="pdf-viewer-root">
      {/* 1. Contextual Text Formatting Subbar for Editing Existing Text */}
      {activeObj && (
        <TextFormattingSubbar
          key={activeObj.id}
          mode="edit"
          fontFamily={activeFontFamily}
          onFontFamilyChange={(fam) => setActiveFontFamily(fam)}
          fontSize={activeFontSize}
          onFontSizeChange={(size) => setActiveFontSize(size)}
          isBold={activeFontWeight === 'bold'}
          onToggleBold={() => setActiveFontWeight((w) => (w === 'bold' ? 'normal' : 'bold'))}
          isUnderlined={isUnderlined}
          onToggleUnderline={() => setIsUnderlined((u) => !u)}
          color={activeColor}
          onColorChange={(col) => {
            isColorModifiedRef.current = true;
            setActiveColor(col);
          }}
          onCommit={() => handleCommit(currentEditingTextRef.current)}
          onCancel={() => {
            setActiveObj(null);
            onActiveEditChange?.(false);
          }}
          onDelete={handleDeleteLine}
          onRedact={handleRedactLine}
          isSubmitting={isProcessing}
          detectedFontFamily={activeObj.font?.family}
          onGetAiSuggestions={sessionId ? handleGetAiSuggestions : undefined}
          onApplyAiSuggestion={(suggestion) => {
            setActiveText(suggestion);
            currentEditingTextRef.current = suggestion;
            setActiveTextSyncKey((k) => k + 1);
          }}
        />
      )}

      {/* 2. Contextual Text Formatting Subbar for Inserting New Text */}
      {pendingInsert && (
        <TextFormattingSubbar
          key="insert"
          mode="insert"
          fontFamily={pendingInsert.fontFamily}
          onFontFamilyChange={(fam) =>
            setPendingInsert((prev) => (prev ? { ...prev, fontFamily: fam } : null))
          }
          fontSize={pendingInsert.fontSize}
          onFontSizeChange={(size) =>
            setPendingInsert((prev) => (prev ? { ...prev, fontSize: size } : null))
          }
          isBold={pendingInsert.fontWeight === 'bold'}
          onToggleBold={() =>
            setPendingInsert((prev) =>
              prev
                ? { ...prev, fontWeight: prev.fontWeight === 'bold' ? 'normal' : 'bold' }
                : null
            )
          }
          isUnderlined={pendingInsert.isUnderlined}
          onToggleUnderline={() =>
            setPendingInsert((prev) =>
              prev ? { ...prev, isUnderlined: !prev.isUnderlined } : null
            )
          }
          color={pendingInsert.color}
          onColorChange={(col) =>
            setPendingInsert((prev) => (prev ? { ...prev, color: col } : null))
          }
          onCommit={() => handleCommitPendingText(currentEditingTextRef.current)}
          onCancel={handleCancelPendingText}
          isSubmitting={isProcessing}
          detectedFontFamily={pendingInsert.detectedFontFamily}
          onGetAiSuggestions={sessionId ? handleGetAiSuggestions : undefined}
          onApplyAiSuggestion={(suggestion) => {
            setPendingInsert((prev) => (prev ? { ...prev, text: suggestion } : null));
            currentEditingTextRef.current = suggestion;
            setInsertTextSyncKey((k) => k + 1);
          }}
        />
      )}

      {/* 3. Default Document Action Subbar (Desktop only) */}
      {!isMobile && !activeObj && !selectedImage && !pendingInsert && !pendingNewImage && (
        <div
          className="pdf-editor-subbar pdf-default-subbar"
          id="pdf-default-subbar"
        >
          <div className="editor-subbar-left">
            {onToggleAddText && (
              <button
                type="button"
                className={`btn-subbar-add-text ${isAddTextMode || pendingInsert ? 'active' : ''}`}
                onClick={() => {
                  if (isAddTextMode || pendingInsert) {
                    setPendingInsert(null);
                    currentEditingTextRef.current = '';
                    onActiveEditChange?.(false);
                    if (onExitAddTextMode) onExitAddTextMode();
                    else onToggleAddText();
                  } else {
                    onToggleAddText();
                  }
                }}
                id="btn-subbar-add-text"
                aria-label="Add text"
                title="Add Text (Shortcut: T)"
              >
                <Type size={14} />
                <span>Add Text</span>
              </button>
            )}

            {onOpenAiReview && (
              <button
                type="button"
                className="btn-subbar-ai-review"
                onClick={onOpenAiReview}
                id="btn-subbar-ai-review"
                aria-label="AI Read and Rewrite PDF"
                title="AI reads PDF, generates suggestions, and rewrites after your approval"
              >
                <Wand2 size={14} />
                <span>AI Rewrite PDF</span>
              </button>
            )}

            {onInsertImage && (
              <button
                type="button"
                className="btn-subbar-add-text"
                onClick={() => {
                  setPendingInsert(null);
                  onExitAddTextMode?.();
                  newImageFileInputRef.current?.click();
                }}
                id="btn-subbar-add-image"
                aria-label="Add image"
                title="Insert a new image onto the current page"
              >
                <ImageIcon size={14} />
                <span>Add Image</span>
              </button>
            )}

            <div className="subbar-divider" />

            <span className="subbar-idle-hint">
              {isAddTextMode
                ? 'Click anywhere on the page to place text · Esc to exit'
                : 'Click any text or image to edit · Add Text or Image from the bar'}
            </span>
          </div>

          <div className="editor-subbar-right">
            {isAddTextMode && onExitAddTextMode && (
              <button
                type="button"
                className="subbar-btn subbar-btn-cancel"
                onClick={onExitAddTextMode}
              >
                Cancel
              </button>
            )}
          </div>
        </div>
      )}

      {/* Docked Contextual Subbar for Image Adjustment / Insertion */}
      {selectedImage && !pendingNewImage && (
        <ImageEditorSubbar
          mode="edit"
          selectedImage={selectedImage}
          adjustmentState={adjustmentState}
          onOpenCrop={() => setIsCropModalOpen(true)}
          onReplaceClick={() => imageFileInputRef.current?.click()}
          onReset={handleResetAdjustment}
          onDelete={handleDeleteSelectedImage}
          onSave={handleSaveAdjustment}
          onCancel={handleCancelSelectedImage}
          isSubmitting={isProcessing}
        />
      )}

      {pendingNewImage && (
        <ImageEditorSubbar
          mode="insert"
          adjustmentState={{ ...pendingNewImage, isModified: true }}
          onOpenCrop={() => setIsCropModalOpen(true)}
          onReplaceClick={() => imageFileInputRef.current?.click()}
          onSave={handleSaveNewImage}
          onCancel={handleCancelNewImage}
          isSubmitting={isProcessing}
        />
      )}

      {/* Hidden Image Upload Inputs */}
      <input
        ref={imageFileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,image/svg+xml"
        style={{ display: 'none' }}
        onChange={handleImageFileChange}
      />
      <input
        ref={newImageFileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,image/svg+xml"
        style={{ display: 'none' }}
        onChange={handleNewImageFileChange}
      />

      {/* Image Crop Modal */}
      <ImageCropModal
        isOpen={isCropModalOpen}
        imageUrl={
          pendingNewImage
            ? pendingNewImage.previewUrl
            : adjustmentState?.previewUrl || activeSnapshotUrl || ''
        }
        onClose={() => setIsCropModalOpen(false)}
        onApplyCrop={handleApplyCrop}
      />

      {/* Main Continuous Document Viewport (Google Drive style continuous scrolling) */}
      <div
        className="canvas-viewport"
        id="canvas-viewport"
        onClick={() => {
          if (activeObjRef.current) {
            handleCommit();
          }
          if (!adjustmentState?.isModified && !pendingNewImage) {
            handleCancelSelectedImage();
          }
        }}
      >
        {/* Top Activity Progress Bar */}
        {isProcessing && <div className="canvas-top-progress-bar" />}

        {/* Scanned / Image PDF Notice Banner */}
        {isScannedNoticeVisible && (
          <div className="scanned-pdf-banner" role="status" onClick={(e) => e.stopPropagation()}>
            <span className="scanned-pdf-icon">📄</span>
            <span className="scanned-pdf-text">
              <strong>Scanned document notice:</strong> No selectable text found on this page. Vector PDF editing requires selectable text.
            </span>
            <button
              type="button"
              className="scanned-pdf-dismiss"
              onClick={(e) => {
                e.stopPropagation();
                setDismissedScannedPages((prev) => new Set(prev).add(currentPage));
              }}
              title="Dismiss notice"
              aria-label="Dismiss notice"
            >
              ×
            </button>
          </div>
        )}

        {/* Continuous Multi-Page Column */}
        <div className="pdf-continuous-scroll-column">
          {pageList.map((pMeta) => (
            <PdfPageItem
              key={pMeta.page}
              pageNum={pMeta.page}
              pageMeta={pMeta}
              totalPages={pageList.length}
              pdfDoc={pdfDoc}
              scale={scale}
              editableObjects={editableObjects}
              imageObjects={imageObjects}
              activeObj={activeObj}
              activeText={activeText}
              activeColor={activeColor}
              activeFontSize={activeFontSize}
              activeFontFamily={activeFontFamily}
              activeFontWeight={activeFontWeight}
              onLiveTextChange={(txt) => { currentEditingTextRef.current = txt; }}
              selectedImage={selectedImage}
              adjustmentState={adjustmentState}
              activeSnapshotUrl={activeSnapshotUrl}
              pendingNewImage={pendingNewImage}
              onPointerDownNewImage={handlePointerDownNewImage}
              activeMatchKey={activeMatchKey || null}
              allSearchMatchIds={allSearchMatchIds}
              searchQuery={searchQuery}
              activeSelectionRange={activeSelectionRange}
              optimisticPatches={Object.values(optimisticPatches)}
              onPageCanvasPainted={handlePageCanvasPainted}
              activeTextSyncKey={activeTextSyncKey}
              insertTextSyncKey={insertTextSyncKey}
              onStartEdit={handleStartEdit}
              onSelectImageWithSnapshot={handleSelectImageWithSnapshot}
              onPointerDownImage={handlePointerDownImage}
              isAddTextMode={isAddTextMode}
              isUnderlined={isUnderlined}
              pendingInsert={pendingInsert}
              modifiedPage={modifiedPage}
              onNewTextBoxRequest={handleNewTextBoxRequest}
              onCommitPendingText={handleCommitPendingText}
              onCancelPendingText={handleCancelPendingText}
              onRelocatePendingText={handleRelocatePendingText}
              onCommitEdit={handleCommit}
              onCancelEdit={() => {
                setActiveObj(null);
                setActiveSelectionRange(undefined);
                onActiveEditChange?.(false);
              }}
            />
          ))}
        </div>
      </div>
    </div>
  );
};

