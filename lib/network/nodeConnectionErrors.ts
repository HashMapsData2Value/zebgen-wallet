export function nodeConnectionErrorMessage(failure: unknown): string {
  const details =
    failure && typeof failure === 'object' ? (failure as Record<string, unknown>) : {};
  const response =
    details.response && typeof details.response === 'object'
      ? (details.response as Record<string, unknown>)
      : {};
  const message =
    failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : '';
  const parsedStatus =
    /\b(?:HTTP(?:\s+(?:error|status))?|status(?:\s+code)?)\s*[:(]?\s*(\d{3})\b/i.exec(message);
  const status =
    details.status ??
    details.statusCode ??
    response.status ??
    (parsedStatus ? Number(parsedStatus[1]) : undefined);
  if (status === 401) return 'Server denied access (HTTP 401). Check credentials and permissions.';
  if (status === 403) return 'Server denied access (HTTP 403). Your VPN exit IP may be blocked.';
  if (status === 429) return 'Server rate limit reached (HTTP 429).';
  if (status === 404) return 'Server endpoint not found (HTTP 404). Check the server settings.';
  if (typeof status === 'number' && status >= 400 && status <= 599)
    return `Server unavailable (HTTP ${status}).`;
  if (details.name === 'TimeoutError' || /timed?\s*out|ETIMEDOUT/i.test(message))
    return 'Server did not respond before the request timed out.';
  if (
    failure instanceof TypeError ||
    /failed to fetch|fetch failed|NetworkError|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(message)
  )
    return 'Server could not be reached. Check your network or VPN connection.';
  return message
    ? message.replace(/https?:\/\/[^\s)]+/g, (value) => {
        try {
          const url = new URL(value);
          return `${url.origin}${url.pathname}`;
        } catch {
          return '[server]';
        }
      })
    : 'Unable to reach the configured node.';
}
