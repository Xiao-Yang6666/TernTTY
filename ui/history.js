export function mergeHistory(history, key, name, items, now = Date.now()) {
  const recent = history.filter((row) => row.saved > now - 7 * 86400000);
  const added = [];
  for (const item of items) {
    const id = JSON.stringify([key, item.source, item.ip, item.title]);
    const old = recent.find((h) => h.id === id);
    if (old && old.at >= item.at) continue;
    const entry = { ...item, id, name, firstAt: item.at, saved: now, read: false };
    if (old && item.at - (old.firstAt ?? old.at) < 900) {
      Object.assign(old, { ...entry, firstAt: old.firstAt ?? old.at, read: old.read });
    } else added.push(entry);
  }
  return { added, history: [...added, ...recent].sort((a, b) => b.saved - a.saved).slice(0, 50) };
}
