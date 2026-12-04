import React, { useState, useEffect } from 'react';
import { Bot, Check, CheckCircle2, FileText, Loader2, RotateCcw, Sparkles, X, AlertCircle } from 'lucide-react';
import { generateAiDocumentReview, type AiEditProposal } from '../services/api';

interface ReviewProposalItem extends AiEditProposal {
  approved: boolean;
  editedText: string;
}

interface AIReviewModalProps {
  sessionId: string;
  currentPage: number;
  totalPages: number;
  isOpen: boolean;
  onClose: () => void;
  onApplyApproved: (
    edits: {
      page: number;
      originalText: string;
      newText: string;
      targetTextId?: string;
      boundingBox?: any;
      origin?: number[];
      slots?: any[];
    }[]
  ) => Promise<void>;
}

const QUICK_INSTRUCTIONS = [
  'Fix grammar, spelling, and clarity while keeping concise phrasing.',
  'Make the tone more formal and professional.',
  'Simplify wording and make sentences shorter.',
];

export const AIReviewModal: React.FC<AIReviewModalProps> = ({
  sessionId,
  currentPage,
  totalPages,
  isOpen,
  onClose,
  onApplyApproved,
}) => {
  const [instruction, setInstruction] = useState(QUICK_INSTRUCTIONS[0]);
  const [scope, setScope] = useState<'page' | 'all'>('page');
  const [step, setStep] = useState<'setup' | 'review'>('setup');
  const [isGenerating, setIsGenerating] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [scannedLines, setScannedLines] = useState(0);
  const [proposals, setProposals] = useState<ReviewProposalItem[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
  }, [isOpen]);

  if (!isOpen) return null;

  const handleGenerate = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isGenerating || isApplying) return;

    setIsGenerating(true);
    setError(null);
    try {
      const targetPage = scope === 'page' ? currentPage : undefined;
      const res = await generateAiDocumentReview(sessionId, instruction.trim(), targetPage);
      const items: ReviewProposalItem[] = (res.proposals || []).map((p) => ({
        ...p,
        approved: true,
        editedText: p.suggestedText,
      }));
      setScannedLines(res.scannedLines || 0);
      setProposals(items);
      setStep('review');
    } catch (err: any) {
      setError(err.message || 'Failed to read PDF and generate suggestions.');
    } finally {
      setIsGenerating(false);
    }
  };

  const approvedEdits = proposals.filter(
    (p) => p.approved && p.editedText.trim() && p.editedText.trim() !== p.originalText.trim()
  );

  const handleConfirmRewrite = async () => {
    if (approvedEdits.length === 0 || isApplying) return;
    setIsApplying(true);
    setError(null);
    try {
      await onApplyApproved(
        approvedEdits.map((item) => ({
          page: item.page,
          originalText: item.originalText,
          newText: item.editedText.trim(),
          targetTextId: item.id,
          boundingBox: item.boundingBox,
          origin: item.origin,
          slots: item.slots,
        }))
      );
      setStep('setup');
      setProposals([]);
      onClose();
    } catch (err: any) {
      setError(err.message || 'Failed to rewrite PDF with approved suggestions.');
    } finally {
      setIsApplying(false);
    }
  };

  const handleClose = () => {
    if (isGenerating || isApplying) return;
    onClose();
  };

  return (
    <div className="ai-review-backdrop" onClick={handleClose} role="dialog" aria-modal="true" aria-label="AI Review and Rewrite PDF">
      <div className="ai-review-modal" onClick={(e) => e.stopPropagation()}>
        <div className="ai-review-header">
          <div className="ai-review-title-group">
            <div className="ai-review-badge">
              <Sparkles size={16} />
            </div>
            <div>
              <h3 className="ai-review-title">AI Read &amp; Rewrite PDF</h3>
              <p className="ai-review-subtitle">
                AI reads your PDF and proposes edits. Changes apply only after you approve and click OK.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="ai-review-close-btn"
            onClick={handleClose}
            disabled={isGenerating || isApplying}
            aria-label="Close modal"
          >
            <X size={18} />
          </button>
        </div>

        {step === 'setup' ? (
          <form onSubmit={handleGenerate} className="ai-review-body">
            {totalPages > 1 && (
              <div className="ai-review-section">
                <label className="ai-review-label">Pages to Read</label>
                <div className="ai-review-scope-row">
                  <button
                    type="button"
                    className={`ai-review-chip ${scope === 'page' ? 'active' : ''}`}
                    onClick={() => setScope('page')}
                  >
                    <FileText size={13} />
                    <span>Current Page (Page {currentPage})</span>
                  </button>
                  <button
                    type="button"
                    className={`ai-review-chip ${scope === 'all' ? 'active' : ''}`}
                    onClick={() => setScope('all')}
                  >
                    <FileText size={13} />
                    <span>Entire Document ({totalPages} pages)</span>
                  </button>
                </div>
              </div>
            )}

            <div className="ai-review-section">
              <label className="ai-review-label" htmlFor="ai-review-instruction">
                What should the AI improve or rewrite?
              </label>
              <div className="ai-review-presets">
                {QUICK_INSTRUCTIONS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`ai-review-preset-btn ${instruction === preset ? 'active' : ''}`}
                    onClick={() => setInstruction(preset)}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <textarea
                id="ai-review-instruction"
                className="ai-review-textarea"
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
                placeholder="Describe what changes you want across the PDF..."
                disabled={isGenerating}
                rows={3}
              />
            </div>

            {error && (
              <div className="ai-review-error">
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>{error}</span>
              </div>
            )}

            <div className="ai-review-footer">
              <button
                type="button"
                className="ai-review-btn-secondary"
                onClick={handleClose}
                disabled={isGenerating}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="ai-review-btn-primary"
                disabled={isGenerating || !instruction.trim()}
              >
                {isGenerating ? <Loader2 size={15} className="spin" /> : <Bot size={15} />}
                <span>{isGenerating ? 'Reading PDF & Generating...' : 'Read PDF & Generate'}</span>
              </button>
            </div>
          </form>
        ) : (
          <div className="ai-review-body">
            <div className="ai-review-summary-bar">
              <span>
                Read <strong>{scannedLines}</strong> text line{scannedLines === 1 ? '' : 's'} •{' '}
                <strong>{proposals.length}</strong> suggestion{proposals.length === 1 ? '' : 's'}
              </span>
              {proposals.length > 0 && (
                <div className="ai-review-select-actions">
                  <button
                    type="button"
                    className="ai-review-link-btn"
                    onClick={() => setProposals((prev) => prev.map((p) => ({ ...p, approved: true })))}
                  >
                    Approve All
                  </button>
                  <span>·</span>
                  <button
                    type="button"
                    className="ai-review-link-btn"
                    onClick={() => setProposals((prev) => prev.map((p) => ({ ...p, approved: false })))}
                  >
                    Clear
                  </button>
                </div>
              )}
            </div>

            {proposals.length === 0 ? (
              <div className="ai-review-empty-state">
                <CheckCircle2 size={28} color="var(--accent)" />
                <p>No edits needed — or try a more specific instruction.</p>
              </div>
            ) : (
              <div className="ai-review-list">
                {proposals.map((item, idx) => (
                  <div
                    key={`${item.page}-${item.id}`}
                    className={`ai-review-card ${item.approved ? 'approved' : ''}`}
                  >
                    <div className="ai-review-card-top">
                      <label className="ai-review-checkbox-label">
                        <input
                          type="checkbox"
                          checked={item.approved}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setProposals((prev) =>
                              prev.map((p, i) => (i === idx ? { ...p, approved: checked } : p))
                            );
                          }}
                          disabled={isApplying}
                        />
                        <span>Approve edit</span>
                      </label>
                      <div className="ai-review-card-badges">
                        {item.font && (
                          <span className="ai-review-format-pill" title="Detected PDF font & size">
                            {item.font.size}pt {item.font.family}
                            {item.font.weight === 'bold' ? ' Bold' : ''}
                            {item.slots && item.slots.length > 1 ? ` · ${item.slots.length} lines` : ''}
                          </span>
                        )}
                        {item.maxChars ? (
                          <span
                            className={`ai-review-fit-pill ${
                              item.editedText.trim().length <= item.maxChars ? 'ok' : 'warn'
                            }`}
                            title={`Budget: ${item.maxChars} chars at ${item.font?.size || 11}pt`}
                          >
                            {item.editedText.trim().length <= item.maxChars
                              ? `Fits (${item.editedText.trim().length}/${item.maxChars})`
                              : `Long (${item.editedText.trim().length}/${item.maxChars})`}
                          </span>
                        ) : null}
                        <span className="ai-review-page-pill">Page {item.page}</span>
                      </div>
                    </div>

                    <div className="ai-review-diff-block">
                      <div className="ai-review-diff-label">Original</div>
                      <div className="ai-review-original">{item.originalText}</div>
                    </div>

                    <div className="ai-review-diff-block">
                      <div className="ai-review-diff-label">Suggested Rewrite (editable)</div>
                      <textarea
                        className="ai-review-edit-input"
                        value={item.editedText}
                        onChange={(e) => {
                          const val = e.target.value;
                          setProposals((prev) =>
                            prev.map((p, i) => (i === idx ? { ...p, editedText: val, approved: true } : p))
                          );
                        }}
                        disabled={isApplying}
                        rows={2}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {error && (
              <div className="ai-review-error">
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>{error}</span>
              </div>
            )}

            <div className="ai-review-footer">
              <button
                type="button"
                className="ai-review-btn-secondary"
                onClick={() => {
                  setStep('setup');
                  setError(null);
                }}
                disabled={isApplying}
              >
                <RotateCcw size={14} />
                <span>Back</span>
              </button>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  className="ai-review-btn-secondary"
                  onClick={handleClose}
                  disabled={isApplying}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="ai-review-btn-primary"
                  onClick={handleConfirmRewrite}
                  disabled={isApplying || approvedEdits.length === 0}
                >
                  {isApplying ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
                  <span>
                    {isApplying
                      ? 'Rewriting PDF...'
                      : `OK — Rewrite PDF (${approvedEdits.length})`}
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
