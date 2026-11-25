import { AlertTriangle, RefreshCw } from 'lucide-react';

export default function NodeConnectionAlert({
  chain,
  message,
  title,
  onRetry,
}: {
  chain: string;
  message: string;
  title?: string;
  onRetry?: () => void;
}) {
  return (
    <div className="node-connection-alert" role="alert" aria-label={`${chain} node error`}>
      <AlertTriangle size={18} aria-hidden="true" />
      <div>
        <strong>{title ?? `${chain} node unavailable`}</strong>
        <p>{message}</p>
        {onRetry ? (
          <button
            type="button"
            className="icon-btn"
            onClick={onRetry}
            aria-label={`Retry ${chain} node`}
            title={`Retry ${chain} node`}
          >
            <RefreshCw size={18} />
          </button>
        ) : null}
      </div>
    </div>
  );
}
