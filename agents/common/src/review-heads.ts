export const STATE_MARKER = '<!-- valkey-reviewer:state -->';
export const HEADS_PREFIX = '<!-- valkey-reviewer:heads ';
export const HEADS_SUFFIX = ' -->';

export function lastLine(body: string): string {
  return body.trimEnd().split(/\r?\n/).pop() ?? '';
}

/** The JSON object a state comment's heads line holds, or null when that line is missing or malformed. */
export function headsJson(body: string): Record<string, unknown> | null {
  const line = lastLine(body);
  if (!line.startsWith(HEADS_PREFIX) || !line.endsWith(HEADS_SUFFIX)) return null;
  try {
    const value: unknown = JSON.parse(line.slice(HEADS_PREFIX.length, -HEADS_SUFFIX.length));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
