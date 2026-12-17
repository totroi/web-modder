import React from 'react';
import type { TransportLogEntry } from '@web-modder/core';

export interface OperationConsoleProps {
  logs: TransportLogEntry[];
  open: boolean;
  onToggle: () => void;
  onClear: () => void;
}

export const OperationConsole: React.FC<OperationConsoleProps> = ({
  logs,
  open,
  onToggle,
  onClear
}) => {
  return (
    <aside
      className="console-drawer"
      aria-label="Operation Console"
      data-testid="operation-console"
    >
      <div className="console-header">
        <div className="btn-row">
          <strong style={{ fontSize: '0.88rem' }}>Operation Console</strong>
          <span className="pill pill--muted" data-testid="console-count">
            {logs.length} event{logs.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn btn--sm"
            onClick={onClear}
            disabled={logs.length === 0}
            data-testid="console-clear-btn"
          >
            Clear
          </button>
          <button
            type="button"
            className="btn btn--sm"
            aria-expanded={open}
            onClick={onToggle}
            data-testid="console-toggle-btn"
          >
            {open ? 'Hide Console' : 'Show Console'}
          </button>
        </div>
      </div>

      {open && (
        <div className="console-body" data-testid="console-log-entries">
          {logs.length === 0 ? (
            <div style={{ color: 'var(--text-muted)' }}>
              No transport events recorded yet. Scan or connect a device to inspect protocol logs.
            </div>
          ) : (
            logs.map((entry, idx) => (
              <div key={`${entry.timestamp}-${idx}`} className="console-line">
                <span className="console-time">
                  {entry.timestamp.slice(11, 19)}
                </span>
                <span className={`console-level--${entry.level}`}>
                  [{entry.level.toUpperCase()}]
                </span>
                <span style={{ color: 'var(--text-secondary)' }}>[{entry.stage}]</span>
                <span>{entry.message}</span>
              </div>
            ))
          )}
        </div>
      )}
    </aside>
  );
};
