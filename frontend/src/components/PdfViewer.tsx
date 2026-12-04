import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
// @ts-ignore
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { EditableText, ImageObject, PageMeta } from '../types/pdf';
import { TextFormattingSubbar } from './TextFormattingSubbar';
import { InlineTextEditor } from './InlineTextEditor';
import { AddTextBox } from './AddTextBox';
import { ImageEditorSubbar } from './ImageEditorSubbar';
import { ImageCropModal } from './ImageCropModal';
import { Image as ImageIcon, Type, Wand2 } from 'lucide-react';
import { useToast } from './Toast';
import { getAiSuggestions } from '../services/api';

// Set up worker
pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

// Helper: map font attributes to CSS
const getFontTypography = (font: any) => {
  const clean = (font.family || '').toLowerCase().trim();
  const isBold = font.weight === 'bold' || /bold|heavy|black/i.test(clean);
  const isItalic = font.style === 'italic' || /italic|oblique/i.test(clean);

  let family = 'sans-serif';
  if (/times|georgia|serif|garamond|minion/i.test(clean)) {
    family = '"Times New Roman", Times, Georgia, serif';
  } else if (/helvetica|arial|sans/i.test(clean)) {
    family = 'Arial, Helvetica, sans-serif';
  } else if (/courier|mono|code|consolas/i.test(clean)) {
    family = '"Courier New", Courier, monospace';
  } else if (/segoe/i.test(clean)) {
    family = '"Segoe UI", Tahoma, sans-serif';
  } else if (/georgia/i.test(clean)) {
    family = 'Georgia, serif';
  }

  return {
    family,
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
  cropBox: any | null;
  isModified: boolean;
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


// Helper to find exact word boundaries at click position on an overlay
const getWordRangeAtRatio = (text: string, ratio: number): [number, number] => {
  if (!text || text.length === 0) return [0, 0];
  const clampedRatio = Math.max(0, Math.min(1, ratio));
  const estCharIdx = Math.max(0, Math.min(text.length - 1, Math.round(clampedRatio * (text.length - 1))));

  let idx = estCharIdx;
  const isWordChar = (c: string) => /\S/.test(c);
  if (!isWordChar(text[idx])) {
    if (idx > 0 && isWordChar(text[idx - 1])) {
      idx = idx - 1;
    } else if (idx < text.length - 1 && isWordChar(text[idx + 1])) {
      idx = idx + 1;
    }
  }

  let start = idx;
  while (start > 0 && isWordChar(text[start - 1])) {
    start--;
  }

  let end = idx;
  while (end < text.length && isWordChar(text[end])) {
    end++;
  }

  // Trim trailing punctuation like comma, dot, colon, semicolon if attached to the word
  if (end > start + 1 && /[.,;:!?)]$/.test(text.substring(start, end))) {
    end--;
  }

  return [start, end];
};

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
    if (
      isRendered &&
      renderedDocRef.current !== pdfDoc &&
      renderedScaleRef.current === scale &&
      renderedRotationRef.current === (pageMeta?.rotation ?? 0) &&
      modifiedPage !== null &&
      modifiedPage !== undefined &&
      modifiedPage !== pageNum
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
  }, [isNearViewport, pdfDoc, pageNum, scale, pageMeta?.rotation, modifiedPage]);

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

        const isMovedOrReplaced = isSelected && (
          Math.abs(curX - bbox.x) > 0.5 ||
          Math.abs(curY - bbox.y) > 0.5 ||
          Math.abs(curW - bbox.width) > 0.5 ||
          Math.abs(curH - bbox.height) > 0.5 ||
          Boolean(adjustmentState?.replacementFile)
        );

        return (
          <React.Fragment key={img.id}>
            {/* White cover mask over original location to prevent ghosting/double-image bleed-through when moved or replaced */}
            {isMovedOrReplaced && (
              <div
                style={{
                  position: 'absolute',
                  left: `${bbox.x * scale}px`,
                  top: `${bbox.y * scale}px`,
                  width: `${bbox.width * scale}px`,
                  height: `${bbox.height * scale}px`,
                  background: '#ffffff',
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
                background: isSelected ? '#ffffff' : undefined,
                boxSizing: 'border-box',
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (!isSelected) {
                  // Capture snapshot of this logo from the rendered canvas for smooth dragging/cropping
                  let snap: string | null = null;
                  const canvas = canvasRef.current;
                  if (canvas) {
                    try {
                      const dpr = window.devicePixelRatio || 1;
                      const sx = bbox.x * scale * dpr;
                      const sy = bbox.y * scale * dpr;
                      const sw = bbox.width * scale * dpr;
                      const sh = bbox.height * scale * dpr;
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
              {/* Visual preview of moving / replaced / cropped logo */}
              {isSelected && (adjustmentState?.previewUrl || activeSnapshotUrl) && (
                <img
                  src={adjustmentState?.previewUrl || activeSnapshotUrl || ''}
                  alt="Logo preview"
                  style={{
                    width: '100%',
                    height: '100%',
                    objectFit: 'contain',
                    pointerEvents: 'none',
                    background: '#ffffff',
                    borderRadius: '2px',
                    display: 'block',
                  }}
                  draggable={false}
                />
              )}

              <div className="image-badge">
                <ImageIcon size={10} />
                <span>Logo</span>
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
                  left: `${bboxLeft - 2}px`,
                  top: `${bboxTop - 2}px`,
                  width: `${bboxWidth + 4}px`,
                  height: `${bboxHeight + 4}px`,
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

        const isOptimistic = Boolean((obj as any)._isOptimistic);
        const typo = getFontTypography(obj.font || {});

        const optFontSizePx = (obj.font?.size || 12) * scale;
        const optBaselineOffset = (obj as any).origin
          ? (((obj as any).origin[1] * scale) - bboxTop)
          : (bboxHeight * 0.80);
        const optPaddingTop = Math.max(0, Math.round((optBaselineOffset - (optFontSizePx * 0.78)) * 10) / 10);

        return (
          <React.Fragment key={obj.id}>
            {isOptimistic && (
              <div
                className="optimistic-text-patch"
                style={{
                  position: 'absolute',
                  left: `${bboxLeft}px`,
                  top: `${bboxTop}px`,
                  minWidth: `${bboxWidth}px`,
                  height: `${bboxHeight}px`,
                  lineHeight: `${optFontSizePx}px`,
                  paddingTop: `${optPaddingTop}px`,
                  paddingLeft: '1px',
                  backgroundColor: '#ffffff',
                  zIndex: 24,
                  pointerEvents: 'none',
                  display: 'block',
                  margin: 0,
                  boxSizing: 'border-box',
                  overflow: 'visible',
                  whiteSpace: 'pre',
                  fontSize: `${optFontSizePx}px`,
                  fontFamily: typo.family,
                  fontWeight: typo.fontWeight,
                  fontStyle: typo.fontStyle,
                  textDecoration: (obj as any).underlined ? 'underline' : 'none',
                  color: obj.font?.color
                    ? `rgb(${Math.round(obj.font.color[0] * 255)}, ${Math.round(obj.font.color[1] * 255)}, ${Math.round(obj.font.color[2] * 255)})`
                    : '#000000',
                }}
              >
                {obj.text}
              </div>
            )}
            <div
              className={`editable-span-overlay ${isActiveLine ? 'search-match-active' : ''} ${isMatching ? 'search-match-other' : ''}`}
              style={{
                position: 'absolute',
                left: `${bboxLeft}px`,
                top: `${bboxTop}px`,
                width: `${Math.max(bboxWidth, 24)}px`,
                height: `${bboxHeight}px`,
                zIndex: 25,
                pointerEvents: 'auto',
              }}
            onClick={(e) => {
              if (touchHandledRef.current) return;
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              const clickX = e.clientX - rect.left;
              const ratio = rect.width > 0 ? Math.max(0, Math.min(1, clickX / rect.width)) : 0;
              const charIdx = Math.round(ratio * (obj.text?.length || 0));
              onStartEdit(obj, [charIdx, charIdx]);
            }}
            onDoubleClick={(e) => {
              if (touchHandledRef.current) return;
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              const clickX = e.clientX - rect.left;
              const ratio = rect.width > 0 ? Math.max(0, Math.min(1, clickX / rect.width)) : 0;
              const wordRange = getWordRangeAtRatio(obj.text, ratio);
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
          const lines = patch.text.split('\n');
          const lineCount = Math.max(lines.length, 1);
          const estCharWidth = fontSizePx * 0.58;
          const longestLineLen = Math.max(...lines.map((l) => l.length), 0);
          const estTextWidth = longestLineLen * estCharWidth;
          const coverWidth = Math.max(width, estTextWidth);

          const baselineOffset = patch.origin
            ? ((patch.origin[1] - patch.bbox.y) * scale)
            : (lineCount > 1 ? (height / lineCount * 0.80) : (height * 0.80));
          const patchPaddingTop = lineCount > 1
            ? 0
            : Math.max(0, Math.round((baselineOffset - (fontSizePx * 0.78)) * 10) / 10);
          const computedLineHeight = lineCount > 1 ? `${height / lineCount}px` : `${fontSizePx}px`;

          return (
            <div
              key={patch.id}
              className="optimistic-text-patch"
              style={{
                position: 'absolute',
                left: `${left}px`,
                top: `${top}px`,
                minWidth: `${coverWidth}px`,
                height: `${height}px`,
                lineHeight: computedLineHeight,
                paddingTop: `${patchPaddingTop}px`,
                paddingLeft: '1px',
                paddingRight: '1px',
                paddingBottom: 0,
                backgroundColor: patch.id.startsWith('insert_') ? 'transparent' : '#ffffff',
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
          onLiveChange={onLiveTextChange}
          onCommit={(txt) => onCommitPendingText?.(txt)}
          onCancel={() => onCancelPendingText?.()}
          onRelocate={(newX, newY) => {
            onRelocatePendingText?.(newX, newY);
          }}
        />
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
  onReplaceImage?: (boundingBox: any, file: File) => Promise<void>;
  onAdjustImage?: (
    originalBoundingBox: any,
    newBoundingBox: any,
    file?: File | Blob | null,
    cropBox?: any,
    pageNumber?: number
  ) => Promise<void>;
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
      const currentText = currentEditingTextRef.current !== undefined ? currentEditingTextRef.current : pendingInsert.text;
      // Relocate box to newly clicked location preserving whatever the user typed!
      setPendingInsert((prev) => (prev ? { ...prev, x, y, pageNum, text: currentText } : null));
      return;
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

    setPendingInsert({
      x,
      y,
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

  const handleCommitPendingText = async (overrideText?: string) => {
    const textToInsert = (overrideText !== undefined ? overrideText : currentEditingTextRef.current || pendingInsert?.text || '').trim();
    if (!pendingInsert || !textToInsert) {
      setPendingInsert(null);
      currentEditingTextRef.current = '';
      onActiveEditChange?.(false);
      if (isAddTextMode) {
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
    if (isAddTextMode) {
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
    const newFontFamily = activeFontFamily !== origFont ? activeFontFamily : undefined;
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
    if (activeObj && activeObj.id !== obj.id) {
      const prevObj = activeObj;
      const prevText = currentEditingTextRef.current || activeText;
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
    if (!activeObj) return;
    const objToCommit = activeObj;
    const textToCommit = overrideText !== undefined ? overrideText : (currentEditingTextRef.current || activeText);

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

  // Image Selection with Canvas Snapshot
  const handleSelectImageWithSnapshot = (img: ImageObject, snapshotUrl: string | null) => {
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
  };

  // Interactive Drag & Proportional Resize Pointer Listener
  const handlePointerDownImage = (
    e: React.PointerEvent,
    dragType: 'move' | 'nw' | 'ne' | 'se' | 'sw'
  ) => {
    e.stopPropagation();
    e.preventDefault();
    if (!adjustmentState) return;

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const initialBox = {
      x: adjustmentState.x,
      y: adjustmentState.y,
      width: adjustmentState.width,
      height: adjustmentState.height,
    };
    const aspect = Math.max(0.1, initialBox.width / (initialBox.height || 1));

    const handlePointerMove = (moveEvt: PointerEvent) => {
      const deltaX = (moveEvt.clientX - startClientX) / scale;
      const deltaY = (moveEvt.clientY - startClientY) / scale;

      setAdjustmentState((prev) => {
        if (!prev) return null;
        let nextX = initialBox.x;
        let nextY = initialBox.y;
        let nextW = initialBox.width;
        let nextH = initialBox.height;

        if (dragType === 'move') {
          nextX = Math.round((initialBox.x + deltaX) * 10) / 10;
          nextY = Math.round((initialBox.y + deltaY) * 10) / 10;
        } else if (dragType === 'se') {
          // Bottom-Right handle
          nextW = Math.max(15, Math.round((initialBox.width + deltaX) * 10) / 10);
          nextH = Math.max(10, Math.round((nextW / aspect) * 10) / 10);
        } else if (dragType === 'sw') {
          // Bottom-Left handle
          const maxDelta = initialBox.width - 15;
          const clamped = Math.min(maxDelta, deltaX);
          nextX = Math.round((initialBox.x + clamped) * 10) / 10;
          nextW = Math.max(15, Math.round((initialBox.width - clamped) * 10) / 10);
          nextH = Math.max(10, Math.round((nextW / aspect) * 10) / 10);
        } else if (dragType === 'ne') {
          // Top-Right handle
          nextW = Math.max(15, Math.round((initialBox.width + deltaX) * 10) / 10);
          nextH = Math.max(10, Math.round((nextW / aspect) * 10) / 10);
          nextY = Math.round((initialBox.y + initialBox.height - nextH) * 10) / 10;
        } else if (dragType === 'nw') {
          // Top-Left handle
          const maxDelta = initialBox.width - 15;
          const clamped = Math.min(maxDelta, deltaX);
          nextX = Math.round((initialBox.x + clamped) * 10) / 10;
          nextW = Math.max(15, Math.round((initialBox.width - clamped) * 10) / 10);
          nextH = Math.max(10, Math.round((nextW / aspect) * 10) / 10);
          nextY = Math.round((initialBox.y + initialBox.height - nextH) * 10) / 10;
        }

        return {
          ...prev,
          x: nextX,
          y: nextY,
          width: nextW,
          height: nextH,
          isModified: true,
        };
      });
    };

    const handlePointerUp = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
  };

  const handleResetAdjustment = () => {
    if (!selectedImage) return;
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

  const handleSaveAdjustment = async () => {
    if (!selectedImage || !adjustmentState) return;
    try {
      const pageNum = selectedImage.pageNumber || currentPage;
      if (onAdjustImage) {
        await onAdjustImage(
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
      setSelectedImage(null);
      setAdjustmentState(null);
      setActiveSnapshotUrl(null);
    } catch {
      showToast('Failed to save logo changes. Please try again.', 'error');
    }
  };

  const handleApplyCrop = (croppedBlob: Blob, cropBoxData: any) => {
    const preview = URL.createObjectURL(croppedBlob);
    setAdjustmentState((prev) => {
      if (!prev) return null;
      return {
        ...prev,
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
      setSelectedImage(null);
      setAdjustmentState(null);
      setActiveSnapshotUrl(null);
    } catch {
      showToast('Failed to delete image', 'error');
    }
  };

  const handleImageFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !selectedImage) return;
    const preview = URL.createObjectURL(file);
    setAdjustmentState((prev) => {
      if (!prev) return null;
      return {
        ...prev,
        replacementFile: file,
        previewUrl: preview,
        isModified: true,
      };
    });
    if (imageFileInputRef.current) imageFileInputRef.current.value = '';
  };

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
      {!isMobile && !activeObj && !selectedImage && !pendingInsert && (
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

            <div className="subbar-divider" />

            <span className="subbar-idle-hint">
              {isAddTextMode
                ? 'Click or tap anywhere on the document to place text'
                : 'Click any text in the PDF to edit directly'}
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

      {/* Docked Contextual Subbar for Logo / Image Adjustment */}
      {selectedImage && (
        <ImageEditorSubbar
          selectedImage={selectedImage}
          adjustmentState={adjustmentState}
          onOpenCrop={() => setIsCropModalOpen(true)}
          onReplaceClick={() => imageFileInputRef.current?.click()}
          onReset={handleResetAdjustment}
          onDelete={handleDeleteSelectedImage}
          onSave={handleSaveAdjustment}
          onCancel={() => {
            setSelectedImage(null);
            setAdjustmentState(null);
            setActiveSnapshotUrl(null);
          }}
          isSubmitting={isProcessing}
        />
      )}

      {/* Hidden Image Upload Input */}
      <input
        ref={imageFileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/svg+xml"
        style={{ display: 'none' }}
        onChange={handleImageFileChange}
      />

      {/* Image Crop Modal */}
      <ImageCropModal
        isOpen={isCropModalOpen}
        imageUrl={adjustmentState?.previewUrl || activeSnapshotUrl || ''}
        onClose={() => setIsCropModalOpen(false)}
        onApplyCrop={handleApplyCrop}
      />

      {/* Main Continuous Document Viewport (Google Drive style continuous scrolling) */}
      <div
        className="canvas-viewport"
        id="canvas-viewport"
        onClick={() => {
          if (activeObj) {
            handleCommit();
          }
          if (!adjustmentState?.isModified) {
            setSelectedImage(null);
            setAdjustmentState(null);
            setActiveSnapshotUrl(null);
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

