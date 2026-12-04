import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Type, Bold, Underline, ChevronDown, Trash2, EyeOff, Check, X, Loader2, Sparkles, Bot, AlertCircle, RotateCw } from 'lucide-react';
import { ColorPickerPopover } from './ColorPickerPopover';
import { FontPickerPopover } from './FontPickerPopover';
import { FontSizeControl } from './FontSizeControl';

export interface TextFormattingSubbarProps {
  mode: 'edit' | 'insert';
  fontFamily: string;
  onFontFamilyChange: (family: string) => void;
  fontSize: number;
  onFontSizeChange: (size: number) => void;
  isBold: boolean;
  onToggleBold: () => void;
  isUnderlined: boolean;
  onToggleUnderline: () => void;
  color: string;
  onColorChange: (color: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  onDelete?: () => void;
  onRedact?: () => void;
  isSubmitting?: boolean;
  detectedFontFamily?: string;
  onGetAiSuggestions?: () => Promise<string[]>;
  onApplyAiSuggestion?: (suggestion: string) => void;
}

export const TextFormattingSubbar: React.FC<TextFormattingSubbarProps> = ({
  mode,
  fontFamily,
  onFontFamilyChange,
  fontSize,
  onFontSizeChange,
  isBold,
  onToggleBold,
  isUnderlined,
  onToggleUnderline,
  color,
  onColorChange,
  onCommit,
  onCancel,
  onDelete,
  onRedact,
  isSubmitting = false,
  detectedFontFamily = 'Helvetica',
  onGetAiSuggestions,
  onApplyAiSuggestion,
}) => {
  const [isColorPickerOpen, setIsColorPickerOpen] = useState(false);
  const [isFontPickerOpen, setIsFontPickerOpen] = useState(false);
  const [isAiPopoverOpen, setIsAiPopoverOpen] = useState(false);
  const [aiSuggestions, setAiSuggestions] = useState<string[]>([]);
  const [isLoadingAi, setIsLoadingAi] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const aiAnchorRef = useRef<HTMLDivElement>(null);
  const aiRequestIdRef = useRef<number>(0);

  // Close AI suggestions popover when clicking outside
  useEffect(() => {
    if (!isAiPopoverOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (aiAnchorRef.current && !aiAnchorRef.current.contains(e.target as Node)) {
        setIsAiPopoverOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [isAiPopoverOpen]);

  const fetchAiSuggestions = useCallback(async () => {
    if (!onGetAiSuggestions) return;
    const reqId = ++aiRequestIdRef.current;
    setIsLoadingAi(true);
    setAiError(null);
    setAiSuggestions([]);
    try {
      const suggestions = await onGetAiSuggestions();
      if (aiRequestIdRef.current === reqId) {
        setAiSuggestions(suggestions);
      }
    } catch (e: any) {
      if (aiRequestIdRef.current === reqId) {
        setAiError(e.message || 'Failed to get suggestions.');
      }
    } finally {
      if (aiRequestIdRef.current === reqId) {
        setIsLoadingAi(false);
      }
    }
  }, [onGetAiSuggestions]);

  const handleAiClick = () => {
    const nextOpen = !isAiPopoverOpen;
    setIsFontPickerOpen(false);
    setIsColorPickerOpen(false);
    setIsAiPopoverOpen(nextOpen);
    if (nextOpen) {
      fetchAiSuggestions();
    }
  };

  const displayFontName = (fontFamily || detectedFontFamily || 'Helvetica')
    .split(',')[0]
    .replace(/['"]/g, '')
    .trim();

  return (
    <div
      className="pdf-editor-subbar text-formatting-subbar"
      onClick={(e) => e.stopPropagation()}
      id="text-formatting-subbar"
    >
      {/* Left/Center Tools: Fully visible on-screen without requiring scroll */}
      <div className="editor-subbar-left">
        {/* Mode / T-Symbol Dismiss Button: Clicking 'T' again dismisses the text box! */}
        {mode === 'insert' ? (
          <button
            type="button"
            className="subbar-icon-badge insert-text-badge is-clickable"
            onClick={onCancel}
            title="Click T again to dismiss text box"
            aria-label="Dismiss text box"
          >
            <Type size={14} />
          </button>
        ) : (
          <div className="subbar-icon-badge edit-text-badge">
            <Type size={14} />
          </div>
        )}

        <span className="subbar-mode-title desktop-only-label">
          {mode === 'insert' ? 'Add Text' : 'Edit Text'}
        </span>

        <div className="subbar-divider desktop-only-divider" />

        {/* Font Family Dropdown */}
        <div className="subbar-font-anchor">
          <button
            type="button"
            className={`subbar-font-trigger ${isFontPickerOpen ? 'active' : ''}`}
            onClick={() => {
              setIsFontPickerOpen((prev) => !prev);
              setIsColorPickerOpen(false);
              setIsAiPopoverOpen(false);
            }}
            id="subbar-font-picker-btn"
            aria-label="Font family"
            title="Font Family"
          >
            <span className="subbar-font-name">{displayFontName}</span>
            <ChevronDown size={11} className={`subbar-font-chevron ${isFontPickerOpen ? 'open' : ''}`} />
          </button>

          <FontPickerPopover
            currentFont={fontFamily || detectedFontFamily}
            documentFont={detectedFontFamily}
            onSelectFont={(newFamily) => {
              onFontFamilyChange(newFamily);
              setIsFontPickerOpen(false);
            }}
            isOpen={isFontPickerOpen}
            onClose={() => setIsFontPickerOpen(false)}
          />
        </div>

        {/* Font Size Stepper */}
        <FontSizeControl
          fontSize={fontSize}
          onFontSizeChange={onFontSizeChange}
          min={6}
          max={96}
          step={1}
          idPrefix="text-subbar"
        />

        {/* Bold & Underline Toggles */}
        <div className="subbar-style-toggles">
          <button
            type="button"
            className={`subbar-btn-toggle ${isBold ? 'active' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onToggleBold}
            title="Bold (Ctrl+B)"
            aria-label="Toggle Bold"
            id="subbar-bold-btn"
          >
            <Bold size={13} />
          </button>
          <button
            type="button"
            className={`subbar-btn-toggle ${isUnderlined ? 'active' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onToggleUnderline}
            title="Underline (Ctrl+U)"
            aria-label="Toggle Underline"
            id="subbar-underline-btn"
          >
            <Underline size={13} />
          </button>
        </div>

        {/* Color Swatch Picker */}
        <div className="subbar-color-anchor">
          <button
            type="button"
            className={`subbar-color-group ${isColorPickerOpen ? 'active' : ''}`}
            onClick={() => {
              setIsColorPickerOpen((prev) => !prev);
              setIsFontPickerOpen(false);
              setIsAiPopoverOpen(false);
            }}
            id="subbar-color-picker-btn"
            title="Text Color"
            aria-label="Text color"
          >
            <span
              className="subbar-color-swatch-circle"
              style={{ backgroundColor: color || '#000000' }}
            />
            <ChevronDown size={11} className="subbar-color-chevron" />
          </button>

          <ColorPickerPopover
            currentColor={color || '#000000'}
            originalColor="#000000"
            onSelectColor={(hex) => {
              onColorChange(hex);
            }}
            isOpen={isColorPickerOpen}
            onClose={() => setIsColorPickerOpen(false)}
          />
        </div>

        {/* Redact & Delete actions for existing text */}
        {mode === 'edit' && (
          <>
            {onRedact && (
              <button
                type="button"
                className="subbar-action-tool subbar-redact-tool"
                onClick={onRedact}
                title="Redact this text area"
                aria-label="Redact text"
              >
                <EyeOff size={13} />
                <span className="subbar-action-label desktop-only-label">Redact</span>
              </button>
            )}
            {onDelete && (
              <button
                type="button"
                className="subbar-action-tool subbar-delete-tool"
                onClick={onDelete}
                title="Delete this line"
                aria-label="Delete text"
              >
                <Trash2 size={13} />
                <span className="subbar-action-label desktop-only-label">Delete</span>
              </button>
            )}
          </>
        )}

        {/* AI Rewrite Suggestions (available in both Edit and Add Text modes) */}
        {onGetAiSuggestions && (
          <div className="subbar-ai-anchor" ref={aiAnchorRef}>
            <button
              type="button"
              className={`subbar-action-tool subbar-ai-tool ${isAiPopoverOpen ? 'active' : ''}`}
              onClick={handleAiClick}
              title="Get AI rewrite suggestions"
              aria-label="AI Suggestions"
              aria-expanded={isAiPopoverOpen}
              id="subbar-ai-suggest-btn"
            >
              <Sparkles size={13} />
              <span className="subbar-action-label desktop-only-label">Suggest</span>
            </button>
            {isAiPopoverOpen && (
              <div className="ai-suggestions-popover" role="dialog" aria-label="AI Suggestions">
                <div className="ai-suggestions-header">
                  <div className="ai-suggestions-title">
                    <Bot size={14} />
                    <span>AI Suggestions</span>
                  </div>
                  <div className="ai-suggestions-header-actions">
                    <button
                      type="button"
                      className="ai-suggestions-icon-btn"
                      onClick={fetchAiSuggestions}
                      disabled={isLoadingAi}
                      title="Regenerate suggestions"
                      aria-label="Regenerate suggestions"
                    >
                      <RotateCw size={12} className={isLoadingAi ? 'spin' : ''} />
                    </button>
                    <button
                      type="button"
                      className="ai-suggestions-icon-btn"
                      onClick={() => setIsAiPopoverOpen(false)}
                      title="Close suggestions"
                      aria-label="Close suggestions"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
                {isLoadingAi && (
                  <div className="ai-suggestions-loading">
                    <Loader2 size={14} className="spin" />
                    <span>Generating alternatives...</span>
                  </div>
                )}
                {aiError && (
                  <div className="ai-suggestions-error">
                    <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <span>{aiError}</span>
                  </div>
                )}
                {!isLoadingAi && !aiError && aiSuggestions.length > 0 && (
                  <>
                    <div className="ai-suggestions-list">
                      {aiSuggestions.map((sug, idx) => (
                        <button
                          key={idx}
                          type="button"
                          className="ai-suggestion-item"
                          onClick={() => {
                            onApplyAiSuggestion?.(sug);
                            setIsAiPopoverOpen(false);
                          }}
                        >
                          {sug}
                        </button>
                      ))}
                    </div>
                    <div className="ai-suggestions-hint">
                      Click a suggestion to preview, then click {mode === 'insert' ? 'Add' : 'Done'} to save to PDF.
                    </div>
                  </>
                )}
                {!isLoadingAi && !aiError && aiSuggestions.length === 0 && (
                  <div className="ai-suggestions-empty">
                    No alternative phrasing found. Edit the text or click regenerate.
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right: Commit & Cancel Actions */}
      <div className="editor-subbar-right">
        <button
          type="button"
          className="subbar-action-cancel"
          onClick={onCancel}
          disabled={isSubmitting}
          title="Cancel (Esc)"
          aria-label="Cancel"
        >
          <X size={13} />
          <span className="desktop-only-label">Cancel</span>
        </button>

        <button
          type="button"
          className="subbar-action-save"
          onClick={onCommit}
          disabled={isSubmitting}
          title="Save changes (Enter)"
          aria-label="Done"
        >
          {isSubmitting ? (
            <Loader2 size={13} className="spin" />
          ) : (
            <Check size={14} />
          )}
          <span>{mode === 'insert' ? 'Add' : 'Done'}</span>
        </button>
      </div>
    </div>
  );
};
