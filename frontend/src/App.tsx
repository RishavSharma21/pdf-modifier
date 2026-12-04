import { useState, useEffect, useCallback, useRef } from 'react';
import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { Toolbar } from './components/Toolbar';
import { Dropzone } from './components/Dropzone';
import { PdfViewer } from './components/PdfViewer';
import { FindReplacePanel } from './components/FindReplacePanel';
import { ShortcutsPanel } from './components/ShortcutsPanel';
import { PullToRefresh } from './components/PullToRefresh';
import { MobilePagesSheet } from './components/MobilePagesSheet';
import { ChatWidget } from './components/ChatWidget';
import { AITextInsertModal } from './components/AITextInsertModal';
import { AIReviewModal } from './components/AIReviewModal';
import { useToast } from './components/Toast';
import * as pdfjsLib from 'pdfjs-dist';
// @ts-ignore
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  uploadPdf,
  getSession,
  analyzePage,
  editPdfText,
  deletePdfImage,
  adjustPdfImage,
  insertPdfImage,
  rotatePdfPage,
  deletePdfPage,
  redactPdfArea,
  insertPdfText,
  undoPdfEdit,
  redoPdfEdit,
  getDownloadUrl,
  startKeepAlivePing,
  applyApprovedEdits,
} from './services/api';
import type { SessionInfo, EditableText, ImageObject } from './types/pdf';

// Ensure PDF.js worker is ready immediately before any getDocument call
pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

// Start keep-alive immediately — prevents Render cold starts on deployed site
startKeepAlivePing();

// Helper to keep text objects sorted stably in document reading order
export const sortEditableTexts = (arr: EditableText[]): EditableText[] => {
  return [...arr].sort((a, b) => {
    const pA = a.pageNumber || 1;
    const pB = b.pageNumber || 1;
    if (pA !== pB) return pA - pB;
    const yA = a.boundingBox?.y || 0;
    const yB = b.boundingBox?.y || 0;
    if (Math.abs(yA - yB) > 2) return yA - yB;
    const xA = a.boundingBox?.x || 0;
    const xB = b.boundingBox?.x || 0;
    return xA - xB;
  });
};

export function App() {
  const { showToast } = useToast();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [sharedPdfDoc, setSharedPdfDoc] = useState<any>(null);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [scale, setScale] = useState<number>(1.25);
  const [editableObjects, setEditableObjects] = useState<EditableText[]>([]);
  const [imageObjects, setImageObjects] = useState<ImageObject[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isDownloading, setIsDownloading] = useState<boolean>(false);
  const [forceSkeleton] = useState<boolean>(false);
  const [pdfRefreshKey, setPdfRefreshKey] = useState<number>(0);
  const [editCount, setEditCount] = useState<number>(0);
  const [redoCount, setRedoCount] = useState<number>(0);
  const [isFindReplaceOpen, setIsFindReplaceOpen] = useState<boolean>(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState<boolean>(false);
  const [activeMatchKey, setActiveMatchKey] = useState<string | null>(null);
  const [allSearchMatchIds, setAllSearchMatchIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isEditingActive, setIsEditingActive] = useState<boolean>(false);
  const [isAiTextModalOpen, setIsAiTextModalOpen] = useState(false);
  const [isAiReviewModalOpen, setIsAiReviewModalOpen] = useState(false);
  const [aiGeneratedText, setAiGeneratedText] = useState<string>('');
  const [isAddTextMode, setIsAddTextMode] = useState<boolean>(false);
  const [isMobilePagesOpen, setIsMobilePagesOpen] = useState<boolean>(false);
  const [lastModifiedPage, setLastModifiedPage] = useState<number | null>(null);
  const [isMobileScreen, setIsMobileScreen] = useState<boolean>(() => {
    return typeof window !== 'undefined' ? window.innerWidth <= 768 : false;
  });

  useEffect(() => {
    const handleWinResize = () => {
      setIsMobileScreen(window.innerWidth <= 768);
    };
    window.addEventListener('resize', handleWinResize);
    return () => window.removeEventListener('resize', handleWinResize);
  }, []);

  // Light / Dark Theme Management with LocalStorage Persistence (Default: Light)
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('pdf_modifier_theme');
    if (saved === 'dark' || saved === 'light') return saved;
    return 'light';
  });

  const isInitialMount = useRef(true);

  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      document.documentElement.setAttribute('data-theme', theme);
      return;
    }

    document.documentElement.classList.add('theme-transitioning');
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('pdf_modifier_theme', theme);

    const timer = setTimeout(() => {
      document.documentElement.classList.remove('theme-transitioning');
    }, 280);

    return () => clearTimeout(timer);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const toggleThemeRef = useRef(toggleTheme);
  useEffect(() => {
    toggleThemeRef.current = toggleTheme;
  }, [toggleTheme]);

  const [isRestoringSession, setIsRestoringSession] = useState<boolean>(() => {
    return !!new URLSearchParams(window.location.search).get('session');
  });

  // ---------------------------------------------------------------------------
  // Session Persistence on Refresh & History (Back / Forward) Navigation
  // ---------------------------------------------------------------------------
  // Restore active session ONLY when the URL explicitly contains ?session=…
  // Visiting bare "/" always shows the home/upload screen and clears any stale session.
  useEffect(() => {
    let isMounted = true;
    const restoreSession = async () => {
      const params = new URLSearchParams(window.location.search);
      const urlSessionId = params.get('session');
      const urlPage = parseInt(params.get('page') || '1', 10);

      // If the URL has no session param, treat it as a fresh home visit.
      // Clear any stale localStorage entry so the user always starts clean.
      if (!urlSessionId) {
        localStorage.removeItem('pdf_active_session_id');
        setIsRestoringSession(false);
        return;
      }

      // Only use the explicit URL session id (no localStorage fallback for bare /)
      const targetSessionId = urlSessionId;

      if (!targetSessionId) {
        setIsRestoringSession(false);
        return;
      }

      try {
        setIsLoading(true);
        const info = await getSession(targetSessionId);
        if (!isMounted) return;

        setSession(info);
        const validPage = Math.min(Math.max(urlPage || 1, 1), info.pageCount || 1);
        setCurrentPage(validPage);
        localStorage.setItem('pdf_active_session_id', info.sessionId);

        // Synchronize URL query params
        const newParams = new URLSearchParams(window.location.search);
        newParams.set('session', info.sessionId);
        newParams.set('page', String(validPage));
        window.history.replaceState(
          { type: 'editor', sessionId: info.sessionId, page: validPage },
          '',
          `?${newParams.toString()}`
        );
      } catch (err) {
        console.warn('Could not restore previous session:', err);
        localStorage.removeItem('pdf_active_session_id');
        window.history.replaceState(null, '', window.location.pathname);
      } finally {
        if (isMounted) {
          setIsLoading(false);
          setIsRestoringSession(false);
        }
      }
    };

    restoreSession();
    return () => {
      isMounted = false;
    };
  }, []);

  // Listen to browser Back / Forward buttons (popstate)
  useEffect(() => {
    const handlePopState = async () => {
      const params = new URLSearchParams(window.location.search);
      const querySessionId = params.get('session');
      const queryPage = parseInt(params.get('page') || '1', 10);

      // If user navigated back to home (no session in URL)
      if (!querySessionId) {
        setSession(null);
        localStorage.removeItem('pdf_active_session_id');
        setIsFindReplaceOpen(false);
        setIsShortcutsOpen(false);
        return;
      }

      // If session changed in history
      if (session?.sessionId !== querySessionId) {
        try {
          setIsLoading(true);
          const info = await getSession(querySessionId);
          setSession(info);
          setCurrentPage(Math.min(Math.max(queryPage || 1, 1), info.pageCount || 1));
          localStorage.setItem('pdf_active_session_id', info.sessionId);
        } catch {
          setSession(null);
          localStorage.removeItem('pdf_active_session_id');
        } finally {
          setIsLoading(false);
        }
      } else {
        // Just page changed
        setCurrentPage(Math.min(Math.max(queryPage || 1, 1), session.pageCount || 1));
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [session?.sessionId, session?.pageCount]);

  // Keep URL query param ?page=X synchronized when page changes
  useEffect(() => {
    if (!session) return;
    const params = new URLSearchParams(window.location.search);
    const currentPageInUrl = parseInt(params.get('page') || '1', 10);
    if (currentPageInUrl !== currentPage) {
      params.set('session', session.sessionId);
      params.set('page', String(currentPage));
      window.history.replaceState(
        { type: 'editor', sessionId: session.sessionId, page: currentPage },
        '',
        `?${params.toString()}`
      );
    }
  }, [session, currentPage]);

  // Scroll-wheel zoom on the main canvas area
  const canvasViewportRef = useRef<HTMLDivElement>(null);
  const handleWheel = useCallback((e: WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const delta = e.deltaY > 0 ? -0.1 : 0.1;
    setScale((prev) => Math.min(Math.max(prev + delta, 0.5), 3.0));
  }, []);

  useEffect(() => {
    const el = canvasViewportRef.current;
    if (!el) return;
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [handleWheel]);

  // Completely skip hover tooltips across the editor for a clean, distraction-free UI
  useEffect(() => {
    const suppressNativeTooltips = (e: MouseEvent) => {
      const el = (e.target as HTMLElement)?.closest('[title]') as HTMLElement | null;
      if (el) el.removeAttribute('title');
    };
    document.addEventListener('mouseover', suppressNativeTooltips, true);
    return () => document.removeEventListener('mouseover', suppressNativeTooltips, true);
  }, []);

  // ---------------------------------------------------------------------------
  // Global keyboard shortcuts — ref pattern avoids stale closures.
  // keyStateRef is updated every render so handlers always see current state.
  // ---------------------------------------------------------------------------
  const keyStateRef = useRef({
    session: null as SessionInfo | null,
    editCount: 0,
    redoCount: 0,
    currentPage: 1,
    totalPages: 1,
    isFindReplaceOpen: false,
  });

  // Keep ref in sync on every render (no cost, just a ref write)
  keyStateRef.current = {
    session,
    editCount,
    redoCount,
    currentPage,
    totalPages: session?.pageCount ?? 1,
    isFindReplaceOpen,
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Never intercept when the user is typing in an input or textarea
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      const s = keyStateRef.current;
      const ctrl = e.ctrlKey || e.metaKey;

      // Ctrl+Z — Undo
      if (ctrl && e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        if (s.session && s.editCount > 0) handleUndoRef.current();
        return;
      }

      // Ctrl+Y or Ctrl+Shift+Z — Redo
      if ((ctrl && e.key === 'y') || (ctrl && e.shiftKey && e.key === 'z')) {
        e.preventDefault();
        if (s.session && s.redoCount > 0) handleRedoRef.current();
        return;
      }

      // Ctrl+F — Find & Replace
      if (ctrl && e.key === 'f') {
        e.preventDefault();
        if (s.session) setIsFindReplaceOpen((v) => !v);
        return;
      }

      // T — Toggle Add Text mode (Desktop only)
      if (!ctrl && !e.altKey && (e.key === 't' || e.key === 'T') && s.session && !isMobileScreen) {
        e.preventDefault();
        setIsAddTextMode((v) => !v);
        return;
      }

      // Escape — Exit Add Text mode
      if (e.key === 'Escape') {
        setIsAddTextMode(false);
      }

      // Ctrl++ or Ctrl+= — Zoom In
      if (ctrl && (e.key === '+' || e.key === '=')) {
        e.preventDefault();
        setScale((prev) => Math.min(prev + 0.25, 3.0));
        return;
      }

      // Ctrl+- — Zoom Out
      if (ctrl && e.key === '-') {
        e.preventDefault();
        setScale((prev) => Math.max(prev - 0.25, 0.5));
        return;
      }

      // Ctrl+0 — Fit to Width (Best Editing Ratio)
      if (ctrl && e.key === '0') {
        e.preventDefault();
        handleFitWidthRef.current();
        return;
      }

      // Ctrl+9 — Fit Entire Page to Screen
      if (ctrl && e.key === '9') {
        e.preventDefault();
        handleFitPageRef.current();
        return;
      }

      // Arrow Left / Up — previous page
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowUp') && s.session) {
        e.preventDefault();
        setCurrentPage((prev) => Math.max(1, prev - 1));
        return;
      }

      // Ctrl+Shift+L — Toggle Light / Dark theme
      if (ctrl && e.shiftKey && (e.key === 'L' || e.key === 'l')) {
        e.preventDefault();
        toggleThemeRef.current();
        return;
      }

      // Arrow Right / Down — next page
      if ((e.key === 'ArrowRight' || e.key === 'ArrowDown') && s.session) {
        e.preventDefault();
        setCurrentPage((prev) => Math.min(s.totalPages, prev + 1));
        return;
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []); // Empty deps — intentional, we use refs above


  // Fast Client-Side Page Analysis Cache (Instantaneous page navigation without server lag)
  const pageAnalysisCache = useRef<Map<number, { textObjects: EditableText[]; imageObjects: ImageObject[] }>>(new Map());

  // Clear cache on new session or home visit
  useEffect(() => {
    pageAnalysisCache.current.clear();
  }, [session?.sessionId]);

  // Analyze page whenever session or currentPage changes
  useEffect(() => {
    if (!session) return;

    // Fast Path: If page data is already cached, apply immediately in 0ms!
    const cached = pageAnalysisCache.current.get(currentPage);
    if (cached) {
      setEditableObjects((prev) => {
        const hasCurrentPage = prev.some((o) => (o.pageNumber || 1) === currentPage);
        if (hasCurrentPage) return prev;
        const others = prev.filter((o) => (o.pageNumber || 1) !== currentPage);
        return sortEditableTexts([...others, ...cached.textObjects]);
      });
      setImageObjects((prev) => {
        const hasCurrentPage = prev.some((img: any) => (img.pageNumber || 1) === currentPage);
        if (hasCurrentPage) return prev;
        const others = prev.filter((img: any) => (img.pageNumber || 1) !== currentPage);
        return [...others, ...cached.imageObjects];
      });
      return;
    }

    let isMounted = true;
    const fetchPageData = async () => {
      try {
        // Do NOT trigger isProcessing(true) here! isProcessing is exclusively for mutation/saving states.
        const res = await analyzePage(session.sessionId, currentPage);
        if (isMounted) {
          const texts = res.textObjects || [];
          const images = res.imageObjects || [];
          pageAnalysisCache.current.set(currentPage, { textObjects: texts, imageObjects: images });
          setEditableObjects((prev) => {
            const others = prev.filter((o) => (o.pageNumber || 1) !== currentPage);
            return sortEditableTexts([...others, ...texts]);
          });
          setImageObjects((prev) => {
            const others = prev.filter((img: any) => (img.pageNumber || 1) !== currentPage);
            return [...others, ...images];
          });
        }
      } catch (err) {
        console.error('Failed to analyze page:', err);
      }
    };

    fetchPageData();
    return () => {
      isMounted = false;
    };
  }, [session?.sessionId, currentPage]);

  // Background pre-fetch pages gently during idle periods without saturating backend CPU
  useEffect(() => {
    if (!session || !session.pages || session.pages.length <= 1) return;
    let isCancelled = false;

    const prefetch = async () => {
      // Prioritize adjacent pages first: currentPage + 1, currentPage - 1, then the rest
      const remainingPages = session.pages
        .filter((p) => p.page !== currentPage && !pageAnalysisCache.current.has(p.page))
        .sort((a, b) => Math.abs(a.page - currentPage) - Math.abs(b.page - currentPage));

      for (const p of remainingPages) {
        if (isCancelled) break;
        try {
          const res = await analyzePage(session.sessionId, p.page);
          if (isCancelled) break;
          if (res?.textObjects) {
            pageAnalysisCache.current.set(p.page, {
              textObjects: res.textObjects,
              imageObjects: res.imageObjects || [],
            });
            setEditableObjects((prev) => {
              const others = prev.filter((o) => (o.pageNumber || 1) !== p.page);
              return sortEditableTexts([...others, ...res.textObjects]);
            });
          }
        } catch {
          // Silent — will load on demand when user navigates
        }
        // Polite pause between pages so the backend stays 100% responsive for user edits
        await new Promise((r) => setTimeout(r, 800));
      }
    };

    const t = setTimeout(prefetch, 1200);
    return () => {
      isCancelled = true;
      clearTimeout(t);
    };
  }, [session?.sessionId]);

  // Calculate dynamic optimal editing ratio (Fit Width) or whole-page overview (Fit Page)
  const calculateOptimalScale = useCallback(
    (mode: 'width' | 'page' = 'width', customPage?: number) => {
      if (!session) return 2.0;
      const pageNum = customPage ?? currentPage;
      const pageMeta = session.pages.find((p) => p.page === pageNum) || session.pages[0];
      if (!pageMeta || !pageMeta.width) return 2.0;

      const viewportEl = document.getElementById('canvas-viewport');
      const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
      let availableWidth = 0;

      if (viewportEl && viewportEl.clientWidth > 0) {
        // Mobile: 8px left + 8px right = 16px. Desktop: 40px left + 40px right = 80px
        const padding = isMobile ? 16 : 80;
        availableWidth = viewportEl.clientWidth - padding;
      } else {
        const sidebarWidth = isMobile ? 0 : 200;
        availableWidth = Math.max(window.innerWidth - sidebarWidth - (isMobile ? 16 : 100), 280);
      }

      if (mode === 'width') {
        const raw = availableWidth / pageMeta.width;
        // Precision 2 decimal places, clamped between 0.35 (phone width fit) and 3.0
        return Math.min(Math.max(Math.round(raw * 100) / 100, 0.35), 3.0);
      } else {
        const widthScale = availableWidth / pageMeta.width;
        if (isMobile) {
          return Math.min(Math.max(Math.round(widthScale * 100) / 100, 0.35), 1.5);
        }
        // Balanced Overview Ratio for desktop
        const balanced = Math.round((widthScale * 0.62) * 20) / 20;
        return Math.min(Math.max(balanced, 1.15), 1.35);
      }
    },
    [session, currentPage]
  );

  // Auto-fit document to best editing ratio once session and workspace are ready
  const autoFitSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!session) {
      autoFitSessionIdRef.current = null;
      return;
    }
    if (autoFitSessionIdRef.current === session.sessionId) return;
    autoFitSessionIdRef.current = session.sessionId;

    const timer = setTimeout(() => {
      // Calculate optimal fit-to-width so all text lines and margins are 100% visible without cutoff
      const opt = calculateOptimalScale('width', 1);
      setScale(opt);
    }, 60);
    return () => clearTimeout(timer);
  }, [session, calculateOptimalScale]);

  // Mobile orientation change (only trigger on substantial horizontal width change, not URL bar height collapse)
  const lastMobileWidthRef = useRef<number>(typeof window !== 'undefined' ? window.innerWidth : 0);
  useEffect(() => {
    let resizeTimer: any;
    const handleResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const curWidth = window.innerWidth;
        if (Math.abs(curWidth - lastMobileWidthRef.current) > 40) {
          lastMobileWidthRef.current = curWidth;
          if (curWidth <= 768 && session) {
            // Keep full document clearly visible on orientation flip
            setScale(calculateOptimalScale('width'));
          }
        }
      }, 200);
    };
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      clearTimeout(resizeTimer);
    };
  }, [session, calculateOptimalScale]);

  // Handle file selection with zero-latency instant client-side preview
  const handleFileSelected = async (file: File) => {
    try {
      setIsLoading(true);
      setLastModifiedPage(null);

      // Instantly start reading local bytes into PDF.js in the background (0ms network delay!)
      file.arrayBuffer().then(async (buf) => {
        try {
          const loadingTask = pdfjsLib.getDocument({
            data: new Uint8Array(buf),
            disableStream: true,
            disableRange: true,
            disableAutoFetch: false,
            cMapUrl: '/cmaps/',
            cMapPacked: true,
            standardFontDataUrl: '/standard_fonts/',
            wasmUrl: '/wasm/',
          });
          const doc = await loadingTask.promise;
          setSharedPdfDoc(doc);
        } catch (e) {
          console.warn('Instant local PDF parse note:', e);
        }
      });

      const sessionInfo = await uploadPdf(file);
      setSession(sessionInfo);
      setCurrentPage(1);
      localStorage.setItem('pdf_active_session_id', sessionInfo.sessionId);

      // Pre-populate page 1 analysis immediately if provided by backend upload (saves 1 sequential roundtrip!)
      if (sessionInfo.initialAnalysis) {
        const texts = sessionInfo.initialAnalysis.textObjects || [];
        const images = sessionInfo.initialAnalysis.imageObjects || [];
        pageAnalysisCache.current.set(1, { textObjects: texts, imageObjects: images });
        setEditableObjects(texts);
        setImageObjects(images);
      }

      // Push history state so the browser back button returns to the home screen instead of exiting the site!
      window.history.pushState(
        { type: 'editor', sessionId: sessionInfo.sessionId, page: 1 },
        '',
        `?session=${encodeURIComponent(sessionInfo.sessionId)}&page=1`
      );

      // Instantly compute best editing ratio for the uploaded document
      const firstPage = sessionInfo.pages[0];
      if (firstPage && firstPage.width) {
        const viewportEl = document.getElementById('canvas-viewport');
        const availableWidth =
          viewportEl && viewportEl.clientWidth > 0
            ? viewportEl.clientWidth - 80
            : Math.max(window.innerWidth - 200 - 100, 320);
        const raw = availableWidth / firstPage.width;
        const initialScale = Math.min(Math.max(Math.round(raw * 100) / 100, 0.5), 3.0);
        setScale(initialScale);
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to upload document', 'error');
    } finally {
      setIsLoading(false);
    }
  };

  // Handle zoom controls
  const handleZoomIn = () => setScale((prev) => Math.min(Math.round((prev + 0.25) * 100) / 100, 3.0));
  const handleZoomOut = () => setScale((prev) => Math.max(Math.round((prev - 0.25) * 100) / 100, 0.5));
  const handleFitWidth = useCallback(() => {
    const opt = calculateOptimalScale('width');
    setScale(opt);
  }, [calculateOptimalScale]);
  const handleFitPage = useCallback(() => {
    const opt = calculateOptimalScale('page');
    setScale(opt);
  }, [calculateOptimalScale]);

  // Go back to home / upload screen
  const handleGoHome = () => {
    localStorage.removeItem('pdf_active_session_id');
    window.history.pushState(null, '', window.location.pathname);
    setIsRestoringSession(false);
    setSession(null);
    setCurrentPage(1);
    setEditableObjects([]);
    setImageObjects([]);
    setEditCount(0);
    setRedoCount(0);
    setPdfRefreshKey(0);
    setLastModifiedPage(null);
    setActiveMatchKey(null);
    setAllSearchMatchIds([]);
    setSearchQuery('');
    setIsFindReplaceOpen(false);
  };

  const handleMatchChange = useCallback((activeKey: string | null, allIds: string[], query: string = '', targetPage?: number) => {
    setActiveMatchKey((prev) => (prev === activeKey ? prev : activeKey));
    setSearchQuery((prev) => (prev === query ? prev : query));
    if (targetPage && targetPage !== currentPage) {
      setCurrentPage(targetPage);
    }
    setAllSearchMatchIds((prev) => {
      if (prev.length === allIds.length && prev.every((id, idx) => id === allIds[idx])) {
        return prev;
      }
      return allIds;
    });
  }, [currentPage]);

  // Seamless Background PDF Refresh: loads the updated PDF document in the background
  // and swaps sharedPdfDoc directly without clearing it to null.
  // This completely stops screen, canvas, and sidebar flickering!
  const refreshPdfDoc = useCallback(async (sessionId: string) => {
    try {
      const nextKey = Date.now();
      const freshDoc = await pdfjsLib.getDocument({
        url: `${getDownloadUrl(sessionId)}?v=${nextKey}`,
        disableStream: true,
        disableRange: true,
        disableAutoFetch: false,
        cMapUrl: '/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: '/standard_fonts/',
        wasmUrl: '/wasm/',
      }).promise;
      setSharedPdfDoc(freshDoc);
      setPdfRefreshKey((prev) => prev + 1);
    } catch (e) {
      console.warn('Silent PDF doc reload note:', e);
      setPdfRefreshKey((prev) => prev + 1);
    }
  }, []);

    const loadPdfFromBase64 = useCallback(async (b64: string) => {
      const binary = atob(b64);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      return pdfjsLib.getDocument({
        data: bytes,
        disableStream: true,
        disableRange: true,
        disableAutoFetch: false,
        cMapUrl: '/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: '/standard_fonts/',
        wasmUrl: '/wasm/',
      }).promise;
    }, []);

  // Serialize backend text mutations sequentially per session so rapid edits never race or drop changes,
  // while the UI updates optimistically in 0ms.
  const editQueueRef = useRef<Promise<void>>(Promise.resolve());
  const editSeqRef = useRef<number>(0);

  // Handle edit commit with Optimistic Update
  const handleCommitEdit = async (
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
  ) => {
    if (!session) return;
    const targetPage = pageNumber ?? currentPage;
    setLastModifiedPage(targetPage);
    if (pageNumber && pageNumber !== currentPage) {
      setCurrentPage(pageNumber);
    }

    // 1. Optimistic Instant In-Memory Update (strictly match the target object, never unrelated identical text)
    setEditableObjects((prev) =>
      prev.map((obj) => {
        const objPage = obj.pageNumber || 1;
        const idMatches = Boolean(targetTextId && obj.id === targetTextId);
        const bboxMatches =
          !targetTextId &&
          boundingBox &&
          objPage === targetPage &&
          Math.abs((obj.boundingBox?.x || 0) - (boundingBox.x || 0)) < 2 &&
          Math.abs((obj.boundingBox?.y || 0) - (boundingBox.y || 0)) < 2;
        if (idMatches || bboxMatches) {
          const updatedFont = { ...obj.font };
          if (color) {
            const c = color.replace('#', '');
            if (c.length === 6) {
              const r = parseInt(c.slice(0, 2), 16) / 255;
              const g = parseInt(c.slice(2, 4), 16) / 255;
              const b = parseInt(c.slice(4, 6), 16) / 255;
              updatedFont.color = [r, g, b];
            }
          }
          if (fontSize !== undefined) {
            updatedFont.size = fontSize;
          }
          if (fontFamily !== undefined) {
            updatedFont.family = fontFamily;
          }
          if (fontWeight !== undefined) {
            updatedFont.weight = fontWeight === 'bold' ? 'bold' : 'normal';
          }
          return {
            ...obj,
            text: newText,
            font: updatedFont,
            underlined: underlined !== undefined ? Boolean(underlined) : (obj as any).underlined,
          } as any;
        }
        return obj;
      })
    );

    const mySeq = ++editSeqRef.current;

    const runMutation = async () => {
      try {
        setIsProcessing(true);
        const res = await editPdfText(
          session.sessionId,
          targetPage,
          originalText,
          newText,
          color,
          targetTextId,
          boundingBox,
          origin,
          underlined,
          fontSize,
          fontFamily,
          fontWeight
        );

        const isLatest = mySeq === editSeqRef.current;

        if (isLatest && res.textObjects && res.textObjects.length > 0) {
          const newTexts = res.textObjects;
          setEditableObjects((prev) => {
            const others = prev.filter((o) => (o.pageNumber || 1) !== targetPage);
            return sortEditableTexts([...others, ...newTexts]);
          });
          pageAnalysisCache.current.set(targetPage, { textObjects: newTexts, imageObjects: res.imageObjects || [] });
        } else {
          pageAnalysisCache.current.delete(targetPage);
        }
        if (isLatest && res.imageObjects) {
          const newImages = res.imageObjects;
          setImageObjects((prev) => {
            const others = prev.filter((img: any) => (img.pageNumber || 1) !== targetPage);
            return [...others, ...newImages];
          });
        }

        setEditCount((prev) => prev + 1);
        setRedoCount(0);

        if (isLatest) {
          setIsProcessing(false);
          if (res.pdfBase64) {
            try {
              const freshDoc = await loadPdfFromBase64(res.pdfBase64);
              if (mySeq === editSeqRef.current) {
                setSharedPdfDoc(freshDoc);
                setPdfRefreshKey((prev) => prev + 1);
              }
            } catch {
              refreshPdfDoc(session.sessionId);
            }
          } else {
            refreshPdfDoc(session.sessionId);
          }
        }
      } catch (err: any) {
        showToast(err.message || 'Failed to edit text', 'error');
        pageAnalysisCache.current.delete(targetPage);
        if (mySeq === editSeqRef.current) {
          try {
            const pageRes = await analyzePage(session.sessionId, targetPage);
            setEditableObjects((prev) => {
              const others = prev.filter((o) => (o.pageNumber || 1) !== targetPage);
              return sortEditableTexts([...others, ...(pageRes.textObjects || [])]);
            });
            setImageObjects((prev) => {
              const others = prev.filter((img: any) => (img.pageNumber || 1) !== targetPage);
              return [...others, ...(pageRes.imageObjects || [])];
            });
          } catch {}
        }
      } finally {
        if (mySeq === editSeqRef.current) {
          setIsProcessing(false);
        }
      }
    };

    const queued = editQueueRef.current.then(runMutation, runMutation);
    editQueueRef.current = queued;
    await queued;
  };

  const handleApplyAiReviewEdits = async (
    edits: {
      page: number;
      originalText: string;
      newText: string;
      targetTextId?: string;
      boundingBox?: any;
      origin?: number[];
      slots?: any[];
    }[]
  ) => {
    if (!session || edits.length === 0) return;
    const targetPage = edits[0].page || currentPage;
    setLastModifiedPage(targetPage);
    try {
      setIsProcessing(true);
      const res = await applyApprovedEdits(session.sessionId, edits);
      setEditCount((prev) => prev + 1);
      setRedoCount(0);
      await refreshAllPagesAnalysis(session.sessionId, currentPage, session.pages);
      await refreshPdfDoc(session.sessionId);
      const count = res.appliedCount ?? edits.length;
      showToast(`PDF rewritten (${count} edit${count === 1 ? '' : 's'} applied)`, 'success');
    } catch (err: any) {
      showToast(err.message || 'Failed to rewrite PDF with approved edits', 'error');
      throw err;
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle deleting an image/logo
  const handleDeleteImage = async (boundingBox: any, pageNumber?: number) => {
    if (!session) return;
    const targetPage = pageNumber ?? currentPage;
    setLastModifiedPage(targetPage);
    try {
      setIsProcessing(true);
      const res = await deletePdfImage(session.sessionId, targetPage, boundingBox);
      pageAnalysisCache.current.delete(targetPage);
      if (res.textObjects) setEditableObjects(res.textObjects);
      if (res.imageObjects) setImageObjects(res.imageObjects);
      setEditCount((prev) => prev + 1);
      setRedoCount(0);
      if (res.pdfBase64) {
        try {
          const freshDoc = await loadPdfFromBase64(res.pdfBase64);
          setSharedPdfDoc(freshDoc);
        } catch {
          await refreshPdfDoc(session.sessionId);
        }
      } else {
        await refreshPdfDoc(session.sessionId);
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to delete image', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle adjusting an image/logo (move, resize, crop, or replace)
  const handleAdjustImage = async (
    originalBoundingBox: any,
    newBoundingBox: any,
    file?: File | Blob | null,
    cropBox?: any,
    pageNumber?: number
  ): Promise<boolean> => {
    if (!session) return false;
    const targetPage = pageNumber ?? currentPage;
    setLastModifiedPage(targetPage);
    try {
      setIsProcessing(true);
      const res = await adjustPdfImage(
        session.sessionId,
        targetPage,
        originalBoundingBox,
        newBoundingBox,
        file,
        cropBox
      );
      pageAnalysisCache.current.delete(targetPage);
      if (res.textObjects) setEditableObjects(res.textObjects);
      if (res.imageObjects) setImageObjects(res.imageObjects);
      setEditCount((prev) => prev + 1);
      setRedoCount(0);
      if (res.pdfBase64) {
        try {
          const freshDoc = await loadPdfFromBase64(res.pdfBase64);
          setSharedPdfDoc(freshDoc);
        } catch {
          await refreshPdfDoc(session.sessionId);
        }
      } else {
        await refreshPdfDoc(session.sessionId);
      }
      return true;
    } catch (err: any) {
      const msg = (typeof err?.message === 'string' ? err.message : null) || 'Failed to adjust image';
      showToast(msg, 'error');
      return false;
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle inserting a brand-new image onto a page
  const handleInsertImage = async (
    pageNumber: number,
    boundingBox: any,
    file: File | Blob
  ): Promise<boolean> => {
    if (!session) return false;
    setLastModifiedPage(pageNumber);
    try {
      setIsProcessing(true);
      const res = await insertPdfImage(session.sessionId, pageNumber, boundingBox, file);
      pageAnalysisCache.current.delete(pageNumber);
      if (res.textObjects) setEditableObjects(res.textObjects);
      if (res.imageObjects) setImageObjects(res.imageObjects);
      setEditCount((prev) => prev + 1);
      setRedoCount(0);
      if (res.pdfBase64) {
        try {
          const freshDoc = await loadPdfFromBase64(res.pdfBase64);
          setSharedPdfDoc(freshDoc);
        } catch {
          await refreshPdfDoc(session.sessionId);
        }
      } else {
        await refreshPdfDoc(session.sessionId);
      }
      return true;
    } catch (err: any) {
      const msg = (typeof err?.message === 'string' ? err.message : null) || 'Failed to insert image';
      showToast(msg, 'error');
      return false;
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle rotating a page by 90 degrees with instant optimistic update
  const handleRotatePage = async (pageNumber: number) => {
    if (!session) return;
    setLastModifiedPage(pageNumber);

    // 1. INSTANT OPTIMISTIC IN-MEMORY ROTATION (0ms)
    // Synchronously update session.pages so both the sidebar thumbnail and main page
    // render rotated on the very next frame using the in-memory PDF document!
    setSession((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        pages: prev.pages.map((p) => {
          if (p.page !== pageNumber) return p;
          const nextRotation = ((p.rotation || 0) + 90) % 360;
          return {
            ...p,
            width: p.height,
            height: p.width,
            rotation: nextRotation,
          };
        }),
      };
    });

    // 2. Persist to backend asynchronously in the background
    try {
      const res = await rotatePdfPage(session.sessionId, pageNumber, 90);
      pageAnalysisCache.current.delete(pageNumber);
      if (res.session) {
        setSession(res.session);
      }
      if (res.textObjects) {
        setEditableObjects((prev) => {
          const others = prev.filter((o) => (o.pageNumber || 1) !== pageNumber);
          return [...others, ...(res.textObjects || [])];
        });
      }
      if (res.imageObjects) {
        setImageObjects((prev) => {
          const others = prev.filter((img: any) => (img.pageNumber || 1) !== pageNumber);
          return [...others, ...(res.imageObjects || [])];
        });
      }
      setEditCount((prev) => prev + 1);
      setRedoCount(0);
      // Background reload so subsequent download matches exact PyMuPDF bytes
      refreshPdfDoc(session.sessionId);
    } catch (err: any) {
      showToast(err.message || 'Failed to rotate page', 'error');
    }
  };

  // Handle deleting a page
  const handleDeletePage = async (pageNumber: number) => {
    if (!session) return;
    setLastModifiedPage(null);
    if (session.pageCount <= 1) {
      showToast('Cannot delete the only page', 'error');
      return;
    }
    try {
      setIsProcessing(true);
      const res = await deletePdfPage(session.sessionId, pageNumber);
      if (res.session) {
        setSession(res.session);
      }
      pageAnalysisCache.current.clear();
      const newPage = res.newPage || Math.min(currentPage, res.session?.pageCount || 1);
      setCurrentPage(newPage);
      if (res.textObjects) {
        setEditableObjects(res.textObjects);
      }
      if (res.imageObjects) {
        setImageObjects(res.imageObjects);
      }
      setEditCount((prev) => prev + 1);
      setRedoCount(0);
      await refreshPdfDoc(session.sessionId);
      showToast(`Page ${pageNumber} deleted`, 'success');
    } catch (err: any) {
      showToast(err.message || 'Failed to delete page', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle permanent stream redaction
  const handleRedactText = async (boundingBox: any, pageNumber?: number) => {
    if (!session) return;
    const targetPage = pageNumber ?? currentPage;
    setLastModifiedPage(targetPage);
    try {
      setIsProcessing(true);
      const res = await redactPdfArea(session.sessionId, targetPage, boundingBox, '#000000');
      pageAnalysisCache.current.delete(targetPage);
      if (res.textObjects) {
        setEditableObjects((prev) => {
          const others = prev.filter((o) => (o.pageNumber || 1) !== targetPage);
          return sortEditableTexts([...others, ...(res.textObjects || [])]);
        });
      }
      if (res.imageObjects) {
        setImageObjects((prev) => {
          const others = prev.filter((img: any) => (img.pageNumber || 1) !== targetPage);
          return [...others, ...(res.imageObjects || [])];
        });
      }
      setEditCount((prev) => prev + 1);
      setRedoCount(0);
      await refreshPdfDoc(session.sessionId);
      showToast('Text redacted', 'success');
    } catch (err: any) {
      showToast(err.message || 'Failed to redact content', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle inserting new text at (x, y) with full typography support & 0ms instant optimistic placement
  const handleInsertText = async (
    text: string,
    x: number,
    y: number,
    pageNumber?: number,
    fontSize: number = 14,
    fontWeight: string = 'normal',
    fontFamily: string = 'Helvetica',
    color?: string,
    underlined?: boolean
  ) => {
    if (!session || !text.trim()) return;
    const targetPage = pageNumber ?? currentPage;
    setLastModifiedPage(targetPage);

    // 1. Instant Optimistic Placement (0ms latency, zero UI freeze!)
    const optimisticId = `inserted_${Date.now()}`;
    const cleanHex = (color || '#000000').replace('#', '');
    const r = cleanHex.length === 6 ? parseInt(cleanHex.slice(0, 2), 16) / 255 : 0;
    const g = cleanHex.length === 6 ? parseInt(cleanHex.slice(2, 4), 16) / 255 : 0;
    const b = cleanHex.length === 6 ? parseInt(cleanHex.slice(4, 6), 16) / 255 : 0;

    const optimisticObj: EditableText = {
      id: optimisticId,
      text: text.trim(),
      pageNumber: targetPage,
      boundingBox: {
        x,
        y,
        width: Math.max(text.trim().length * fontSize * 0.58, 28),
        height: fontSize * 1.25,
      },
      origin: [x, y + fontSize * 0.85],
      font: {
        family: fontFamily || 'Helvetica',
        size: fontSize,
        weight: fontWeight === 'bold' ? 'bold' : 'normal',
        style: 'normal',
        color: [r, g, b],
        embedded: false,
        subsetted: false,
        isCid: false,
        baseFont: fontFamily || 'Helvetica',
      },
      rotation: 0,
      runs: [],
      _isOptimistic: true,
      underlined: Boolean(underlined),
    } as any;

    setEditableObjects((prev) => sortEditableTexts([...prev, optimisticObj]));
    setEditCount((prev) => prev + 1);
    setRedoCount(0);

    const mySeq = ++editSeqRef.current;

    const runInsert = async () => {
      try {
        const res = await insertPdfText(
          session.sessionId,
          targetPage,
          text.trim(),
          x,
          y,
          fontSize,
          fontWeight,
          fontFamily,
          color,
          underlined
        );
        const isLatest = mySeq === editSeqRef.current;
        pageAnalysisCache.current.delete(targetPage);

        if (isLatest && res.textObjects && res.textObjects.length > 0) {
          setEditableObjects((prev) => {
            const others = prev.filter(
              (o) => o.id !== optimisticId && (o.pageNumber || 1) !== targetPage
            );
            return sortEditableTexts([...others, ...(res.textObjects || [])]);
          });
          pageAnalysisCache.current.set(targetPage, {
            textObjects: res.textObjects,
            imageObjects: res.imageObjects || [],
          });
        }
        if (isLatest && res.imageObjects) {
          setImageObjects((prev) => {
            const others = prev.filter((img: any) => (img.pageNumber || 1) !== targetPage);
            return [...others, ...(res.imageObjects || [])];
          });
        }

        if (isLatest) {
          if (res.pdfBase64) {
            try {
              const freshDoc = await loadPdfFromBase64(res.pdfBase64);
              if (mySeq === editSeqRef.current) {
                setSharedPdfDoc(freshDoc);
                setPdfRefreshKey((prev) => prev + 1);
              }
            } catch {
              refreshPdfDoc(session.sessionId);
            }
          } else {
            refreshPdfDoc(session.sessionId);
          }
        }
      } catch (err: any) {
        // Revert optimistic insert on error
        setEditableObjects((prev) => prev.filter((o) => o.id !== optimisticId));
        showToast(err.message || 'Failed to add text', 'error');
      }
    };

    const queued = editQueueRef.current.then(runInsert, runInsert);
    editQueueRef.current = queued;
    await queued;
  };

  // Helper to re-analyze all pages and update editableObjects in stable order
  const refreshAllPagesAnalysis = async (sessionId: string, activePage: number, pagesList?: { page: number }[]) => {
    pageAnalysisCache.current.clear();
    try {
      const activeRes = await analyzePage(sessionId, activePage);
      const activeTexts = activeRes.textObjects || [];
      const activeImages = activeRes.imageObjects || [];
      pageAnalysisCache.current.set(activePage, { textObjects: activeTexts, imageObjects: activeImages });

      let allTexts: EditableText[] = [...activeTexts];
      let allImages: ImageObject[] = [...activeImages];

      setEditableObjects(sortEditableTexts(allTexts));
      setImageObjects(allImages);

      // Re-fetch all other document pages so continuous scroll and Find & Replace have full document data
      if (pagesList && pagesList.length > 1) {
        const otherPages = pagesList.filter((p) => p.page !== activePage);
        const results = await Promise.allSettled(
          otherPages.map((p) => analyzePage(sessionId, p.page).then((r) => ({ page: p.page, res: r })))
        );
        for (const r of results) {
          if (r.status === 'fulfilled' && r.value.res) {
            const pNum = r.value.page;
            const pTexts = r.value.res.textObjects || [];
            const pImages = r.value.res.imageObjects || [];
            pageAnalysisCache.current.set(pNum, { textObjects: pTexts, imageObjects: pImages });
            allTexts = allTexts.filter((o) => (o.pageNumber || 1) !== pNum).concat(pTexts);
            allImages = allImages.filter((img: any) => (img.pageNumber || 1) !== pNum).concat(pImages);
          }
        }
        setEditableObjects(sortEditableTexts(allTexts));
        setImageObjects(allImages);
      }
    } catch (err) {
      console.warn('Failed to refresh page analysis:', err);
    }
  };

  // Handle batch replace all across document with single document refresh
  const handleReplaceAllInDocument = async (matchesToReplace: any[], replacement: string) => {
    if (!session || matchesToReplace.length === 0) return;
    setIsProcessing(true);

    try {
      // 1. Group matches by target object ID
      const objectUpdates = new Map<string, { obj: EditableText; page: number; newText: string }>();

      for (const m of matchesToReplace) {
        const objId = m.obj.id;
        const pageNum = m.obj.pageNumber || currentPage;
        if (!objectUpdates.has(objId)) {
          objectUpdates.set(objId, { obj: m.obj, page: pageNum, newText: m.obj.text });
        }
      }

      // For each object, replace occurrences from right to left (descending startIndex) to avoid drift
      for (const [objId, item] of objectUpdates.entries()) {
        const objMatches = matchesToReplace.filter((m) => m.obj.id === objId);
        const sortedDesc = [...objMatches].sort((a, b) => b.startIndex - a.startIndex);
        let updatedText = item.obj.text;
        for (const m of sortedDesc) {
          const before = updatedText.substring(0, m.startIndex);
          const after = updatedText.substring(m.startIndex + m.length);
          updatedText = before + replacement + after;
        }
        item.newText = updatedText;
      }

      // 2. Perform backend edits sequentially without jumping pages
      let totalModified = 0;
      for (const item of objectUpdates.values()) {
        await editPdfText(
          session.sessionId,
          item.page,
          item.obj.text,
          item.newText,
          undefined,
          item.obj.id,
          item.obj.boundingBox,
          item.obj.origin
        );
        totalModified++;
      }

      setEditCount((prev) => prev + totalModified);
      setRedoCount(0);

      // 3. Refresh analysis across all pages and reload PDF doc once
      await refreshAllPagesAnalysis(session.sessionId, currentPage, session.pages);
      await refreshPdfDoc(session.sessionId);
      showToast(`Replaced ${matchesToReplace.length} occurrence${matchesToReplace.length === 1 ? '' : 's'}`, 'success');
    } catch (err: any) {
      showToast(err.message || 'Failed to replace all occurrences', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle undo edit
  const handleUndo = async () => {
    if (!session || editCount <= 0) return;
    setLastModifiedPage(null);
    try {
      setIsProcessing(true);
      const res = await undoPdfEdit(session.sessionId);
      if (res.success) {
        setEditCount((prev) => Math.max(0, prev - 1));
        setRedoCount((prev) => prev + 1);
        await refreshPdfDoc(session.sessionId);
        // Clear stale cache and reload analysis for ALL pages so reverted words are immediately searchable!
        await refreshAllPagesAnalysis(session.sessionId, currentPage, session.pages);
        showToast('Undo successful', 'success');
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to undo edit', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle redo edit
  const handleRedo = async () => {
    if (!session || redoCount <= 0) return;
    setLastModifiedPage(null);
    try {
      setIsProcessing(true);
      const res = await redoPdfEdit(session.sessionId);
      if (res.success) {
        setEditCount((prev) => prev + 1);
        setRedoCount((prev) => Math.max(0, prev - 1));
        await refreshPdfDoc(session.sessionId);
        await refreshAllPagesAnalysis(session.sessionId, currentPage, session.pages);
        showToast('Redo successful', 'success');
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to redo edit', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  // Stable refs so the keyboard useEffect (empty deps) always calls the current version
  const handleUndoRef = useRef(handleUndo);
  const handleRedoRef = useRef(handleRedo);
  const handleFitWidthRef = useRef(handleFitWidth);
  const handleFitPageRef = useRef(handleFitPage);
  handleUndoRef.current = handleUndo;
  handleRedoRef.current = handleRedo;
  handleFitWidthRef.current = handleFitWidth;
  handleFitPageRef.current = handleFitPage;


  const handleDownloadPdf = async () => {
    if (!session) return;
    try {
      setIsDownloading(true);
      const url = getDownloadUrl(session.sessionId);
      const res = await fetch(url);
      if (!res.ok) throw new Error('Failed to download PDF file');
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      const cleanName = session.filename.toLowerCase().endsWith('.pdf')
        ? session.filename.replace(/\.pdf$/i, '_modified.pdf')
        : `${session.filename}_modified.pdf`;
      a.download = cleanName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      showToast('Document downloaded', 'success');
    } catch (err: any) {
      console.error('Download error:', err);
      showToast(err.message || 'Error downloading PDF', 'error');
    } finally {
      setIsDownloading(false);
    }
  };

  const pdfUrl = session ? `${getDownloadUrl(session.sessionId)}?v=${pdfRefreshKey}` : '';

  return (
    <div className="app-container">
      <Header
        filename={session?.filename || (isRestoringSession ? 'Loading document…' : null)}
        onExportClick={handleDownloadPdf}
        onHomeClick={handleGoHome}
        hasDocument={!!session || isRestoringSession}
        isProcessing={isProcessing}
        isDownloading={isDownloading}
        onFindReplaceClick={session ? () => setIsFindReplaceOpen((v) => !v) : undefined}
        onShortcutsClick={() => setIsShortcutsOpen((v) => !v)}
        theme={theme}
        onToggleTheme={toggleTheme}
        onOpenPagesClick={session ? () => setIsMobilePagesOpen(true) : undefined}
      />

      <div className={`main-workspace ${isEditingActive ? 'is-editing-mode' : ''}`} ref={canvasViewportRef}>
        {!session ? (
          isRestoringSession ? (
            <>
              <aside className="sidebar">
                <div className="sidebar-header">
                  <span>PAGES</span>
                </div>
                <div className="thumbnails-list">
                  <div className="thumbnail-item active">
                    <div className="thumb-preview" style={{ background: 'var(--surface-2)' }}>
                      <div className="skeleton-line" style={{ width: '70%', height: '80%', opacity: 0.15, margin: 'auto' }} />
                    </div>
                    <div className="thumb-label">Page 1</div>
                  </div>
                </div>
              </aside>
              <div className="pdf-viewer-root">
                <div className="canvas-viewport" id="canvas-viewport">
                  <div className="pdf-page-skeleton">
                    <div className="skeleton-shimmer-wave" />
                    <div className="skeleton-content-mock">
                      <div className="skeleton-line skeleton-title" />
                      <div className="skeleton-line skeleton-subtitle" />
                      <div className="skeleton-gap" />
                      <div className="skeleton-line skeleton-p1" />
                      <div className="skeleton-line skeleton-p2" />
                      <div className="skeleton-line skeleton-p3" />
                      <div className="skeleton-gap" />
                      <div className="skeleton-line skeleton-p2" />
                      <div className="skeleton-line skeleton-p1" />
                    </div>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <Dropzone onFileSelected={handleFileSelected} isLoading={isLoading} />
          )
        ) : (
          <>
            {!isMobileScreen && (
              <Sidebar
                pages={session.pages}
                currentPage={currentPage}
                pdfUrl={pdfUrl}
                pdfDoc={sharedPdfDoc}
                modifiedPage={lastModifiedPage}
                onPageSelect={(p) => {
                  setCurrentPage(p);
                  const el = document.getElementById(`pdf-page-${p}`);
                  if (el) el.scrollIntoView({ behavior: 'auto', block: 'start' });
                }}
                onRotatePage={handleRotatePage}
                onDeletePage={handleDeletePage}
              />
            )}

            <PdfViewer
              key={session.sessionId}
              sessionId={session.sessionId}
              pdfUrl={pdfUrl}
              pdfDoc={sharedPdfDoc}
              onPdfDocLoaded={(doc) => setSharedPdfDoc(doc)}
              currentPage={currentPage}
              totalPages={session.pageCount}
              pages={session.pages}
              scale={scale}
              modifiedPage={lastModifiedPage}
              editableObjects={editableObjects}
              imageObjects={imageObjects}
              isProcessing={isProcessing}
              forceSkeleton={forceSkeleton}
              activeMatchKey={activeMatchKey}
              allSearchMatchIds={allSearchMatchIds}
              searchQuery={searchQuery}
              onPageChange={(p, shouldScroll) => {
                setCurrentPage(p);
                if (shouldScroll) {
                  const el = document.getElementById(`pdf-page-${p}`);
                  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
              }}
              onCommitEdit={handleCommitEdit}
              onDeleteImage={handleDeleteImage}
              onReplaceImage={(bbox, file) => handleAdjustImage(bbox, bbox, file)}
              onAdjustImage={handleAdjustImage}
              onInsertImage={handleInsertImage}
              onRedactArea={handleRedactText}
              onActiveEditChange={setIsEditingActive}
              isAddTextMode={isMobileScreen ? false : isAddTextMode}
              onToggleAddText={isMobileScreen ? undefined : () => setIsAddTextMode((v) => !v)}
              onInsertText={handleInsertText}
              onExitAddTextMode={() => setIsAddTextMode(false)}
              isMobile={isMobileScreen}
              aiGeneratedText={aiGeneratedText}
              onClearAiGeneratedText={() => setAiGeneratedText('')}
              onOpenAiReview={() => setIsAiReviewModalOpen(true)}
            />

            {!isEditingActive && (
              <Toolbar
                currentPage={currentPage}
                totalPages={session.pageCount}
                scale={scale}
                onPageChange={(p) => {
                  setCurrentPage(p);
                  setActiveMatchKey(null);
                  setAllSearchMatchIds([]);
                  setSearchQuery('');
                  const el = document.getElementById(`pdf-page-${p}`);
                  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
                onZoomIn={handleZoomIn}
                onZoomOut={handleZoomOut}
                onSetScale={(s) => setScale(s)}
                onFitWidth={handleFitWidth}
                onFitPage={handleFitPage}
                onUndo={handleUndo}
                canUndo={editCount > 0}
                onRedo={handleRedo}
                canRedo={redoCount > 0}
                onOpenPagesSheet={() => setIsMobilePagesOpen(true)}
                onToggleAddText={isMobileScreen ? undefined : () => setIsAddTextMode((v) => !v)}
                isAddTextMode={isMobileScreen ? false : isAddTextMode}
                onToggleAiText={() => setIsAiTextModalOpen(true)}
                onOpenAiReview={() => setIsAiReviewModalOpen(true)}
                isMobile={isMobileScreen}
              />
            )}

            {isFindReplaceOpen && (
              <FindReplacePanel
                isOpen={isFindReplaceOpen}
                onClose={() => {
                  setIsFindReplaceOpen(false);
                  setActiveMatchKey(null);
                  setAllSearchMatchIds([]);
                  setSearchQuery('');
                }}
                editableObjects={editableObjects}
                currentPage={currentPage}
                totalPages={session.pageCount}
                onMatchChange={handleMatchChange}
                onReplaceOne={async (obj, newText) => {
                  await handleCommitEdit(obj.text, newText, undefined, obj.id, obj.boundingBox, obj.origin, obj.pageNumber || currentPage);
                }}
                onReplaceAll={handleReplaceAllInDocument}
              />
            )}

            <MobilePagesSheet
              isOpen={isMobilePagesOpen}
              onClose={() => setIsMobilePagesOpen(false)}
              pages={session.pages}
              currentPage={currentPage}
              pdfDoc={sharedPdfDoc}
              modifiedPage={lastModifiedPage}
              onPageSelect={(p) => {
                setCurrentPage(p);
                const el = document.getElementById(`pdf-page-${p}`);
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
              onRotatePage={handleRotatePage}
              onDeletePage={handleDeletePage}
            />
            <ChatWidget
              key={`chat-${session.sessionId}`}
              sessionId={session.sessionId}
              onOpenAiReview={() => setIsAiReviewModalOpen(true)}
            />
          </>
        )}
      </div>

      <ShortcutsPanel
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />

      <PullToRefresh disabled={isEditingActive || isFindReplaceOpen || isShortcutsOpen || isMobilePagesOpen || isAiReviewModalOpen || isAiTextModalOpen} />

      {session && (
        <>
          <AITextInsertModal
            sessionId={session.sessionId}
            isOpen={isAiTextModalOpen}
            onClose={() => setIsAiTextModalOpen(false)}
            onInsert={(text) => {
              setAiGeneratedText(text);
              setIsAddTextMode(true);
              showToast('AI Text ready. Click on the document to place it.', 'success');
            }}
          />
          <AIReviewModal
            sessionId={session.sessionId}
            currentPage={currentPage}
            totalPages={session.pageCount}
            isOpen={isAiReviewModalOpen}
            onClose={() => setIsAiReviewModalOpen(false)}
            onApplyApproved={handleApplyAiReviewEdits}
          />
        </>
      )}
    </div>
  );
}

export default App;

