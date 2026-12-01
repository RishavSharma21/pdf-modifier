import React from 'react';
import {
  Image as ImageIcon,
  Upload,
  Crop as CropIcon,
  RotateCcw,
  Trash2,
  Loader2,
} from 'lucide-react';
import type { ImageObject } from '../types/pdf';
import type { ImageAdjustmentState } from './PdfViewer';

export interface ActiveImageBox {
  x: number;
  y: number;
  width: number;
  height: number;
  isModified?: boolean;
}

interface ImageEditorSubbarProps {
  mode?: 'edit' | 'insert';
  selectedImage?: ImageObject | null;
  adjustmentState?: ImageAdjustmentState | ActiveImageBox | null;
  onOpenCrop: () => void;
  onReplaceClick: () => void;
  onReset?: () => void;
  onDelete?: () => void;
  onSave: () => void;
  onCancel: () => void;
  isSubmitting?: boolean;
}

export const ImageEditorSubbar: React.FC<ImageEditorSubbarProps> = ({
  mode = 'edit',
  selectedImage,
  adjustmentState,
  onOpenCrop,
  onReplaceClick,
  onReset,
  onDelete,
  onSave,
  onCancel,
  isSubmitting = false,
}) => {
  const curW = adjustmentState
    ? Math.round(adjustmentState.width)
    : Math.round(selectedImage?.boundingBox.width ?? 0);
  const curH = adjustmentState
    ? Math.round(adjustmentState.height)
    : Math.round(selectedImage?.boundingBox.height ?? 0);
  const curX = adjustmentState
    ? Math.round(adjustmentState.x)
    : Math.round(selectedImage?.boundingBox.x ?? 0);
  const curY = adjustmentState
    ? Math.round(adjustmentState.y)
    : Math.round(selectedImage?.boundingBox.y ?? 0);
  const isModified = adjustmentState?.isModified ?? false;
  const isInsertMode = mode === 'insert';

  return (
    <div
      className="pdf-editor-subbar image-editor-subbar"
      onClick={(e) => e.stopPropagation()}
      id="pdf-image-editor-subbar"
    >
      {/* Left: Badge & Live Position / Dimensions */}
      <div className="editor-subbar-left">
        <div className="subbar-icon-badge">
          <ImageIcon size={15} />
        </div>
        <div className="image-subbar-meta">
          <span className="image-subbar-title">
            {isInsertMode ? 'Add Image' : 'Adjust Image'}
          </span>
          <span className="image-subbar-dim">
            {curW} × {curH} pt <span className="dim-pos">(X: {curX}, Y: {curY})</span>
          </span>
        </div>
      </div>

      {/* Middle: Actions (Replace, Crop, Reset, Delete) */}
      <div className="editor-subbar-center">
        <button
          type="button"
          className="btn btn-sm btn-subbar-action"
          onClick={onReplaceClick}
          aria-label="Replace Image"
        >
          <Upload size={13} />
          <span>{isInsertMode ? 'Change' : 'Replace'}</span>
        </button>

        <button
          type="button"
          className="btn btn-sm btn-subbar-action"
          onClick={onOpenCrop}
          aria-label="Crop Image"
        >
          <CropIcon size={13} />
          <span>Crop</span>
        </button>

        {!isInsertMode && isModified && onReset && (
          <button
            type="button"
            className="btn btn-sm btn-subbar-action"
            onClick={onReset}
            aria-label="Reset Image"
          >
            <RotateCcw size={13} />
            <span>Reset</span>
          </button>
        )}

        {!isInsertMode && onDelete && (
          <button
            type="button"
            className="btn btn-sm btn-subbar-action btn-danger"
            onClick={onDelete}
            aria-label="Delete Image"
          >
            <Trash2 size={13} />
            <span>Delete</span>
          </button>
        )}
      </div>

      {/* Right: Cancel & Save / Place Changes */}
      <div className="editor-subbar-right">
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={onCancel}
          disabled={isSubmitting}
        >
          Cancel
        </button>

        <button
          type="button"
          className="btn btn-sm btn-success-save"
          onClick={onSave}
          disabled={isSubmitting}
        >
          {isSubmitting ? (
            <>
              <Loader2 size={14} className="spin-fast" />
              <span>{isInsertMode ? 'Placing...' : 'Saving...'}</span>
            </>
          ) : (
            <span>{isInsertMode ? 'Place Image' : 'Save'}</span>
          )}
        </button>
      </div>
    </div>
  );
};
