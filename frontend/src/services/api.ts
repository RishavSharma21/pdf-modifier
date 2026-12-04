import type { SessionInfo, EditResult, AnalyzeResponse } from '../types/pdf';

const normalizeEnvApiBase = (rawUrl: unknown): string | null => {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim().replace(/\/+$/, '').replace(/\/api\/pdf$/i, '');
  if (!trimmed) return null;
  return `${trimmed}/api/pdf`;
};

export const getApiBase = (): string => {
  const envBase = normalizeEnvApiBase((import.meta as any).env?.VITE_API_URL);
  if (envBase) {
    return envBase;
  }
  // Only use localhost:8000 when actually running locally — never use :8000 on deployed hosts
  if (typeof window !== 'undefined') {
    const host = window.location.hostname;
    if (host === 'localhost' || host === '127.0.0.1') {
      return `http://${host}:8000/api/pdf`;
    }
    // On Vercel (or any deployed host), use the Render backend
    return 'https://pdf-modifier-mdag.onrender.com/api/pdf';
  }
  return 'http://localhost:8000/api/pdf';
};

const API_BASE = getApiBase();

// ── Keep-alive for Render free tier ────────────────────────────────────────
// Render spins down free services after 15 min of inactivity → cold starts.
// We ping the /health endpoint every 5 min to keep the server warm.
// Only active on deployed hosts — localhost doesn't need it.
export function startKeepAlivePing(): void {
  if (typeof window === 'undefined') return;
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return;

  const PING_URL = API_BASE.replace(/\/api\/pdf\/?$/, '/health');
  const INTERVAL_MS = 4 * 60 * 1000; // 4 minutes

  const ping = () => {
    fetch(PING_URL, { method: 'GET', cache: 'no-store' }).catch(() => {
      // Silent — network errors are fine, just fire-and-forget
    });
  };

  // Ping immediately on first load, on interval, and when returning to the tab
  ping();
  setInterval(ping, INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      ping();
    }
  });
}

export async function uploadPdf(file: File): Promise<SessionInfo> {
  const formData = new FormData();
  formData.append('file', file);

  const res = await fetch(`${API_BASE}/upload`, {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Upload failed' }));
    throw new Error(err.detail || 'Failed to upload PDF');
  }

  return res.json();
}

export async function getSession(sessionId: string): Promise<SessionInfo> {
  const res = await fetch(`${API_BASE}/session/${encodeURIComponent(sessionId)}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Session not found' }));
    throw new Error(err.detail || 'Failed to retrieve session');
  }
  return res.json();
}

export async function analyzePage(
  sessionId: string,
  page: number
): Promise<AnalyzeResponse> {
  const res = await fetch(`${API_BASE}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, page }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Analysis failed' }));
    throw new Error(err.detail || 'Failed to analyze page');
  }

  return res.json();
}

export async function editPdfText(
  sessionId: string,
  page: number,
  originalText: string,
  newText: string,
  color?: string,
  targetTextId?: string,
  boundingBox?: any,
  origin?: [number, number],
  underlined?: boolean,
  fontSize?: number,
  fontFamily?: string,
  fontWeight?: string
): Promise<EditResult> {
  const res = await fetch(`${API_BASE}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      page,
      originalText,
      newText,
      color,
      targetTextId,
      boundingBox,
      origin,
      underlined,
      fontSize,
      fontFamily,
      fontWeight,
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Edit failed' }));
    throw new Error(err.detail || 'Failed to edit PDF text');
  }

  return res.json();
}

export async function undoPdfEdit(sessionId: string): Promise<{ success: boolean; reverted: boolean }> {
  const res = await fetch(`${API_BASE}/undo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Undo failed' }));
    throw new Error(err.detail || 'Failed to undo edit');
  }

  return res.json();
}

export async function redoPdfEdit(sessionId: string): Promise<{ success: boolean; reapplied: boolean }> {
  const res = await fetch(`${API_BASE}/redo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Redo failed' }));
    throw new Error(err.detail || 'Failed to redo edit');
  }

  return res.json();
}

export function getDownloadUrl(sessionId: string): string {
  return `${API_BASE}/download/${sessionId}`;
}

export async function insertPdfText(
  sessionId: string,
  page: number,
  text: string,
  x: number,
  y: number,
  fontSize: number = 14,
  fontWeight: string = 'normal',
  fontFamily: string = 'Helvetica',
  color?: string,
  underlined?: boolean
): Promise<EditResult> {
  const res = await fetch(`${API_BASE}/insert-text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      page,
      text,
      x,
      y,
      fontSize,
      fontWeight,
      fontFamily,
      color,
      underlined,
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Insert text failed' }));
    throw new Error(err.detail || 'Failed to insert text');
  }

  return res.json();
}

export async function deletePdfImage(
  sessionId: string,
  page: number,
  boundingBox: any
): Promise<EditResult> {
  const res = await fetch(`${API_BASE}/delete-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      page,
      boundingBox,
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Delete image failed' }));
    throw new Error(err.detail || 'Failed to delete image');
  }

  return res.json();
}

export function getPdfImageUrl(
  sessionId: string,
  page: number,
  xref: number | undefined | null,
  boundingBox?: { x: number; y: number; width: number; height: number }
): string {
  const safeXref = typeof xref === 'number' && Number.isFinite(xref) ? xref : 0;
  const params = new URLSearchParams();
  if (boundingBox) {
    params.set('x', String(boundingBox.x));
    params.set('y', String(boundingBox.y));
    params.set('width', String(boundingBox.width));
    params.set('height', String(boundingBox.height));
  }
  const qs = params.toString();
  return `${API_BASE}/image/${encodeURIComponent(sessionId)}/${page}/${safeXref}${qs ? `?${qs}` : ''}`;
}

export async function insertPdfImage(
  sessionId: string,
  page: number,
  boundingBox: any,
  file: File | Blob
): Promise<EditResult> {
  const formData = new FormData();
  formData.append('sessionId', sessionId);
  formData.append('page', page.toString());
  formData.append('boundingBox', JSON.stringify(boundingBox));
  if (file instanceof File) {
    formData.append('file', file);
  } else {
    formData.append('file', file, 'image.png');
  }

  const res = await fetch(`${API_BASE}/insert-image`, {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Insert image failed' }));
    throw new Error(err.detail || 'Failed to insert image');
  }

  return res.json();
}

export async function replacePdfImage(
  sessionId: string,
  page: number,
  boundingBox: any,
  file: File
): Promise<EditResult> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('sessionId', sessionId);
  formData.append('page', page.toString());
  formData.append('boundingBox', JSON.stringify(boundingBox));

  const res = await fetch(`${API_BASE}/replace-image`, {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Replace image failed' }));
    throw new Error(err.detail || 'Failed to replace image');
  }

  return res.json();
}

export async function adjustPdfImage(
  sessionId: string,
  page: number,
  originalBoundingBox: any,
  newBoundingBox: any,
  file?: File | Blob | null,
  cropBox?: any
): Promise<EditResult> {
  const buildFormData = () => {
    const fd = new FormData();
    fd.append('sessionId', sessionId || '');
    fd.append('page', (page || 1).toString());
    const origBoxStr = JSON.stringify(originalBoundingBox || {});
    const newBoxStr = JSON.stringify(newBoundingBox || originalBoundingBox || {});
    fd.append('boundingBox', origBoxStr);
    fd.append('originalBoundingBox', origBoxStr);
    fd.append('newBoundingBox', newBoxStr);

    if (file) {
      if (file instanceof File) {
        fd.append('file', file);
      } else if (file instanceof Blob) {
        fd.append('file', file, 'replacement.png');
      }
    }
    if (cropBox) {
      fd.append('cropBox', JSON.stringify(cropBox));
    }
    return fd;
  };

  const extractDetail = (body: any): string => {
    if (!body) return 'Adjust image failed';
    if (typeof body.detail === 'string') return body.detail;
    if (Array.isArray(body.detail)) {
      // Pydantic v2 validation error — format clearly with field names
      return body.detail
        .map((d: any) => {
          const loc = Array.isArray(d.loc)
            ? d.loc.filter((x: any) => x !== 'body').join('.')
            : '';
          return loc ? `${loc}: ${d.msg || 'invalid'}` : (d.msg || JSON.stringify(d));
        })
        .join('; ');
    }
    if (body.error && typeof body.error === 'string') return body.error;
    return JSON.stringify(body.detail || body);
  };

  let res = await fetch(`${API_BASE}/adjust-image`, {
    method: 'POST',
    body: buildFormData(),
  });

  if (res.status === 404) {
    // /adjust-image not available on this deployment — try /replace-image
    res = await fetch(`${API_BASE}/replace-image`, {
      method: 'POST',
      body: buildFormData(), // fresh FormData — don't reuse consumed stream
    });
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({ detail: 'Adjust image failed' }));
    throw new Error(extractDetail(body));
  }

  return res.json();
}

export async function rotatePdfPage(
  sessionId: string,
  page: number,
  angle: number = 90
): Promise<{ success: boolean; session: SessionInfo; textObjects?: any[]; imageObjects?: any[] }> {
  const res = await fetch(`${API_BASE}/rotate-page`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, page, angle }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Rotate page failed' }));
    throw new Error(err.detail || 'Failed to rotate page');
  }

  return res.json();
}

export async function deletePdfPage(
  sessionId: string,
  page: number
): Promise<{ success: boolean; session: SessionInfo; newPage: number; textObjects?: any[]; imageObjects?: any[] }> {
  const res = await fetch(`${API_BASE}/delete-page`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, page }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Delete page failed' }));
    throw new Error(err.detail || 'Failed to delete page');
  }

  return res.json();
}

export async function redactPdfArea(
  sessionId: string,
  page: number,
  boundingBox: any,
  fillColor: string = '#000000'
): Promise<{ success: boolean; textObjects?: any[]; imageObjects?: any[] }> {
  const res = await fetch(`${API_BASE}/redact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      page,
      boundingBox,
      fillColor,
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Redaction failed' }));
    throw new Error(err.detail || 'Failed to redact content');
  }

  return res.json();
}


export interface AiEditProposal {
  id: string;
  page: number;
  originalText: string;
  suggestedText: string;
  boundingBox?: any;
  origin?: number[];
  font?: {
    family: string;
    size: number;
    weight: string;
    style: string;
  };
  role?: string;
  maxChars?: number;
  availWidthPt?: number;
  estimatedWidthPt?: number;
  fitsFormat?: boolean;
  slots?: any[];
}

export interface AiReviewResponse {
  proposals: AiEditProposal[];
  scannedLines: number;
  model: string;
}

export interface ApplyBatchEditsResult {
  success: boolean;
  appliedCount: number;
  failedCount: number;
  errors?: { page: number; originalText: string; error: string }[];
}

async function extractAiErrorMessage(res: Response, fallback: string): Promise<string> {
  const err = await res.json().catch(() => null);
  const detail = err?.detail;
  if (res.status === 404 && (!detail || detail === 'Not Found')) {
    return `AI endpoint not found on backend (${API_BASE}). Set VITE_API_URL on Vercel to your backend tunnel and redeploy, or redeploy the backend server.`;
  }
  return detail || fallback;
}

export async function generateAiDocumentReview(
  sessionId: string,
  instruction: string,
  page?: number,
  model?: string
): Promise<AiReviewResponse> {
  const res = await fetch(`${API_BASE}/ai-review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      instruction,
      page: page ?? null,
      ...(model ? { model } : {}),
    }),
  });

  if (!res.ok) {
    throw new Error(await extractAiErrorMessage(res, 'Failed to analyze PDF with AI'));
  }

  return res.json();
}

export async function applyApprovedEdits(
  sessionId: string,
  edits: {
    page: number;
    originalText: string;
    newText: string;
    targetTextId?: string;
    boundingBox?: any;
    origin?: number[];
    slots?: any[];
  }[]
): Promise<ApplyBatchEditsResult> {
  const res = await fetch(`${API_BASE}/apply-edits`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, edits }),
  });

  if (!res.ok) {
    throw new Error(await extractAiErrorMessage(res, 'Failed to rewrite PDF'));
  }

  return res.json();
}

export interface SuggestContextOptions {
  page?: number;
  targetTextId?: string;
  fontSize?: number;
  fontFamily?: string;
  fontWeight?: string;
  maxWidthPt?: number;
}

export async function getAiSuggestions(
  sessionId: string,
  text: string,
  model?: string,
  options?: SuggestContextOptions
): Promise<string[]> {
  const res = await fetch(`${API_BASE}/suggest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      text,
      ...(model ? { model } : {}),
      ...options,
    }),
  });

  if (!res.ok) {
    throw new Error(await extractAiErrorMessage(res, 'Failed to get AI suggestions'));
  }

  const data = await res.json();
  return Array.isArray(data?.suggestions) ? data.suggestions : [];
}


export async function* chatWithPdf(
  sessionId: string,
  messages: { role: string; content: string }[],
  model?: string,
  mode: 'chat' | 'insert' = 'chat',
  signal?: AbortSignal
): AsyncGenerator<string, void, unknown> {
  const res = await fetch(`${API_BASE}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      sessionId,
      messages,
      ...(model ? { model } : {}),
      mode,
    }),
  });

  if (!res.ok) {
    throw new Error(await extractAiErrorMessage(res, 'Failed to communicate with AI'));
  }

  if (!res.body) {
    throw new Error('Response body is null');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    yield decoder.decode(value, { stream: true });
  }
}

