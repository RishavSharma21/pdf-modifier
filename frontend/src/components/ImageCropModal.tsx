import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { X, Check, RotateCw, RotateCcw, ZoomIn, ZoomOut, Crop as CropIcon, RefreshCw } from 'lucide-react';

export interface CropBoxData {
  x: number;
  y: number;
  width: number;
  height: number;
  unit?: 'percent' | 'normalized' | 'px';
}

interface ImageCropModalProps {
  isOpen: boolean;
  imageUrl: string;
  onClose: () => void;
  onApplyCrop: (
    croppedBlob: Blob,
    cropBox: CropBoxData,
    croppedAspect?: number,
    meta?: { rotation: number }
  ) => void;
}

type DragMode =
  | 'move'
  | 'nw'
  | 'ne'
  | 'se'
  | 'sw'
  | 'n'
  | 'e'
  | 's'
  | 'w'
  | null;

interface DragStartState {
  mode: DragMode;
  clientX: number;
  clientY: number;
  crop: { x: number; y: number; width: number; height: number };
}

const FULL_CROP = { x: 0, y: 0, width: 100, height: 100 };

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function fitAspectCrop(
  targetRatio: number,
  stageW: number,
  stageH: number,
  baseCrop = FULL_CROP
): { x: number; y: number; width: number; height: number } {
  const cxPx = ((baseCrop.x + baseCrop.width / 2) / 100) * stageW;
  const cyPx = ((baseCrop.y + baseCrop.height / 2) / 100) * stageH;
  const curWPx = (baseCrop.width / 100) * stageW;
  const curHPx = (baseCrop.height / 100) * stageH;

  let wPx = curWPx;
  let hPx = wPx / targetRatio;
  if (hPx > curHPx && curHPx > 0) {
    hPx = curHPx;
    wPx = hPx * targetRatio;
  }
  if (wPx > stageW) {
    wPx = stageW;
    hPx = wPx / targetRatio;
  }
  if (hPx > stageH) {
    hPx = stageH;
    wPx = hPx * targetRatio;
  }

  const xPx = clamp(cxPx - wPx / 2, 0, Math.max(0, stageW - wPx));
  const yPx = clamp(cyPx - hPx / 2, 0, Math.max(0, stageH - hPx));

  return {
    x: (xPx / stageW) * 100,
    y: (yPx / stageH) * 100,
    width: (wPx / stageW) * 100,
    height: (hPx / stageH) * 100,
  };
}

export const ImageCropModal: React.FC<ImageCropModalProps> = ({
  isOpen,
  imageUrl,
  onClose,
  onApplyCrop,
}) => {
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0); // 0, 90, 180, 270
  const [aspectRatio, setAspectRatio] = useState<number | null>(null);
  const [crop, setCrop] = useState(FULL_CROP);
  const [origSize, setOrigSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [rotatedUrl, setRotatedUrl] = useState<string>('');
  const [loadError, setLoadError] = useState<string | null>(null);

  const origImgRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragStartRef = useRef<DragStartState | null>(null);

  // Reset controls whenever modal opens for a new image
  useEffect(() => {
    if (!isOpen) return;
    setZoom(1);
    setRotation(0);
    setAspectRatio(null);
    setCrop(FULL_CROP);
    setLoadError(null);
  }, [isOpen, imageUrl]);

  // Close on Escape key
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Preload original source image at native resolution
  useEffect(() => {
    if (!isOpen || !imageUrl) {
      origImgRef.current = null;
      setOrigSize({ w: 0, h: 0 });
      return;
    }

    let cancelled = false;
    const img = new Image();
    if (!imageUrl.startsWith('blob:') && !imageUrl.startsWith('data:')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      if (cancelled) return;
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w <= 0 || h <= 0) {
        setLoadError('Could not read image dimensions.');
        return;
      }
      origImgRef.current = img;
      setOrigSize({ w, h });
      setLoadError(null);
    };
    img.onerror = () => {
      if (cancelled) return;
      origImgRef.current = null;
      setOrigSize({ w: 0, h: 0 });
      setLoadError('Failed to load image preview.');
    };
    img.src = imageUrl;

    return () => {
      cancelled = true;
    };
  }, [isOpen, imageUrl]);

  // Bake rotation into an upright display image so crop coordinates stay 1:1
  useEffect(() => {
    if (!isOpen || origSize.w <= 0 || origSize.h <= 0 || !origImgRef.current) {
      setRotatedUrl('');
      return;
    }

    if (rotation === 0) {
      setRotatedUrl(imageUrl);
      return;
    }

    const srcImg = origImgRef.current;
    const rad = (rotation * Math.PI) / 180;
    const isQuarterTurn = rotation % 180 !== 0;
    const rotW = isQuarterTurn ? origSize.h : origSize.w;
    const rotH = isQuarterTurn ? origSize.w : origSize.h;

    const canvas = document.createElement('canvas');
    canvas.width = rotW;
    canvas.height = rotH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setRotatedUrl(imageUrl);
      return;
    }

    ctx.translate(rotW / 2, rotH / 2);
    ctx.rotate(rad);
    ctx.drawImage(srcImg, -origSize.w / 2, -origSize.h / 2, origSize.w, origSize.h);

    let activeUrl = '';
    let cancelled = false;
    canvas.toBlob((blob) => {
      if (cancelled) return;
      if (blob) {
        activeUrl = URL.createObjectURL(blob);
        setRotatedUrl(activeUrl);
      } else {
        setRotatedUrl(canvas.toDataURL('image/png'));
      }
    }, 'image/png');

    return () => {
      cancelled = true;
      if (activeUrl) {
        URL.revokeObjectURL(activeUrl);
      }
    };
  }, [isOpen, imageUrl, origSize, rotation]);

  const rotatedDims = useMemo(() => {
    if (origSize.w <= 0 || origSize.h <= 0) return { w: 0, h: 0 };
    return rotation % 180 !== 0
      ? { w: origSize.h, h: origSize.w }
      : { w: origSize.w, h: origSize.h };
  }, [origSize, rotation]);

  // Fit stage cleanly in the 560x296 workspace regardless of tiny or huge source dims
  const stageSize = useMemo(() => {
    if (rotatedDims.w <= 0 || rotatedDims.h <= 0) return { w: 320, h: 200 };
    const maxBaseW = 540;
    const maxBaseH = 296;
    const fitScale = Math.min(maxBaseW / rotatedDims.w, maxBaseH / rotatedDims.h);
    return {
      w: Math.max(48, Math.round(rotatedDims.w * fitScale * zoom)),
      h: Math.max(48, Math.round(rotatedDims.h * fitScale * zoom)),
    };
  }, [rotatedDims, zoom]);

  const outputPixels = useMemo(() => {
    if (rotatedDims.w <= 0 || rotatedDims.h <= 0) return { w: 0, h: 0 };
    return {
      w: Math.max(1, Math.round((crop.width / 100) * rotatedDims.w)),
      h: Math.max(1, Math.round((crop.height / 100) * rotatedDims.h)),
    };
  }, [crop.width, crop.height, rotatedDims]);

  const handleSelectAspectRatio = (nextRatio: number | null) => {
    setAspectRatio(nextRatio);
    if (nextRatio && rotatedDims.w > 0 && rotatedDims.h > 0) {
      setCrop((prev) => fitAspectCrop(nextRatio, rotatedDims.w, rotatedDims.h, prev));
    }
  };

  const handleRotate = (deltaDeg: number) => {
    const nextRot = (rotation + deltaDeg + 360) % 360;
    setRotation(nextRot);
    const nextW = nextRot % 180 !== 0 ? origSize.h : origSize.w;
    const nextH = nextRot % 180 !== 0 ? origSize.w : origSize.h;
    if (aspectRatio && nextW > 0 && nextH > 0) {
      setCrop(fitAspectCrop(aspectRatio, nextW, nextH, FULL_CROP));
    } else {
      setCrop(FULL_CROP);
    }
  };

  const handleResetCrop = () => {
    setZoom(1);
    setRotation(0);
    setAspectRatio(null);
    setCrop(FULL_CROP);
  };

  const handlePointerDown = (e: React.PointerEvent, mode: DragMode) => {
    e.preventDefault();
    e.stopPropagation();
    dragStartRef.current = {
      mode,
      clientX: e.clientX,
      clientY: e.clientY,
      crop: { ...crop },
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!dragStartRef.current || !stageRef.current) return;
      const start = dragStartRef.current;
      const stageRect = stageRef.current.getBoundingClientRect();
      if (stageRect.width <= 0 || stageRect.height <= 0) return;

      const W = stageRect.width;
      const H = stageRect.height;
      const dx = e.clientX - start.clientX;
      const dy = e.clientY - start.clientY;
      const minPx = Math.min(20, W * 0.2, H * 0.2);

      const L0 = (start.crop.x / 100) * W;
      const T0 = (start.crop.y / 100) * H;
      const W0 = (start.crop.width / 100) * W;
      const H0 = (start.crop.height / 100) * H;
      const R0 = L0 + W0;
      const B0 = T0 + H0;

      let L = L0;
      let T = T0;
      let R = R0;
      let B = B0;

      if (start.mode === 'move') {
        L = clamp(L0 + dx, 0, W - W0);
        T = clamp(T0 + dy, 0, H - H0);
        R = L + W0;
        B = T + H0;
      } else if (!aspectRatio) {
        if (start.mode?.includes('w')) L = clamp(L0 + dx, 0, R0 - minPx);
        if (start.mode?.includes('e')) R = clamp(R0 + dx, L0 + minPx, W);
        if (start.mode?.includes('n')) T = clamp(T0 + dy, 0, B0 - minPx);
        if (start.mode?.includes('s')) B = clamp(B0 + dy, T0 + minPx, H);
      } else {
        const r = aspectRatio;
        const minW = Math.max(minPx, minPx * r);

        if (start.mode === 'e' || start.mode === 'w') {
          const anchorX = start.mode === 'e' ? L0 : R0;
          const cy = (T0 + B0) / 2;
          const availW = start.mode === 'e' ? W - L0 : R0;
          const availH = Math.min(cy, H - cy) * 2;
          const maxW = Math.min(availW, availH * r);
          const rawW = start.mode === 'e' ? R0 + dx - L0 : R0 - (L0 + dx);
          const wPx = clamp(rawW, Math.min(minW, maxW), Math.max(minW, maxW));
          const hPx = wPx / r;
          L = start.mode === 'e' ? anchorX : anchorX - wPx;
          R = L + wPx;
          T = clamp(cy - hPx / 2, 0, H - hPx);
          B = T + hPx;
        } else if (start.mode === 'n' || start.mode === 's') {
          const anchorY = start.mode === 's' ? T0 : B0;
          const cx = (L0 + R0) / 2;
          const availH = start.mode === 's' ? H - T0 : B0;
          const availW = Math.min(cx, W - cx) * 2;
          const maxH = Math.min(availH, availW / r);
          const minH = Math.max(minPx, minPx / r);
          const rawH = start.mode === 's' ? B0 + dy - T0 : B0 - (T0 + dy);
          const hPx = clamp(rawH, Math.min(minH, maxH), Math.max(minH, maxH));
          const wPx = hPx * r;
          T = start.mode === 's' ? anchorY : anchorY - hPx;
          B = T + hPx;
          L = clamp(cx - wPx / 2, 0, W - wPx);
          R = L + wPx;
        } else {
          // Corner handle: anchor opposite corner cleanly
          const isEast = start.mode?.includes('e') ?? true;
          const isSouth = start.mode?.includes('s') ?? true;
          const anchorX = isEast ? L0 : R0;
          const anchorY = isSouth ? T0 : B0;
          const availW = isEast ? W - anchorX : anchorX;
          const availH = isSouth ? H - anchorY : anchorY;
          const maxW = Math.min(availW, availH * r);

          const rawW = isEast ? R0 + dx - anchorX : anchorX - (L0 + dx);
          const rawH = isSouth ? B0 + dy - anchorY : anchorY - (T0 + dy);
          const desiredW =
            Math.abs(dx) >= Math.abs(dy) * r ? rawW : rawH * r;
          const wPx = clamp(desiredW, Math.min(minW, maxW), Math.max(minW, maxW));
          const hPx = wPx / r;

          L = isEast ? anchorX : anchorX - wPx;
          R = L + wPx;
          T = isSouth ? anchorY : anchorY - hPx;
          B = T + hPx;
        }
      }

      setCrop({
        x: (L / W) * 100,
        y: (T / H) * 100,
        width: ((R - L) / W) * 100,
        height: ((B - T) / H) * 100,
      });
    },
    [aspectRatio]
  );

  const handlePointerUp = (e: React.PointerEvent) => {
    dragStartRef.current = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if not captured
    }
  };

  const handleSaveCrop = () => {
    const srcImg = origImgRef.current;
    if (!srcImg || origSize.w <= 0 || origSize.h <= 0) return;

    const rotW = rotatedDims.w;
    const rotH = rotatedDims.h;

    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = rotW;
    srcCanvas.height = rotH;
    const sCtx = srcCanvas.getContext('2d');
    if (!sCtx) return;

    sCtx.save();
    sCtx.translate(rotW / 2, rotH / 2);
    sCtx.rotate((rotation * Math.PI) / 180);
    sCtx.drawImage(srcImg, -origSize.w / 2, -origSize.h / 2, origSize.w, origSize.h);
    sCtx.restore();

    const cropX = Math.max(0, Math.round((crop.x / 100) * rotW));
    const cropY = Math.max(0, Math.round((crop.y / 100) * rotH));
    const cropW = Math.max(1, Math.min(rotW - cropX, Math.round((crop.width / 100) * rotW)));
    const cropH = Math.max(1, Math.min(rotH - cropY, Math.round((crop.height / 100) * rotH)));

    const maxOut = 1600;
    const scaleDown = Math.max(cropW, cropH) > maxOut ? maxOut / Math.max(cropW, cropH) : 1;
    const outW = Math.max(1, Math.round(cropW * scaleDown));
    const outH = Math.max(1, Math.round(cropH * scaleDown));

    const outCanvas = document.createElement('canvas');
    outCanvas.width = outW;
    outCanvas.height = outH;
    const oCtx = outCanvas.getContext('2d');
    if (!oCtx) return;

    oCtx.drawImage(srcCanvas, cropX, cropY, cropW, cropH, 0, 0, outW, outH);

    let hasAlpha = false;
    if (outW * outH > 160_000) {
      try {
        const px = oCtx.getImageData(0, 0, outW, outH).data;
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

    outCanvas.toBlob((blob) => {
      if (blob) {
        const croppedAspect = outCanvas.width / Math.max(1, outCanvas.height);
        onApplyCrop(blob, { ...crop, unit: 'percent' }, croppedAspect, { rotation });
        onClose();
      }
    }, outMime, outMime === 'image/jpeg' ? 0.9 : undefined);
  };

  if (!isOpen) return null;

  const isReady = origSize.w > 0 && origSize.h > 0 && Boolean(rotatedUrl);

  return (
    <div className="crop-modal-backdrop" onClick={onClose}>
      <div className="crop-modal-container" onClick={(e) => e.stopPropagation()}>
        <div className="crop-modal-header">
          <div className="crop-modal-title">
            <CropIcon size={16} />
            <span>Crop & Rotate Image</span>
          </div>
          <button type="button" className="btn-icon" onClick={onClose} title="Cancel">
            <X size={16} />
          </button>
        </div>

        <div className="crop-modal-body">
          {/* Interactive Crop Workspace */}
          <div
            className="crop-preview-workspace"
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
          >
            {loadError ? (
              <div className="crop-status-message">{loadError}</div>
            ) : !isReady ? (
              <div className="crop-status-message">Loading image...</div>
            ) : (
              <div
                ref={stageRef}
                className="crop-image-stage"
                style={{
                  width: `${stageSize.w}px`,
                  height: `${stageSize.h}px`,
                }}
              >
                <img
                  src={rotatedUrl}
                  alt="Crop Preview"
                  className="crop-target-image"
                  draggable={false}
                />

                <div
                  className="crop-selection-box"
                  style={{
                    left: `${crop.x}%`,
                    top: `${crop.y}%`,
                    width: `${crop.width}%`,
                    height: `${crop.height}%`,
                  }}
                  onPointerDown={(e) => handlePointerDown(e, 'move')}
                >
                  <div
                    className="crop-handle crop-handle-nw"
                    onPointerDown={(e) => handlePointerDown(e, 'nw')}
                  />
                  <div
                    className="crop-handle crop-handle-ne"
                    onPointerDown={(e) => handlePointerDown(e, 'ne')}
                  />
                  <div
                    className="crop-handle crop-handle-se"
                    onPointerDown={(e) => handlePointerDown(e, 'se')}
                  />
                  <div
                    className="crop-handle crop-handle-sw"
                    onPointerDown={(e) => handlePointerDown(e, 'sw')}
                  />

                  <div
                    className="crop-handle crop-handle-n"
                    onPointerDown={(e) => handlePointerDown(e, 'n')}
                  />
                  <div
                    className="crop-handle crop-handle-e"
                    onPointerDown={(e) => handlePointerDown(e, 'e')}
                  />
                  <div
                    className="crop-handle crop-handle-s"
                    onPointerDown={(e) => handlePointerDown(e, 's')}
                  />
                  <div
                    className="crop-handle crop-handle-w"
                    onPointerDown={(e) => handlePointerDown(e, 'w')}
                  />

                  <div className="crop-rule-of-thirds">
                    <div className="grid-h-1" />
                    <div className="grid-h-2" />
                    <div className="grid-v-1" />
                    <div className="grid-v-2" />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Crop & Transform Controls */}
          <div className="crop-toolbar">
            <div className="crop-aspect-buttons">
              <span className="crop-tool-label">Aspect:</span>
              <button
                type="button"
                className={`btn btn-sm ${aspectRatio === null ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => handleSelectAspectRatio(null)}
              >
                Free
              </button>
              <button
                type="button"
                className={`btn btn-sm ${aspectRatio === 1 ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => handleSelectAspectRatio(1)}
              >
                1:1
              </button>
              <button
                type="button"
                className={`btn btn-sm ${aspectRatio === 4 / 3 ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => handleSelectAspectRatio(4 / 3)}
              >
                4:3
              </button>
              <button
                type="button"
                className={`btn btn-sm ${aspectRatio === 16 / 9 ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => handleSelectAspectRatio(16 / 9)}
              >
                16:9
              </button>
            </div>

            <div className="crop-transform-buttons">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => handleRotate(-90)}
                title="Rotate 90° Counter-Clockwise"
                disabled={!isReady}
              >
                <RotateCcw size={14} />
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => handleRotate(90)}
                title="Rotate 90° Clockwise"
                disabled={!isReady}
              >
                <RotateCw size={14} />
                <span>90°</span>
              </button>

              <div className="zoom-slider-group">
                <ZoomOut size={14} />
                <input
                  type="range"
                  min={0.5}
                  max={2.5}
                  step={0.05}
                  value={zoom}
                  onChange={(e) => setZoom(parseFloat(e.target.value))}
                  className="crop-zoom-slider"
                  title="Zoom Preview"
                  disabled={!isReady}
                />
                <ZoomIn size={14} />
              </div>

              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={handleResetCrop}
                title="Reset crop, rotation, and zoom"
                disabled={!isReady}
              >
                <RefreshCw size={13} />
              </button>
            </div>
          </div>
        </div>

        <div className="crop-modal-footer">
          {isReady && (
            <span className="crop-output-dims">
              {outputPixels.w} × {outputPixels.h} px
              {rotation !== 0 ? ` · ${rotation}°` : ''}
            </span>
          )}
          <div className="crop-footer-actions">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleSaveCrop}
              disabled={!isReady}
            >
              <Check size={14} />
              <span>Apply Crop</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
