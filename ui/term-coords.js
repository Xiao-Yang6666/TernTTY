// xterm measures mouse positions against unscaled cell dimensions, while CSS zoom
// on <html> makes MouseEvent.clientX/Y and bounding rects scaled visual pixels.
// Translate coordinates in the window capture phase so every xterm listener
// (element mousedown, document drag mousemove/mouseup, mouse reporting) sees
// coordinates in the unscaled space xterm expects.
const roots = new Set();
const patched = new WeakMap();
const corrected = new WeakSet();
let activeRoot = null;
let listeners;

function prune() {
  for (const root of roots) if (!root.isConnected) roots.delete(root);
  if (activeRoot && !activeRoot.isConnected) activeRoot = null;
}

function logicalPosition(position, visualSize, size, before, after) {
  const scale = visualSize / (size + before + after);
  if (!(scale > 0) || !(size > 0)) return position;
  const offset = position / scale - before;
  // SelectionService compares the resulting offset with the CSS canvas size.
  // Keep padding inside the canvas and preserve overshoot for drag scrolling.
  const inside = position >= 0 && position <= visualSize;
  const logical = inside
    ? Math.min(size - 1e-6, Math.max(0, offset))
    : position < 0
      ? position / scale
      : size + (position - visualSize) / scale;
  return Math.trunc(before) + logical;
}

function correct(event, root) {
  if (corrected.has(event)) return;
  const screen = root.querySelector('.xterm-screen');
  if (!screen) return;
  const rect = screen.getBoundingClientRect();
  const width = parseFloat(screen.style.width);
  const height = parseFloat(screen.style.height);
  if (!rect.width || !rect.height || !(width > 0) || !(height > 0)) return;
  const style = getComputedStyle(screen);
  const padding = (side) => parseFloat(style.getPropertyValue('padding-' + side)) || 0;
  const clientX = rect.left + logicalPosition(
    event.clientX - rect.left, rect.width, width, padding('left'), padding('right'),
  );
  const clientY = rect.top + logicalPosition(
    event.clientY - rect.top, rect.height, height, padding('top'), padding('bottom'),
  );
  Object.defineProperty(event, 'clientX', { value: clientX, configurable: true });
  Object.defineProperty(event, 'clientY', { value: clientY, configurable: true });
  corrected.add(event);
}

function rootAt(event) {
  for (const target of [event.target, ...event.composedPath()]) {
    if (!(target instanceof Element)) continue;
    if (target.closest('dialog, #dock, #drawer, .action-menu, .suggestions, .reopen, .retry-state, .find'))
      return null;
    const root = target.closest('.xterm');
    if (roots.has(root)) return root;
  }
  return null;
}

const clearDrag = () => { activeRoot = null; };
function cancelDrag() {
  if (!activeRoot) return;
  const doc = activeRoot.ownerDocument;
  clearDrag();
  // xterm also keeps document drag listeners and a scroll interval until mouseup.
  doc.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));
}

function onMouseEvent(event) {
  prune();
  const hit = rootAt(event);
  if (event.type === 'mousedown') {
    if (event.button === 0) activeRoot = hit;
  } else if (event.type === 'mousemove' && !(event.buttons & 1)) {
    cancelDrag();
  }
  const drag = event.type === 'mousemove' || (event.type === 'mouseup' && event.button === 0);
  const root = (drag && activeRoot) || hit;
  if (root) correct(event, root);
  if (event.type === 'mouseup' && !(event.buttons & 1)) clearDrag();
}

export function installTermCoords(term, root) {
  if (patched.has(term)) return patched.get(term);
  const xterm = root.matches('.xterm') ? root : root.querySelector('.xterm');
  if (!xterm) return;
  const dispose = () => {
    if (!patched.has(term)) return;
    patched.delete(term);
    roots.delete(xterm);
    if (activeRoot === xterm) clearDrag();
    if (!roots.size) {
      listeners?.abort();
      listeners = null;
    }
  };
  patched.set(term, dispose);
  roots.add(xterm);
  if (!listeners) {
    listeners = new AbortController();
    const capture = { capture: true, signal: listeners.signal };
    for (const type of ['mousedown', 'mousemove', 'mouseup', 'contextmenu', 'click', 'wheel'])
      window.addEventListener(type, onMouseEvent, capture);
    window.addEventListener('blur', cancelDrag, { signal: listeners.signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) cancelDrag();
    }, capture);
  }
  return dispose;
}
