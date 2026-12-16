// Match the first explicit level, so "INFO ... zero errors" stays informational.
const levels = /\b(err(?:or)?|fatal|panic|critical|crit|warn(?:ing)?|info|debug|trace|severe)\b/i;
const exceptions = /\b(?:[\w.]*Exception|[\w.]*Error|failed|failure)\b|异常|错误|失败/i;
const clock = /^\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\]?\s*/;
export function logRows(text) {
  if (!text) return [];
  return text
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => {
      const stamp = line.match(clock)?.[0] || '';
      const body = line.slice(stamp.length);
      const token = body.match(levels)?.[0]?.toLowerCase();
      const level = token
        ? token.startsWith('warn')
          ? 'warn'
          : token === 'info'
            ? 'info'
            : ['debug', 'trace'].includes(token)
              ? 'debug'
              : 'error'
        : exceptions.test(body)
          ? 'error'
          : /警告/.test(body)
            ? 'warn'
            : 'plain';
      return { stamp, body, level };
    });
}
export function filterRows(rows, level, query) {
  const q = query.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (level === 'all' || level === r.level) &&
      (!q || (r.stamp + r.body).toLowerCase().includes(q)),
  );
}
