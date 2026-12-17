import React, { useEffect, useState } from 'react';
import type { FallbackAction, FallbackSeverity, TailoredInstructionCard } from '../../guided/types';

export interface FallbackGuidanceCardProps {
  card: TailoredInstructionCard;
  onAction: (action: FallbackAction) => void;
  onSaveDebugReport?: () => void;
  busy?: boolean;
  className?: string;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to textarea fallback
  }

  try {
    if (typeof document !== 'undefined') {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      return copied;
    }
  } catch {
    return false;
  }
  return false;
}

function SeverityIcon({ severity }: { severity: FallbackSeverity }) {
  if (severity === 'error') {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="10" stroke="#f87171" strokeWidth="2" />
        <path d="M12 7v6" stroke="#f87171" strokeWidth="2" strokeLinecap="round" />
        <circle cx="12" cy="16.5" r="1.2" fill="#f87171" />
      </svg>
    );
  }
  if (severity === 'warning') {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 3L2.5 20h19L12 3z"
          stroke="#fbbf24"
          strokeWidth="2"
          strokeLinejoin="round"
        />
        <path d="M12 9.5v5" stroke="#fbbf24" strokeWidth="2" strokeLinecap="round" />
        <circle cx="12" cy="17.2" r="1.1" fill="#fbbf24" />
      </svg>
    );
  }
  if (severity === 'action') {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="10" stroke="#2dd4bf" strokeWidth="2" />
        <path
          d="M9.5 9.5a2.5 2.5 0 0 1 4.9.8c0 1.7-2.4 2-2.4 3.7"
          stroke="#2dd4bf"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <circle cx="12" cy="17" r="1.1" fill="#2dd4bf" />
      </svg>
    );
  }
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="10" stroke="#38bdf8" strokeWidth="2" />
      <path d="M12 10.5v6" stroke="#38bdf8" strokeWidth="2" strokeLinecap="round" />
      <circle cx="12" cy="7.5" r="1.1" fill="#38bdf8" />
    </svg>
  );
}

export const FallbackGuidanceCard: React.FC<FallbackGuidanceCardProps> = ({
  card,
  onAction,
  onSaveDebugReport,
  busy = false,
  className = ''
}) => {
  const [snippetCopied, setSnippetCopied] = useState(false);
  const [copiedActionId, setCopiedActionId] = useState<string | null>(null);

  useEffect(() => {
    setSnippetCopied(false);
    setCopiedActionId(null);
  }, [card.scenarioId, card.commandSnippet]);

  const handleCopySnippet = async () => {
    if (!card.commandSnippet) return;
    const ok = await copyTextToClipboard(card.commandSnippet);
    if (ok) {
      setSnippetCopied(true);
      setTimeout(() => setSnippetCopied(false), 2500);
    }
  };

  const handleActionClick = async (action: FallbackAction) => {
    if (action.kind === 'copy-command' || action.kind === 'copy-link') {
      const textToCopy = action.copyText ?? card.commandSnippet ?? '';
      const ok = await copyTextToClipboard(textToCopy);
      if (ok) {
        setCopiedActionId(action.id);
        setTimeout(() => {
          setCopiedActionId((curr) => (curr === action.id ? null : curr));
        }, 2500);
      }
    }
    onAction(action);
  };

  const severityClass = `guided-fallback--${card.severity}`;

  return (
    <div
      className={`guided-fallback ${severityClass} ${className}`.trim()}
      role={card.severity === 'error' ? 'alert' : 'region'}
      aria-label={card.title}
      data-testid={`fallback-card-${card.scenarioId}`}
    >
      <div className="guided-fallback-head">
        <div className="guided-fallback-icon">
          <SeverityIcon severity={card.severity} />
        </div>
        <div style={{ minWidth: 0, flex: 1 }}>
          <h3 className="guided-card-title" data-testid="fallback-card-title">
            {card.title}
          </h3>
          <p className="guided-body-text" style={{ marginTop: '4px' }}>
            {card.summary}
          </p>
        </div>
      </div>

      {card.steps.length > 0 && (
        <ol className="guided-steps-list" data-testid="fallback-card-steps">
          {card.steps.map((step, idx) => (
            <li key={idx}>{step}</li>
          ))}
        </ol>
      )}

      {card.commandSnippet && (
        <div className="guided-snippet-box" data-testid="fallback-snippet-box">
          <pre className="guided-snippet-code">
            <code>{card.commandSnippet}</code>
          </pre>
          <button
            type="button"
            className="btn btn--soft btn--sm"
            onClick={() => void handleCopySnippet()}
            data-testid="fallback-copy-snippet-btn"
          >
            {snippetCopied ? 'Copied!' : 'Copy'}
          </button>
        </div>
      )}

      {card.secondaryTip && (
        <p className="guided-muted-text" data-testid="fallback-secondary-tip">
          {card.secondaryTip}
        </p>
      )}

      {(card.actions.length > 0 || onSaveDebugReport) && (
        <div className="guided-action-stack">
          {card.actions.map((action) => {
            const isCopied = copiedActionId === action.id;
            return (
              <button
                key={action.id}
                type="button"
                disabled={busy}
                className={action.primary ? 'btn--cta-primary' : 'btn btn--soft'}
                onClick={() => void handleActionClick(action)}
                data-testid={`fallback-action-${action.kind}`}
              >
                {isCopied ? 'Copied!' : action.label}
              </button>
            );
          })}
          {onSaveDebugReport && (
            <button
              type="button"
              disabled={busy}
              className="btn btn--soft"
              onClick={onSaveDebugReport}
              data-testid="fallback-action-save-debug-report"
            >
              Save Error Report to Drive
            </button>
          )}
        </div>
      )}
    </div>
  );
};
