import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  ArrowUp,
  Check,
  Copy,
  FileText,
  ListChecks,
  Maximize2,
  Minimize2,
  PenLine,
  RotateCcw,
  Sparkles,
  Square,
  SquarePen,
  Wand2,
  X,
} from 'lucide-react';
import { chatWithPdf } from '../services/api';
import { cleanAiText } from '../utils/cleanAiText';
import { AiAssistantMark } from './BrandLogo';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatWidgetProps {
  sessionId: string;
  onOpenAiReview?: () => void;
}

interface StarterPrompt {
  title: string;
  subtitle: string;
  prompt: string;
  icon: 'summary' | 'list' | 'proof' | 'improve';
}

const STARTER_PROMPTS: StarterPrompt[] = [
  {
    title: 'Summarize PDF',
    subtitle: 'Get the core message fast',
    prompt: 'Summarize this document concisely.',
    icon: 'summary',
  },
  {
    title: 'Key points',
    subtitle: 'Extract main facts & bullets',
    prompt: 'List the key points in this PDF.',
    icon: 'list',
  },
  {
    title: 'Proofread text',
    subtitle: 'Catch typos & phrasing fixes',
    prompt: 'Proofread the text and list any grammar fixes.',
    icon: 'proof',
  },
  {
    title: 'Action items',
    subtitle: 'Spot next steps & edits',
    prompt: 'Suggest 3 improvements or action items for this PDF.',
    icon: 'improve',
  },
];

function renderStarterIcon(kind: StarterPrompt['icon']) {
  switch (kind) {
    case 'summary':
      return <FileText size={14} />;
    case 'list':
      return <ListChecks size={14} />;
    case 'proof':
      return <PenLine size={14} />;
    case 'improve':
      return <Sparkles size={14} />;
  }
}

function renderCleanMessage(content: string, isStreaming = false) {
  const cleaned = cleanAiText(content);
  const lines = cleaned.split('\n');

  const elements = lines.map((line: string, index: number) => {
    const trimmed = line.trim();
    const isLast = index === lines.length - 1;
    const cursor = isLast && isStreaming ? <span className="ai-chat-stream-dot" aria-hidden="true" /> : null;

    if (!trimmed) {
      return <div key={index} className="ai-chat-spacer" />;
    }

    const bulletMatch = trimmed.match(/^•\s+(.*)$/);
    if (bulletMatch) {
      return (
        <div key={index} className="ai-chat-list-row">
          <span className="ai-chat-bullet">•</span>
          <span>
            {bulletMatch[1]}
            {cursor}
          </span>
        </div>
      );
    }

    const numberedMatch = trimmed.match(/^(\d+\.)\s+(.*)$/);
    if (numberedMatch) {
      return (
        <div key={index} className="ai-chat-list-row">
          <span className="ai-chat-num">{numberedMatch[1]}</span>
          <span>
            {numberedMatch[2]}
            {cursor}
          </span>
        </div>
      );
    }

    return (
      <p key={index} className="ai-chat-paragraph">
        {trimmed}
        {cursor}
      </p>
    );
  });

  return elements;
}

export const ChatWidget: React.FC<ChatWidgetProps> = ({ sessionId, onOpenAiReview }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isOpen]);

  useEffect(() => {
    adjustTextareaHeight();
  }, [input, isOpen, adjustTextareaHeight]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const streamConversation = async (historyForApi: Message[]) => {
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setMessages([...historyForApi, { role: 'assistant', content: '' }]);
    setIsLoading(true);

    let fullResponse = '';
    try {
      const stream = chatWithPdf(sessionId, historyForApi, undefined, 'chat', controller.signal);
      for await (const chunk of stream) {
        if (controller.signal.aborted) break;
        fullResponse += chunk;
        setMessages((prev) => {
          const updated = [...prev];
          if (updated.length > 0 && updated[updated.length - 1].role === 'assistant') {
            updated[updated.length - 1] = {
              role: 'assistant',
              content: fullResponse,
            };
          }
          return updated;
        });
      }
    } catch (err: unknown) {
      const isAborted =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError');
      if (isAborted) {
        setMessages((prev) => {
          if (
            prev.length > 0 &&
            prev[prev.length - 1].role === 'assistant' &&
            !prev[prev.length - 1].content.trim()
          ) {
            return prev.slice(0, -1);
          }
          return prev;
        });
      } else {
        const errMsg = err instanceof Error ? err.message : 'Unable to process AI request';
        setMessages((prev) => {
          const updated = [...prev];
          if (updated.length > 0 && updated[updated.length - 1].role === 'assistant') {
            updated[updated.length - 1] = {
              role: 'assistant',
              content: `Error: ${errMsg}`,
            };
          }
          return updated;
        });
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setIsLoading(false);
    }
  };

  const sendPrompt = async (rawPrompt: string) => {
    const trimmed = rawPrompt.trim();
    if (!trimmed || isLoading) return;

    const userMsg: Message = { role: 'user', content: trimmed };
    const nextHistory = [...messages, userMsg];
    setInput('');
    await streamConversation(nextHistory);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendPrompt(input);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!isLoading && input.trim()) {
        void sendPrompt(input);
      }
    }
  };

  const handleStopGenerating = () => {
    abortControllerRef.current?.abort();
  };

  const handleNewChat = () => {
    abortControllerRef.current?.abort();
    setMessages([]);
    setInput('');
    setIsLoading(false);
    setCopiedIdx(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleRegenerate = (assistantIdx: number) => {
    if (isLoading) return;
    let userIdx = -1;
    for (let i = assistantIdx - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user') {
        userIdx = i;
        break;
      }
    }
    if (userIdx === -1) return;
    const truncatedHistory = messages.slice(0, userIdx + 1);
    void streamConversation(truncatedHistory);
  };

  const handleCopyMessage = async (idx: number, content: string) => {
    try {
      await navigator.clipboard.writeText(cleanAiText(content));
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx(null), 1800);
    } catch {
      // Ignore clipboard failures
    }
  };

  return (
    <div className="ai-chat-floating-root">
      {isOpen ? (
        <div
          className={`ai-chat-panel ${isExpanded ? 'is-expanded' : ''}`}
          role="dialog"
          aria-label="PDF AI Assistant"
        >
          {/* Minimalist ChatGPT-style Header */}
          <div className="ai-chat-header">
            <div className="ai-chat-header-title">
              <div className="ai-chat-header-icon">
                <AiAssistantMark size={16} />
              </div>
              <div className="ai-chat-header-meta">
                <div className="ai-chat-title-row">
                  <span className="ai-chat-title-text">PDF AI</span>
                  <span className="ai-chat-model-pill" title="Powered by Llama 3.2">
                    <span className="ai-chat-model-dot" aria-hidden="true" />
                    Llama 3.2
                  </span>
                </div>
              </div>
            </div>

            <div className="ai-chat-header-actions">
              {onOpenAiReview && (
                <button
                  type="button"
                  onClick={onOpenAiReview}
                  className="ai-chat-rewrite-btn"
                  title="Suggest & apply edits directly to PDF text"
                >
                  <Wand2 size={12} />
                  <span>Rewrite PDF</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleNewChat}
                className="ai-chat-icon-btn"
                title="New chat"
                aria-label="Start new chat"
                disabled={messages.length === 0 && !isLoading}
              >
                <SquarePen size={15} />
              </button>
              <button
                type="button"
                onClick={() => setIsExpanded((v) => !v)}
                className="ai-chat-icon-btn ai-chat-expand-btn"
                title={isExpanded ? 'Compact size' : 'Expand view'}
                aria-label={isExpanded ? 'Compact chat view' : 'Expand chat view'}
              >
                {isExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="ai-chat-icon-btn"
                title="Close chat"
                aria-label="Close AI chat"
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {/* Spacious Thread Canvas */}
          <div className="ai-chat-messages">
            {messages.length === 0 ? (
              <div className="ai-chat-empty">
                <div className="ai-chat-empty-badge">
                  <AiAssistantMark size={28} />
                </div>
                <h4 className="ai-chat-empty-title">What can I help with?</h4>
                <p className="ai-chat-empty-desc">
                  Ask anything about your active PDF or jump straight into editing.
                </p>
                <div className="ai-chat-starters">
                  {STARTER_PROMPTS.map((item) => (
                    <button
                      key={item.title}
                      type="button"
                      className="ai-chat-starter-btn"
                      onClick={() => void sendPrompt(item.prompt)}
                      disabled={isLoading}
                    >
                      <span className="ai-chat-starter-icon">{renderStarterIcon(item.icon)}</span>
                      <span className="ai-chat-starter-text">
                        <span className="ai-chat-starter-title">{item.title}</span>
                        <span className="ai-chat-starter-sub">{item.subtitle}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg, idx) => {
                const isLastAssistant =
                  msg.role === 'assistant' && idx === messages.length - 1;
                const isCurrentlyStreaming = isLastAssistant && isLoading;

                if (msg.role === 'user') {
                  return (
                    <div key={idx} className="ai-chat-row user">
                      <div className="ai-chat-bubble user">
                        <div className="ai-chat-user-text">{msg.content}</div>
                      </div>
                    </div>
                  );
                }

                return (
                  <div key={idx} className="ai-chat-row assistant">
                    <div className="ai-chat-avatar" aria-hidden="true">
                      <AiAssistantMark size={14} />
                    </div>
                    <div className="ai-chat-assistant-body">
                      {!msg.content && isCurrentlyStreaming ? (
                        <div className="ai-chat-thinking" aria-label="Thinking">
                          <span className="ai-chat-thinking-dots">
                            <span />
                            <span />
                            <span />
                          </span>
                          <span>Thinking…</span>
                        </div>
                      ) : (
                        <div className="ai-chat-formatted">
                          {renderCleanMessage(msg.content, isCurrentlyStreaming)}
                        </div>
                      )}

                      {msg.content && !isCurrentlyStreaming && (
                        <div className="ai-chat-turn-actions">
                          <button
                            type="button"
                            className="ai-chat-action-chip"
                            onClick={() => void handleCopyMessage(idx, msg.content)}
                            title="Copy response"
                          >
                            {copiedIdx === idx ? <Check size={12} /> : <Copy size={12} />}
                            <span>{copiedIdx === idx ? 'Copied' : 'Copy'}</span>
                          </button>
                          <button
                            type="button"
                            className="ai-chat-action-chip"
                            onClick={() => handleRegenerate(idx)}
                            disabled={isLoading}
                            title="Regenerate response"
                          >
                            <RotateCcw size={12} />
                            <span>Regenerate</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Signature ChatGPT Floating Pill Composer */}
          <form onSubmit={handleSubmit} className="ai-chat-composer-shell">
            <div className="ai-chat-composer-pill">
              <textarea
                ref={textareaRef}
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Message PDF AI..."
                className="ai-chat-textarea"
                aria-label="Message PDF AI"
              />
              {isLoading ? (
                <button
                  type="button"
                  onClick={handleStopGenerating}
                  className="ai-chat-send-btn is-stop"
                  aria-label="Stop generating"
                  title="Stop generating"
                >
                  <Square size={11} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!input.trim()}
                  className="ai-chat-send-btn"
                  aria-label="Send message"
                  title="Send message"
                >
                  <ArrowUp size={16} strokeWidth={2.4} />
                </button>
              )}
            </div>
            <div className="ai-chat-composer-hint">
              PDF AI reads your open document · Shift + Enter for new line
            </div>
          </form>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          className="ai-chat-fab"
          title="Ask PDF AI"
          aria-label="Open AI chat assistant"
        >
          <AiAssistantMark size={23} />
        </button>
      )}
    </div>
  );
};
