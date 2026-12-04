import React, { useState } from 'react';
import { Bot, Loader2, Sparkles, X } from 'lucide-react';
import { chatWithPdf } from '../services/api';
import { cleanAiText } from '../utils/cleanAiText';

interface AITextInsertModalProps {
  sessionId: string;
  isOpen: boolean;
  onClose: () => void;
  onInsert: (generatedText: string) => void;
}

export const AITextInsertModal: React.FC<AITextInsertModalProps> = ({
  sessionId,
  isOpen,
  onClose,
  onInsert,
}) => {
  const [prompt, setPrompt] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || isGenerating) return;

    setIsGenerating(true);
    setError(null);

    try {
      const stream = chatWithPdf(sessionId, [{ role: 'user', content: prompt.trim() }], 'llama3.2:1b', 'insert');
      let text = '';
      for await (const chunk of stream) {
        if (chunk.includes('[ERROR:')) {
          setError(chunk.replace(/^\[ERROR:\s*|\s*\]$/g, ''));
          return;
        }
        text += chunk;
      }
      const trimmed = cleanAiText(text, true);
      if (!trimmed) {
        setError('AI returned empty text. Please try a clearer prompt.');
        return;
      }
      onInsert(trimmed);
      setPrompt('');
      onClose();
    } catch (err: any) {
      setError(err.message || 'Generation failed.');
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
      backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 1000,
      display: 'flex', alignItems: 'center', justifyContent: 'center'
    }}>
      <div style={{
        backgroundColor: 'var(--surface-1)',
        borderRadius: 'var(--r-lg)',
        width: '400px',
        padding: '24px',
        boxShadow: 'var(--shadow-xl)',
        position: 'relative'
      }}>
        <button 
          onClick={onClose} 
          style={{ position: 'absolute', top: '16px', right: '16px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-2)' }}
        >
          <X size={18} />
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px', fontSize: '18px', fontWeight: 600 }}>
          <Sparkles size={20} color="var(--accent)" /> AI Text Generator
        </div>
        <p style={{ color: 'var(--text-2)', fontSize: '14px', marginBottom: '16px' }}>
          Describe what you want to write. The AI will generate the text and let you place it anywhere on the page.
        </p>
        <form onSubmit={handleGenerate}>
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="e.g. Write a professional closing paragraph..."
            disabled={isGenerating}
            style={{
              width: '100%',
              height: '100px',
              padding: '12px',
              borderRadius: 'var(--r-sm)',
              border: '1px solid var(--border)',
              backgroundColor: 'var(--surface-2)',
              color: 'var(--text-1)',
              resize: 'none',
              marginBottom: '16px',
              fontFamily: 'inherit',
              fontSize: '14px'
            }}
          />
          {error && <div style={{ color: 'var(--danger)', fontSize: '13px', marginBottom: '16px' }}>{error}</div>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
            <button
              type="button"
              onClick={onClose}
              disabled={isGenerating}
              style={{ padding: '8px 16px', borderRadius: 'var(--r-sm)', border: '1px solid var(--border)', background: 'var(--surface-2)', cursor: 'pointer', color: 'var(--text-1)' }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isGenerating || !prompt.trim()}
              style={{ 
                padding: '8px 16px', 
                borderRadius: 'var(--r-sm)', 
                border: 'none', 
                background: 'var(--accent)', 
                color: 'white', 
                cursor: (isGenerating || !prompt.trim()) ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '6px'
              }}
            >
              {isGenerating ? <Loader2 size={16} className="spin" /> : <Bot size={16} />}
              Generate & Place
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
