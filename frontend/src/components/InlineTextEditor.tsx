import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Move, Check, X } from 'lucide-react';
import type { FontInfo } from '../types/pdf';
import { computeAlignedTextMetrics, resolveCssFontFamily } from '../utils/textMetrics';

export interface InlineTextEditorProps {
  initialText: string;
  externalTextSyncKey?: number;
  initialSelectionRange?: [number, number];
  font?: FontInfo;
  scale: number;
  color: string;
  fontSize: number;
  fontFamily: string;
  isBold: boolean;
  isUnderlined: boolean;
  leftPx: number;
  topPx: number;
  pageWidthPx: number;
  initialWidth?: number;
  initialHeight?: number;
  origin?: [number, number];
  onLiveChange?: (text: string) => void;
  onCommit: (text: string) => void;
  onCancel: () => void;
  onRelocate?: (newLeftPx: number, newTopPx: number) => void;
  isNew?: boolean;
}

export const InlineTextEditor: React.FC<InlineTextEditorProps> = ({
  initialText,
  externalTextSyncKey = 0,
  initialSelectionRange,
  font,
  scale,
  color,
  fontSize,
  fontFamily,
  isBold,
  isUnderlined,
  leftPx,
  topPx,
  pageWidthPx,
  initialWidth,
  initialHeight,
  origin,
  onLiveChange,
  onCommit,
  onCancel,
  onRelocate,
  isNew = false,
}) => {
  const [text, setText] = useState<string>(initialText);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const isCommittedRef = useRef<boolean>(false);
  const isPointerDownInsideRef = useRef<boolean>(false);
  const isDraggingRef = useRef<boolean>(false);
  const textRef = useRef<string>(text);
  const onCommitRef = useRef(onCommit);
  const onCancelRef = useRef(onCancel);
  useEffect(() => {
    textRef.current = text;
    onCommitRef.current = onCommit;
    onCancelRef.current = onCancel;
  }, [text, onCommit, onCancel]);
  const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;

  const [coords, setCoords] = useState<{ x: number; y: number }>({
    x: Math.round(leftPx / scale),
    y: Math.round(topPx / scale),
  });
  const finalPosRef = useRef<{ left: number; top: number }>({ left: leftPx, top: topPx });

  useEffect(() => {
    finalPosRef.current = { left: leftPx, top: topPx };
    setCoords({ x: Math.round(leftPx / scale), y: Math.round(topPx / scale) });
  }, [leftPx, topPx, scale]);

  // Sync state if initialText or externalTextSyncKey changes (e.g. applying an AI suggestion)
  useEffect(() => {
    setText(initialText);
    if (externalTextSyncKey > 0) {
      const el = inputRef.current;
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

  // Keep parent live ref updated without re-rendering parent
  useEffect(() => {
    onLiveChange?.(text);
  }, [text, onLiveChange]);

  // Auto-focus on mount with preventScroll to eliminate laggy viewport jumps
  useEffect(() => {
    const el = inputRef.current;
    if (el) {
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
      if (initialSelectionRange && initialSelectionRange[0] <= initialSelectionRange[1]) {
        el.setSelectionRange(initialSelectionRange[0], initialSelectionRange[1]);
        const timer = setTimeout(() => {
          if (document.activeElement === el) {
            el.setSelectionRange(initialSelectionRange[0], initialSelectionRange[1]);
          }
        }, 20);
        return () => clearTimeout(timer);
      } else if (isNew) {
        el.setSelectionRange(0, 0);
      }
    }
  }, [isNew, initialSelectionRange]);

  // Safe outside click listener: attached once so typing never tears down listeners mid-click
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

      // Inside editor
      if (wrapperRef.current && wrapperRef.current.contains(target)) {
        return;
      }

      // Formatting subbar, modals, popovers
      if (
        target.closest('#text-formatting-subbar') ||
        target.closest('.pdf-editor-subbar') ||
        target.closest('.color-picker-popover') ||
        target.closest('.pro-font-popover') ||
        target.closest('.font-family-dropdown') ||
        target.closest('.font-size-control') ||
        target.closest('.insert-size-stepper') ||
        target.closest('.canvas-inline-drag-header') ||
        target.closest('.canvas-inline-side-grab')
      ) {
        return;
      }

      // If clicked on an editable text span, let that span's click handler handle the commit & switch
      if (target.closest('.editable-span-overlay')) {
        return;
      }

      const curText = textRef.current;

      // In Add Text mode with empty text: if clicking inside PDF page, let onNewTextBoxRequest relocate it
      if (isNew && !curText.trim() && target.closest('.pdf-page-wrapper')) {
        return;
      }

      if (!isCommittedRef.current) {
        isCommittedRef.current = true;
        if (isNew) {
          if (curText.trim()) {
            onCommitRef.current(curText);
          } else {
            onCancelRef.current();
          }
        } else {
          onCommitRef.current(curText);
        }
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('pointerup', handlePointerUp);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, [isNew]);

  // Buttery-smooth 60fps drag to reposition text without triggering heavy PDF re-renders during mouse move
  const handleDragStart = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    isDraggingRef.current = true;
    isPointerDownInsideRef.current = true;

    const startX = e.clientX;
    const startY = e.clientY;
    const initialLeft = finalPosRef.current.left;
    const initialTop = finalPosRef.current.top;

    const onPointerMove = (ev: PointerEvent) => {
      if (!isDraggingRef.current) return;
      const deltaX = ev.clientX - startX;
      const deltaY = ev.clientY - startY;
      const nextLeft = Math.max(0, Math.min(initialLeft + deltaX, pageWidthPx - 50));
      const nextTop = Math.max(0, initialTop + deltaY);
      finalPosRef.current = { left: nextLeft, top: nextTop };
      if (wrapperRef.current) {
        wrapperRef.current.style.left = `${nextLeft}px`;
        wrapperRef.current.style.top = `${nextTop}px`;
      }
      setCoords({ x: Math.round(nextLeft / scale), y: Math.round(nextTop / scale) });
    };

    const onPointerUp = () => {
      isDraggingRef.current = false;
      setTimeout(() => {
        isPointerDownInsideRef.current = false;
      }, 60);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      onRelocate?.(finalPosRef.current.left, finalPosRef.current.top);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  };

  // Exact matching font size (no artificial 10px upscale on desktop).
  // On mobile, clamp to 16px only to prevent iOS Safari viewport auto-zoom on focus.
  const fontSizePx = isMobile
    ? Math.max(Math.round(fontSize * scale * 10) / 10, 16)
    : Math.max(Math.round(fontSize * scale * 10) / 10, 4);

  const availableMaxWidth = Math.max(pageWidthPx - leftPx - 8, 40);
  const rawFamily = fontFamily || font?.family || 'Helvetica';
  const resolvedFamily = useMemo(() => resolveCssFontFamily(rawFamily), [rawFamily]);
  const isItalic = font?.style === 'italic';

  // Split into lines for multi-line support
  const lines = useMemo(() => {
    const raw = text || (isNew ? 'Type text here…' : '');
    return raw.split('\n');
  }, [text, isNew]);
  const lineCount = Math.max(lines.length, 1);
  const longestLine = useMemo(() => {
    return lines.reduce((longest, curr) => (curr.length > longest.length ? curr : longest), '');
  }, [lines]);

  // Exact baseline distance from bbox top (in px) using PDF origin[1]
  const baselineOffsetPx = useMemo(() => {
    if (origin && origin[1] !== undefined) {
      return origin[1] * scale - topPx;
    }
    return initialHeight ? initialHeight * 0.8 : fontSizePx * 0.82;
  }, [origin, scale, topPx, initialHeight, fontSizePx]);

  // Match PDF's exact horizontal advance width when browser font metrics differ slightly,
  // preventing the line from stretching past the PDF margin and pushing neighbors.
  const letterSpacingPx = useMemo(() => {
    if (isNew || !initialWidth || !initialText || initialText.length < 6) return 0;
    const origMetrics = computeAlignedTextMetrics({
      text: initialText,
      fontSizePx,
      fontFamily: rawFamily,
      isBold,
      isItalic,
      baselineOffsetPx,
    });
    const diff = initialWidth - origMetrics.textWidth;
    if (Math.abs(diff) < 1.5) return 0;
    const perChar = diff / (initialText.length - 1);
    return Math.round(Math.max(-1.2, Math.min(0.8, perChar)) * 1000) / 1000;
  }, [isNew, initialWidth, initialText, fontSizePx, rawFamily, isBold, isItalic, baselineOffsetPx]);

  // Subpixel-accurate Canvas 2D font metrics for width and baseline alignment
  const alignedMetrics = useMemo(
    () =>
      computeAlignedTextMetrics({
        text: longestLine || (isNew ? 'Type text here…' : ''),
        fontSizePx,
        fontFamily: rawFamily,
        isBold,
        isItalic,
        baselineOffsetPx,
      }),
    [longestLine, isNew, fontSizePx, rawFamily, isBold, isItalic, baselineOffsetPx]
  );

  const spacingAdjustment = letterSpacingPx * Math.max((longestLine || '').length - 1, 0);
  const textWidth = Math.max(0, alignedMetrics.textWidth + spacingAdjustment);
  const textInsetX = isNew ? 6 : 2;
  const leftShiftPx = isNew ? 0 : Math.min(2, leftPx);
  const textInsetY = isNew ? 4 : alignedMetrics.paddingTop;
  const topOffset = isNew ? 0 : alignedMetrics.topOffset;

  const paddingAllowance = isNew ? 24 : 8;
  const minWidth = isNew
    ? 96
    : (initialWidth ? Math.min(initialWidth + leftShiftPx, availableMaxWidth + leftShiftPx) : 24);
  const needsHorizScroll = !isNew && Math.ceil(textWidth + paddingAllowance) > availableMaxWidth;
  const contentWidth = Math.min(
    Math.max(Math.ceil(textWidth + paddingAllowance), minWidth),
    availableMaxWidth + leftShiftPx
  );

  const lineHeightPx = isNew
    ? Math.max(Math.round(fontSizePx * 1.25 * 10) / 10, 16)
    : fontSizePx; // 1.0em exact line-height eliminates vertical half-leading shift!

  const contentHeight = isNew
    ? (lineCount * lineHeightPx + textInsetY * 2)
    : Math.max(initialHeight || fontSizePx * 1.15, fontSizePx * 1.05);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Pixel-perfect precision nudging using Ctrl/Alt + Arrow keys
    if ((e.ctrlKey || e.altKey) && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      let nextLeft = finalPosRef.current.left;
      let nextTop = finalPosRef.current.top;
      if (e.key === 'ArrowUp') nextTop = Math.max(0, nextTop - step);
      if (e.key === 'ArrowDown') nextTop = Math.max(0, nextTop + step);
      if (e.key === 'ArrowLeft') nextLeft = Math.max(0, nextLeft - step);
      if (e.key === 'ArrowRight') nextLeft = Math.min(pageWidthPx - 50, nextLeft + step);
      finalPosRef.current = { left: nextLeft, top: nextTop };
      if (wrapperRef.current) {
        wrapperRef.current.style.left = `${nextLeft}px`;
        wrapperRef.current.style.top = `${nextTop}px`;
      }
      setCoords({ x: Math.round(nextLeft / scale), y: Math.round(nextTop / scale) });
      onRelocate?.(nextLeft, nextTop);
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!isCommittedRef.current) {
        isCommittedRef.current = true;
        onCommit(text);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      isCommittedRef.current = true;
      onCancel();
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setText(val);
    onLiveChange?.(val);
    if (!needsHorizScroll || e.target.selectionStart === 0) {
      e.target.scrollLeft = 0;
    }
  };

  useEffect(() => {
    if (inputRef.current && !needsHorizScroll) {
      inputRef.current.scrollLeft = 0;
    }
  }, [text, needsHorizScroll]);

  return (
    <div
      ref={wrapperRef}
      className="canvas-inline-text-wrapper"
      style={{
        position: 'absolute',
        left: `${leftPx - leftShiftPx}px`,
        top: `${topPx + topOffset}px`,
        width: `${contentWidth}px`,
        height: `${contentHeight}px`,
        maxWidth: `${availableMaxWidth + leftShiftPx}px`,
        zIndex: 65,
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target !== inputRef.current) {
          try {
            inputRef.current?.focus({ preventScroll: true });
          } catch {
            inputRef.current?.focus();
          }
        }
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
      }}
    >
      {/* Side Move Grab Handle for Effortless Dragging */}
      {isNew && (
        <div
          className="canvas-inline-side-grab"
          onPointerDown={handleDragStart}
          title="Drag to reposition text (Ctrl+Arrows to nudge)"
        >
          <Move size={11} />
        </div>
      )}

      {/* Sleek Floating Drag Header for Add Text mode with live coordinates */}
      {isNew && (
        <div
          className="canvas-inline-drag-header"
          onPointerDown={handleDragStart}
          title="Drag to reposition text (Ctrl+Arrows to nudge)"
        >
          <Move size={12} className="canvas-inline-drag-icon" />
          <span className="canvas-inline-drag-label">Drag to move</span>
          <span className="canvas-inline-coord-badge">
            {coords.x}, {coords.y}
          </span>
          <span className="canvas-inline-nudge-hint">Ctrl+Arrows</span>
          <div style={{ width: 4 }} />
          <button
            type="button"
            className="canvas-inline-header-btn btn-commit-done"
            title="Place text (Enter)"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              if (!isCommittedRef.current) {
                isCommittedRef.current = true;
                onCommit(text);
              }
            }}
          >
            <Check size={12} />
          </button>
          <button
            type="button"
            className="canvas-inline-header-btn"
            title="Cancel (Esc)"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              isCommittedRef.current = true;
              onCancel();
            }}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Crisp Editing Box Frame */}
      <div
        className={`canvas-inline-input-frame ${isNew ? 'is-new-box' : 'is-inline-edit'}`}
        style={{
          width: '100%',
          height: '100%',
          boxSizing: 'border-box',
          position: 'relative',
        }}
      >
        <textarea
          ref={inputRef}
          rows={isNew ? lineCount : 1}
          className="canvas-inline-wysiwyg-input"
          value={text}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onDoubleClick={(e) => {
            e.stopPropagation();
          }}
          placeholder={isNew ? 'Type text here…' : ''}
          style={{
            width: '100%',
            height: '100%',
            fontSize: `${fontSizePx}px`,
            lineHeight: `${lineHeightPx}px`,
            fontFamily: resolvedFamily,
            fontWeight: isBold ? 700 : 400,
            fontStyle: font?.style === 'italic' ? 'italic' : 'normal',
            letterSpacing: letterSpacingPx ? `${letterSpacingPx}px` : 'normal',
            textDecoration: isUnderlined ? 'underline' : 'none',
            color: color || '#000000',
            textUnderlineOffset: '2px',
            resize: 'none',
            overflowX: needsHorizScroll ? 'auto' : 'hidden',
            overflowY: 'hidden',
            scrollbarWidth: 'none',
            whiteSpace: 'pre',
            background: 'transparent',
            outline: 'none',
            border: 'none',
            padding: `${textInsetY}px ${textInsetX}px`,
            margin: 0,
            boxSizing: 'border-box',
            display: 'block',
          }}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
        />

        {/* Elegant Corner Anchors for Placed Elements */}
        {isNew && (
          <>
            <span className="canvas-inline-corner-node canvas-inline-corner-nw" />
            <span className="canvas-inline-corner-node canvas-inline-corner-ne" />
            <span className="canvas-inline-corner-node canvas-inline-corner-se" />
            <span className="canvas-inline-corner-node canvas-inline-corner-sw" />
          </>
        )}
      </div>
    </div>
  );
};
