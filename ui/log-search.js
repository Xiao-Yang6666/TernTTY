// Isolate user-supplied expressions so an expensive search can be terminated.
self.onmessage = ({ data: { lines, query, sensitive } }) => {
  try {
    const re = new RegExp(query, sensitive ? 'u' : 'iu');
    self.postMessage({
      matches: lines.map((line, i) => (re.test(line) ? i : -1)).filter((i) => i !== -1),
    });
  } catch (e) {
    self.postMessage({ error: String(e) });
  }
};
