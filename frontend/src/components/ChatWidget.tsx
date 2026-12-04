import { useState, useRef, useEffect } from 'react';
import { MessageSquare, X, Send, Bot, Wand2, Trash2, Copy, Check } from 'lucide-react';
import { chatWithPdf } from '../services/api';
import { cleanAiText } from '../utils/cleanAiText';

interface ChatWidgetProps {
  sessionId: string;
  onOpenAiReview?: () => void;
}

const STARTER_PROMPTS = [
  'Summarize this document clearly',
  'List the key points in this PDF',
  'Check this document for errors',
];

function renderCleanMessage(content: string) {
  const cleaned = cleanAiText(content, true);
  if (!cleaned) return null;

  const lines = cleaned.split('\n');
  return (
    <div className="ai-chat-formatted">
      {lines.map((line, index) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return <div key={index} className="ai-chat-spacer" />;
        }
        if (trimmed.startsWith('• ')) {
          return (
            <div key={index} className="ai-chat-list-row">
              <span className="ai-chat-bullet">•</span>
              <span>{trimmed.slice(2).trim()}</span>
            </div>
          );
        }
        const numberedMatch = trimmed.match(/^(\d+[.)])\s+(.*)$/);
        if (numberedMatch) {
          return (
            <div key={index} className="ai-chat-list-row">
              <span className="ai-chat-num">{numberedMatch[1]}</span>
              <span>{numberedMatch[2]}</span>
            </div>
          );
        }
        return (
          <p key={index} className="ai-chat-paragraph">
            {trimmed}
          </p>
        );
      })}
    </div>
  );
}

export function ChatWidget({ sessionId, onOpenAiReview }: ChatWidgetProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<{ role: string; content: string }[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const chatAbortFlagRef = useRef<number>(0);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages, isOpen]);

  const sendPrompt = async (rawPrompt: string) => {
    const trimmed = rawPrompt.trim();
    if (!trimmed || isLoading) return;

    const requestToken = ++chatAbortFlagRef.current;
    const userMessage = { role: 'user', content: trimmed };
    const newMessages = [...messages, userMessage];
    setMessages(newMessages);
    setInput('');
    setIsLoading(true);

    try {
      const stream = chatWithPdf(sessionId, newMessages, 'llama3.2:1b');
      let assistantContent = '';

      setMessages((prev) => [...prev, { role: 'assistant', content: '' }]);

      for await (const chunk of stream) {
        if (chatAbortFlagRef.current !== requestToken) return;
        if (chunk.includes('[ERROR:')) {
          const cleanError = chunk.replace(/^\[ERROR:\s*|\s*\]$/g, '');
          throw new Error(cleanError || 'AI request failed.');
        }
        assistantContent += chunk;
        const formatted = cleanAiText(assistantContent, false);
        setMessages((prev) => {
          if (prev.length === 0) return prev;
          const updated = [...prev];
          updated[updated.length - 1] = { role: 'assistant', content: formatted };
          return updated;
        });
      }

      if (chatAbortFlagRef.current === requestToken) {
        const finalFormatted = cleanAiText(assistantContent, true);
        setMessages((prev) => {
          if (prev.length === 0) return prev;
          const updated = [...prev];
          updated[updated.length - 1] = { role: 'assistant', content: finalFormatted };
          return updated;
        });
      }
    } catch (err: any) {
      if (chatAbortFlagRef.current !== requestToken) return;
      const errorMsg = `Error: ${err.message || 'Connection failed.'}`;
      setMessages((prev) => {
        const updated = [...prev];
        const last = updated[updated.length - 1];
        if (last && last.role === 'assistant' && !last.content) {
          updated[updated.length - 1] = { role: 'assistant', content: errorMsg };
          return updated;
        }
        return [...updated, { role: 'assistant', content: errorMsg }];
      });
    } finally {
      if (chatAbortFlagRef.current === requestToken) {
        setIsLoading(false);
      }
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    sendPrompt(input);
  };

  const handleClearChat = () => {
    chatAbortFlagRef.current += 1;
    setMessages([]);
    setIsLoading(false);
    setCopiedIdx(null);
  };

  const handleCopyMessage = async (idx: number, content: string) => {
    try {
      await navigator.clipboard.writeText(cleanAiText(content, true));
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx((curr) => (curr === idx ? null : curr)), 1500);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <div className="ai-chat-floating-root">
      {isOpen ? (
        <div className="ai-chat-panel" role="dialog" aria-label="PDF AI Assistant">
          {/* Header */}
          <div className="ai-chat-header">
            <div className="ai-chat-header-title">
              <div className="ai-chat-header-icon">
                <Bot size={16} />
              </div>
              <div>
                <div className="ai-chat-title-text">PDF AI Assistant</div>
                <div className="ai-chat-subtitle-text">Clean document Q&amp;A</div>
              </div>
            </div>

            <div className="ai-chat-header-actions">
              {onOpenAiReview && (
                <button
                  type="button"
                  className="ai-chat-rewrite-btn"
                  onClick={() => {
                    setIsOpen(false);
                    onOpenAiReview();
                  }}
                  title="AI reads PDF, generates suggestions, and rewrites after you click OK"
                >
                  <Wand2 size={12} />
                  <span>Rewrite PDF</span>
                </button>
              )}
              {messages.length > 0 && (
                <button
                  type="button"
                  className="ai-chat-icon-btn"
                  onClick={handleClearChat}
                  title="Clear chat"
                  aria-label="Clear chat"
                >
                  <Trash2 size={15} />
                </button>
              )}
              <button
                type="button"
                className="ai-chat-icon-btn"
                onClick={() => setIsOpen(false)}
                title="Close assistant"
                aria-label="Close assistant"
              >
                <X size={17} />
              </button>
            </div>
          </div>

          {/* Messages */}
          <div className="ai-chat-messages">
            {messages.length === 0 ? (
              <div className="ai-chat-empty">
                <div className="ai-chat-empty-badge">
                  <Bot size={20} />
                </div>
                <p className="ai-chat-empty-title">Ask anything about this PDF</p>
                <p className="ai-chat-empty-desc">
                  Get clear, structured answers without markdown clutter.
                </p>
                <div className="ai-chat-starters">
                  {STARTER_PROMPTS.map((starter) => (
                    <button
                      key={starter}
                      type="button"
                      className="ai-chat-starter-btn"
                      onClick={() => sendPrompt(starter)}
                      disabled={isLoading}
                    >
                      {starter}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m, i) => {
                const isUser = m.role === 'user';
                const isLastStreaming = isLoading && i === messages.length - 1 && !isUser;
                return (
                  <div
                    key={i}
                    className={`ai-chat-row ${isUser ? 'user' : 'assistant'}`}
                  >
                    {!isUser && (
                      <div className="ai-chat-avatar">
                        <Bot size={14} />
                      </div>
                    )}
                    <div className={`ai-chat-bubble ${isUser ? 'user' : 'assistant'}`}>
                      {isUser ? (
                        <div className="ai-chat-user-text">{m.content}</div>
                      ) : m.content ? (
                        <>
                          {renderCleanMessage(m.content)}
                          {!isLastStreaming && (
                            <div className="ai-chat-bubble-footer">
                              <button
                                type="button"
                                className="ai-chat-copy-btn"
                                onClick={() => handleCopyMessage(i, m.content)}
                                title="Copy response"
                              >
                                {copiedIdx === i ? <Check size={11} /> : <Copy size={11} />}
                                <span>{copiedIdx === i ? 'Copied' : 'Copy'}</span>
                              </button>
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="ai-chat-thinking">Thinking...</div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Input */}
          <form onSubmit={handleSubmit} className="ai-chat-input-bar">
            <input
              type="text"
              className="ai-chat-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about this PDF..."
              disabled={isLoading}
            />
            <button
              type="submit"
              className="ai-chat-send-btn"
              disabled={isLoading || !input.trim()}
              aria-label="Send message"
            >
              <Send size={15} />
            </button>
          </form>
        </div>
      ) : (
        <button
          type="button"
          className="ai-chat-fab"
          onClick={() => setIsOpen(true)}
          aria-label="Open PDF AI Assistant"
          title="Open PDF AI Assistant"
        >
          <MessageSquare size={22} />
        </button>
      )}
    </div>
  );
}
