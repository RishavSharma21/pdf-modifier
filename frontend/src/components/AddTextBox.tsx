import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { GripHorizontal, Check, X } from 'lucide-react';
import { computeAlignedTextMetrics, resolveCssFontFamily, wrapTextToWidth } from '../utils/textMetrics';

export interface AddTextBoxProps {
  initialText: string;
  externalTextSyncKey?: number;
  x: number; // in PDF points
  y: number; // in PDF points
  pageNum: number;
  scale: number;
  fontSize: number;
  fontFamily: string;
  fontWeight: 'normal' | 'bold';
  isUnderlined: boolean;
  color: string;
  pageWidth: number; // in PDF points
  pageHeight: number; // in PDF points
  snapTargets?: { xs: number[]; ys: number[] };
  onLiveChange?: (text: string) => void;
  onCommit: (text: string) => void;
  onCancel: () => void;
  onRelocate: (newX: number, newY: number) => void;
}

export const AddTextBox: React.FC<AddTextBoxProps> = ({
  initialText,
  externalTextSyncKey = 0,
  x,
  y,
  scale,
  fontSize,
  fontFamily,
  fontWeight,
  isUnderlined,
  color,
  pageWidth,
  pageHeight,
  snapTargets,
  onLiveChange,
  onCommit,
  onCancel,
  onRelocate,
}) => {
  const [text, setText] = useState<string>(initialText);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [customWidth, setCustomWidth] = useState<number | null>(null);
  const [dragPos, setDragPos] = useState<{ x: number; y: number; snapX: boolean; snapY: boolean }>({
    x: Math.round(x),
    y: Math.round(y),
    snapX: false,
    snapY: false,
  });

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const posRef = useRef<{ x: number; y: number }>({ x, y });
  const isCommittedRef = useRef<boolean>(false);
  const isPointerDownInsideRef = useRef<boolean>(false);
  const isDraggingRef = useRef<boolean>(false);

  const resolvedFamily = useMemo(() => resolveCssFontFamily(fontFamily), [fontFamily]);
  const fontSizePx = Math.max(Math.round(fontSize * scale * 10) / 10, 4);
  const lineHeightPx = Math.max(Math.round(fontSizePx * 1.25 * 10) / 10, 12);

  const rawLines = useMemo(() => (text || 'Type text here…').split('\n'), [text]);
  const longestRawLine = useMemo(
    () => rawLines.reduce((longest, curr) => (curr.length > longest.length ? curr : longest), ''),
    [rawLines]
  );

  const baselineOffsetPx = fontSizePx * 0.85;
  const alignedMetrics = useMemo(
    () =>
      computeAlignedTextMetrics({
        text: longestRawLine || 'Type text here…',
        fontSizePx,
        fontFamily,
        isBold: fontWeight === 'bold',
        baselineOffsetPx,
      }),
    [longestRawLine, fontSizePx, fontFamily, fontWeight, baselineOffsetPx]
  );

  const extraHalfLeading = Math.max((lineHeightPx - fontSizePx) / 2, 0);
  const textInsetX = 0;
  const rawDeltaY = Math.round((alignedMetrics.deltaY - extraHalfLeading) * 10) / 10;
  const textInsetY = rawDeltaY > 0 ? rawDeltaY : 0;
  const topOffset = rawDeltaY < 0 ? rawDeltaY : 0;
  const maxAllowedWidthPx = Math.max((pageWidth - x) * scale - 4, 60);
  const boxWidthPx = customWidth
    ? Math.min(Math.max(customWidth, 60), maxAllowedWidthPx)
    : Math.min(Math.max(Math.ceil(alignedMetrics.textWidth + 10), 110), maxAllowedWidthPx);

  const visualWrappedLines = useMemo(
    () =>
      wrapTextToWidth({
        text: text || 'Type text here…',
        maxWidthPx: Math.max(boxWidthPx - textInsetX * 2, 20),
        fontSizePx,
        fontFamily,
        isBold: fontWeight === 'bold',
      }),
    [text, boxWidthPx, textInsetX, fontSizePx, fontFamily, fontWeight]
  );

  const lineCount = Math.max(visualWrappedLines.length, 1);
  const boxHeightPx = Math.max(lineCount * lineHeightPx + textInsetY, 20);
  const isNearTop = y * scale < 28;

  // Sync incoming coordinates
  useEffect(() => {
    posRef.current = { x, y };
    if (wrapperRef.current) {
      wrapperRef.current.style.left = `${x * scale}px`;
      wrapperRef.current.style.top = `${y * scale + topOffset}px`;
    }
  }, [x, y, scale, topOffset]);

  // Sync text updates (including AI suggestion replacements)
  useEffect(() => {
    setText(initialText);
    if (externalTextSyncKey > 0) {
      const el = textareaRef.current;
      if (el) {
        try {
          el.focus({ preventScroll: true });
        } catch {
          el.focus();
        }
        el.setSelectionRange(initialText.length, initialText.length);
      }
    }
  }, [initialText, externalTextSyncKey]);

  useEffect(() => {
    onLiveChange?.(text);
  }, [text, onLiveChange]);

  // Auto-focus textarea on mount without viewport scroll jump
  useEffect(() => {
    const el = textareaRef.current;
    if (el) {
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, []);

  const handleCommit = useCallback(() => {
    if (isCommittedRef.current) return;
    isCommittedRef.current = true;
    const trimmed = text.trim();
    if (!trimmed) {
      onCancel();
      return;
    }
    const wrappedForPdf = wrapTextToWidth({
      text: trimmed,
      maxWidthPx: Math.max(boxWidthPx - textInsetX * 2, 20),
      fontSizePx,
      fontFamily,
      isBold: fontWeight === 'bold',
    }).join('\n');
    onCommit(wrappedForPdf);
  }, [text, boxWidthPx, textInsetX, fontSizePx, fontFamily, fontWeight, onCommit, onCancel]);

  const handleCommitRef = useRef(handleCommit);
  const onCancelRef = useRef(onCancel);
  useEffect(() => {
    handleCommitRef.current = handleCommit;
    onCancelRef.current = onCancel;
  }, [handleCommit, onCancel]);

  // Stable outside-click listener attached once
  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (isDraggingRef.current || (wrapperRef.current && wrapperRef.current.contains(target))) {
        isPointerDownInsideRef.current = true;
        return;
      }
      isPointerDownInsideRef.current = false;
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (isDraggingRef.current) return;
      if (isPointerDownInsideRef.current) {
        isPointerDownInsideRef.current = false;
        return;
      }
      const target = e.target as HTMLElement | null;
      if (!target) return;

      if (
        target.closest('#text-formatting-subbar') ||
        target.closest('.pdf-editor-subbar') ||
        target.closest('.color-picker-popover') ||
        target.closest('.pro-font-popover') ||
        target.closest('.font-family-dropdown') ||
        target.closest('.font-size-control') ||
        target.closest('.insert-size-stepper') ||
        target.closest('.pro-add-text-header')
      ) {
        return;
      }

      if (target.closest('.pdf-page-wrapper')) {
        return;
      }

      handleCommitRef.current();
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('pointerup', handlePointerUp);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, []);

  // 60fps drag with magnetic snapping to existing PDF lines/columns
  const handleDragStart = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    isDraggingRef.current = true;
    setIsDragging(true);
    isPointerDownInsideRef.current = true;

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startX = posRef.current.x;
    const startY = posRef.current.y;
    const SNAP_THRESHOLD = 3.5;

    const onPointerMove = (ev: PointerEvent) => {
      const deltaX = (ev.clientX - startClientX) / scale;
      const deltaY = (ev.clientY - startClientY) / scale;
      let nextX = Math.max(8, Math.min(startX + deltaX, pageWidth - 40));
      let nextY = Math.max(8, Math.min(startY + deltaY, pageHeight - 20));
      let snapX = false;
      let snapY = false;

      if (snapTargets && !ev.altKey) {
        for (const tx of snapTargets.xs) {
          if (Math.abs(nextX - tx) <= SNAP_THRESHOLD) {
            nextX = tx;
            snapX = true;
            break;
          }
        }
        for (const ty of snapTargets.ys) {
          if (Math.abs(nextY - ty) <= SNAP_THRESHOLD) {
            nextY = ty;
            snapY = true;
            break;
          }
        }
      }

      nextX = Math.round(nextX * 10) / 10;
      nextY = Math.round(nextY * 10) / 10;
      posRef.current = { x: nextX, y: nextY };
      if (wrapperRef.current) {
        wrapperRef.current.style.left = `${nextX * scale}px`;
        wrapperRef.current.style.top = `${nextY * scale + topOffset}px`;
      }
      setDragPos({ x: nextX, y: nextY, snapX, snapY });
    };

    const onPointerUp = () => {
      isDraggingRef.current = false;
      setIsDragging(false);
      setTimeout(() => {
        isPointerDownInsideRef.current = false;
      }, 50);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      onRelocate(posRef.current.x, posRef.current.y);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      (e.ctrlKey || e.altKey) &&
      (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight')
    ) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      let nextX = posRef.current.x;
      let nextY = posRef.current.y;

      if (e.key === 'ArrowUp') nextY = Math.max(8, nextY - step);
      if (e.key === 'ArrowDown') nextY = Math.min(pageHeight - 20, nextY + step);
      if (e.key === 'ArrowLeft') nextX = Math.max(8, nextX - step);
      if (e.key === 'ArrowRight') nextX = Math.min(pageWidth - 40, nextX + step);

      posRef.current = { x: nextX, y: nextY };
      if (wrapperRef.current) {
        wrapperRef.current.style.left = `${nextX * scale}px`;
        wrapperRef.current.style.top = `${nextY * scale + topOffset}px`;
      }
      setDragPos({ x: Math.round(nextX), y: Math.round(nextY), snapX: false, snapY: false });
      onRelocate(nextX, nextY);
      return;
    }

    if (e.key === 'Enter') {
      if (e.ctrlKey || e.metaKey || !e.shiftKey) {
        e.preventDefault();
        handleCommit();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      isCommittedRef.current = true;
      onCancel();
    }
  };

  const handleResizeStart = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    isPointerDownInsideRef.current = true;
    const startClientX = e.clientX;
    const initialW = boxWidthPx;

    const onPointerMove = (ev: PointerEvent) => {
      const deltaX = ev.clientX - startClientX;
      const nextW = Math.max(80, Math.min(initialW + deltaX, maxAllowedWidthPx));
      setCustomWidth(nextW);
    };

    const onPointerUp = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  };

  return (
    <>
      {/* Smart Alignment Guidelines during Dragging */}
      {isDragging && (
        <div className="pro-add-text-guidelines" style={{ pointerEvents: 'none' }}>
          <div
            style={{
              position: 'absolute',
              top: `${dragPos.y * scale}px`,
              left: 0,
              right: 0,
              height: '1px',
              borderTop: dragPos.snapY ? '1.5px solid #2563eb' : '1px dashed rgba(59, 130, 246, 0.55)',
              zIndex: 70,
            }}
          />
          <div
            style={{
              position: 'absolute',
              left: `${dragPos.x * scale}px`,
              top: 0,
              bottom: 0,
              width: '1px',
              borderLeft: dragPos.snapX ? '1.5px solid #2563eb' : '1px dashed rgba(59, 130, 246, 0.55)',
              zIndex: 70,
            }}
          />
        </div>
      )}

      <div
        ref={wrapperRef}
        className={`pro-add-text-box-container ${isDragging ? 'is-dragging' : ''}`}
        style={{
          position: 'absolute',
          left: `${x * scale}px`,
          top: `${y * scale + topOffset}px`,
          width: `${boxWidthPx}px`,
          height: `${boxHeightPx}px`,
          zIndex: 80,
          boxSizing: 'border-box',
          userSelect: 'none',
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (e.target !== textareaRef.current) {
            try {
              textareaRef.current?.focus({ preventScroll: true });
            } catch {
              textareaRef.current?.focus();
            }
          }
        }}
      >
        {/* Minimal Drag Grip Chip (stays unobtrusive; Add/Cancel live in the top subbar) */}
        <div
          className="pro-add-text-header"
          style={{
            top: isNearTop ? 'auto' : '-24px',
            bottom: isNearTop ? '-24px' : 'auto',
          }}
          onPointerDown={handleDragStart}
          title="Drag to reposition (Alt to bypass snap)"
        >
          <GripHorizontal size={12} className="drag-grip-icon" />
          {isDragging ? (
            <span className="pro-add-text-coord-chip">
              {Math.round(dragPos.x)}, {Math.round(dragPos.y)}
            </span>
          ) : (
            <button
              type="button"
              className="pro-add-text-btn btn-place"
              title="Place text (Enter)"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handleCommit();
              }}
            >
              <Check size={11} strokeWidth={2.5} />
            </button>
          )}
          <button
            type="button"
            className="pro-add-text-btn btn-cancel"
            title="Cancel (Esc)"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              isCommittedRef.current = true;
              onCancel();
            }}
          >
            <X size={11} />
          </button>
        </div>

        {/* Clean Figma-Style Frame — Drag from any border edge */}
        <div
          className="pro-add-text-frame"
          onPointerDown={(e) => {
            if (e.target !== textareaRef.current) {
              handleDragStart(e);
            }
          }}
          style={{
            width: '100%',
            height: '100%',
            position: 'relative',
            boxSizing: 'border-box',
            background: 'transparent',
            cursor: 'move',
          }}
        >
          <textarea
            ref={textareaRef}
            rows={lineCount}
            className="pro-add-text-input"
            value={text}
            onChange={(e) => {
              const val = e.target.value;
              setText(val);
              onLiveChange?.(val);
            }}
            onKeyDown={handleKeyDown}
            placeholder="Type text here…"
            style={{
              width: '100%',
              height: '100%',
              fontSize: `${fontSizePx}px`,
              lineHeight: `${lineHeightPx}px`,
              fontFamily: resolvedFamily,
              fontWeight: fontWeight === 'bold' ? 700 : 400,
              textDecoration: isUnderlined ? 'underline' : 'none',
              color: color || '#000000',
              padding: `${textInsetY}px ${textInsetX}px`,
              margin: 0,
              boxSizing: 'border-box',
              display: 'block',
              resize: 'none',
              outline: 'none',
              border: 'none',
              background: 'transparent',
              overflow: 'hidden',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="sentences"
          />

          <span className="pro-box-corner corner-nw" />
          <span className="pro-box-corner corner-ne" />
          <span className="pro-box-corner corner-se" />
          <span className="pro-box-corner corner-sw" />

          <div
            className="pro-add-text-width-resizer"
            onPointerDown={handleResizeStart}
            title="Drag to adjust width"
          />
        </div>
      </div>
    </>
  );
};
