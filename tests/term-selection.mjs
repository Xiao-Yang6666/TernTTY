// Standalone regression test for terminal mouse selection under CSS zoom and
// non-integer lineHeight. Bundles @xterm/xterm into a temporary directory in
// os.tmpdir() (never writes dist/) and drives headless Edge via playwright-core.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(tmpdir(), 'tern-term-sel-'));

try {
  const entry = `
    import { Terminal } from '@xterm/xterm';
    import { installTermCoords } from ${JSON.stringify(path.join(rootDir, 'ui/term-coords.js').replaceAll('\\', '/'))};
    window.TernTest = { Terminal, installTermCoords };
  `;
  await build({
    stdin: { contents: entry, resolveDir: rootDir, loader: 'js' },
    bundle: true,
    format: 'iife',
    outfile: path.join(tmp, 'bundle.js'),
    logLevel: 'silent',
  });
  const css = readFileSync(path.join(rootDir, 'node_modules/@xterm/xterm/css/xterm.css'), 'utf8');
  writeFileSync(
    path.join(tmp, 'index.html'),
    `<!doctype html><html><head><meta charset="utf-8"><style>${css}
      body { margin: 0; font-family: sans-serif; background: #111; color: #eee; }
      .header { height: 48px; }
      main { display: flex; gap: 20px; align-items: flex-start; margin: 10px 12px; }
      .console { position: relative; width: 390px; height: 450px; }
      #second { margin-top: 24px; }
      .console .xterm { height: 100%; }
      .suggestions { position: absolute; inset: 5px; z-index: 3; }
    </style></head><body>
      <div class="header">header</div>
      <main><div class="console" id="first"><button id="overlay" class="suggestions" hidden>Overlay</button></div>
      <div class="console" id="second"></div></main>
      <script src="./bundle.js"></script>
      <script>
        const params = new URLSearchParams(location.search);
        const zoom = parseFloat(params.get('zoom')) || 1;
        const lineHeight = parseFloat(params.get('lh')) || 1.17;
        document.documentElement.style.zoom = String(zoom);
        window.mouseEvents = [];
        const events = ['mousedown', 'mousemove', 'mouseup', 'contextmenu', 'click', 'wheel'];
        for (const type of events) window.addEventListener(type, (e) => {
          e.raw = [e.clientX, e.clientY, e.deltaY];
        }, true);
        window.lines = Array.from({ length: 220 }, (_, i) =>
          'ROW_' + String(i).padStart(3, '0') + '_content ' + (i === 96 ? 'https://example.test' : 'tail'));
        window.data = [];
        window.links = [];
        window.terms = {};
        Promise.all(['first', 'second'].map(async (id) => {
          const term = new TernTest.Terminal({
            rows: 18, cols: 42, fontSize: 14, lineHeight, scrollback: 300,
            fontFamily: 'Consolas, Menlo, monospace',
          });
          const root = document.getElementById(id);
          term.open(root);
          if (params.get('padding') === '1') {
            root.querySelector('.xterm-screen').style.padding = '3px 5px 4px';
          }
          if (params.get('fix') === '1') {
            const dispose = TernTest.installTermCoords(term, root);
            if (dispose !== TernTest.installTermCoords(term, root)) throw Error('Duplicate install');
            window['dispose_' + id] = () => { dispose(); term.dispose(); };
          }
          term.onData((text) => window.data.push(text));
          term.registerLinkProvider({
            provideLinks(y, done) {
              if (y !== 97) return done(undefined);
              done([{
                text: 'https://example.test',
                range: { start: { x: 17, y }, end: { x: 36, y } },
                activate: (e) => {
                  if (e.ctrlKey || e.metaKey) window.links.push([id, e.ctrlKey, e.metaKey]);
                },
              }]);
            },
          });
          window.terms[id] = term;
          await new Promise((resolve) => term.write(window.lines.join('\\r\\n'), resolve));
          term.scrollToLine(90);
        })).then(() => window.ready = true);
        for (const type of events) window.addEventListener(type, (e) => {
          window.mouseEvents.push({ type, raw: e.raw, coord: [e.clientX, e.clientY, e.deltaY], target: e.target.id });
        }, true);
      </script>
    </body></html>`,
  );

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const fileUrl = pathToFileURL(path.join(tmp, 'index.html')).href;
    const failures = [];
    let combinations = 0;
    for (const dpi of [1, 1.5]) {
      const page = await browser.newPage({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: dpi });
      const go = async (zoom, lineHeight, fix, padding = false) => {
        await page.goto(`${fileUrl}?zoom=${zoom}&lh=${lineHeight}&fix=${+fix}&padding=${+padding}`);
        await page.waitForFunction(() => window.ready && document.querySelector('.xterm-rows > div'));
      };
      const row = (index, id = 'first') => page.evaluate(({ index, id }) => {
        const root = document.getElementById(id);
        const box = root.querySelectorAll('.xterm-rows > div')[index].getBoundingClientRect();
        const cell = root.querySelector('.xterm-screen').getBoundingClientRect().width / window.terms[id].cols;
        return { x: box.left + 1, y: box.top + box.height / 2, cell };
      }, { index, id });
      const selected = async (id = 'first') =>
        (await page.evaluate((id) => window.terms[id].getSelection(), id)).replaceAll('\r\n', '\n');
      const viewport = () => page.evaluate(() => window.terms.first.buffer.active.viewportY);
      const reset = async (line = 90) => {
        await page.evaluate((line) => {
          window.terms.first.clearSelection();
          window.terms.first.scrollToLine(line);
        }, line);
        await page.waitForFunction((line) => window.terms.first.buffer.active.viewportY === line, line);
      };
      const drag = async (start, end, distance = 34) => {
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        await page.mouse.move(end.x + end.cell * distance, end.y);
        await page.mouse.up();
      };
      const wireEvent = (type) => page.evaluate((type) => window.mouseEvents.findLast((e) => e.type === type), type);
      const scrollDrag = async (below) => {
        await reset();
        const start = await row(below ? 15 : 2);
        const limit = await page.locator('#first .xterm-screen').boundingBox();
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        await page.mouse.move(start.x + start.cell * 6, below ? limit.y + limit.height + 18 : limit.y - 18);
        try {
          await page.waitForFunction((down) => down
            ? window.terms.first.buffer.active.viewportY > 90
            : window.terms.first.buffer.active.viewportY < 90, below, { timeout: 1500 });
          const selection = await selected();
          const edge = await viewport();
          const text = await page.evaluate((row) => window.lines[row], below ? edge + 17 : edge);
          assert.ok(selection.includes(text), 'selection must include the visible edge after scrolling');
        } finally {
          await page.mouse.up();
        }
      };

      if (dpi === 1) {
        await go(0.9, 1.17, false);
        const last = await row(17);
        await drag(last, last);
        console.log('Without coordinate correction, 90% last-row selection:', JSON.stringify(await selected()));
      }
      for (const lineHeight of [1, 1.17]) {
        for (const zoom of [0.9, 1, 1.1, 1.25, 1.5]) {
          combinations++;
          try {
            await go(zoom, lineHeight, true, dpi > 1);
            const first = await row(0);
            const last = await row(17);
            await drag(first, first);
            assert.equal(await selected(), 'ROW_090_content tail');
            await drag(last, last);
            assert.equal(await selected(), 'ROW_107_content tail');
            await drag(await row(2), await row(4));
            assert.equal(await selected(), 'ROW_092_content tail\nROW_093_content tail\nROW_094_content tail');

            const word = await row(8);
            await page.mouse.dblclick(word.x + word.cell * 5, word.y);
            assert.equal(await selected(), 'ROW_098_content');
            await page.mouse.click(word.x + word.cell * 5, word.y, { clickCount: 3 });
            assert.equal(await selected(), 'ROW_098_content tail');

            await page.mouse.move(first.x, first.y);
            await page.mouse.down();
            await page.mouse.move(last.x + last.cell * 34, last.y);
            await page.waitForTimeout(125);
            assert.equal(await viewport(), 90, 'drag inside the canvas must keep the viewport still');
            await page.mouse.up();
            await scrollDrag(true);
            await scrollDrag(false);
          } catch (error) {
            await page.mouse.up();
            failures.push(`DPI ${dpi}, zoom ${zoom}, line height ${lineHeight}: ${error.message}`);
          }
        }
      }
      if (dpi === 1) {
        await go(1.25, 1.17, true);
        const left = await row(6);
        const right = await row(7, 'second');
        await drag(left, right, 7);
        assert.match(await selected(), /ROW_096_content/);
        assert.equal(await selected('second'), '');
        await drag(right, right);
        assert.equal(await selected('second'), 'ROW_097_content tail', JSON.stringify(
          await page.evaluate(() => window.mouseEvents.slice(-8)),
        ));

        for (const release of ['blur', 'buttons', 'hidden', 'mouseup', 'dispose']) {
          await page.mouse.move(left.x, left.y);
          await page.mouse.down();
          if (release === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
          if (release === 'buttons') await page.evaluate(() => document.body.dispatchEvent(
            new MouseEvent('mousemove', { bubbles: true, buttons: 0 }),
          ));
          if (release === 'hidden') await page.evaluate(() => {
            Object.defineProperty(document, 'hidden', { configurable: true, value: true });
            document.dispatchEvent(new Event('visibilitychange'));
            delete document.hidden;
          });
          if (release === 'mouseup') await page.mouse.up();
          if (release === 'dispose') await page.evaluate(() => window.dispose_first());
          await page.evaluate(() => { document.getElementById('overlay').hidden = false; });
          await page.mouse.move(left.x + 12, left.y + 5);
          const move = await wireEvent('mousemove');
          assert.equal(move.target, 'overlay', release);
          assert.deepEqual(move.coord, move.raw, release);
          await page.mouse.up();
          for (const type of ['mousedown', 'mouseup', 'click', 'contextmenu', 'wheel']) {
            await page.evaluate((type) => document.getElementById('overlay').dispatchEvent(new WheelEvent(type, {
              clientX: 200, clientY: 220, deltaY: 25, bubbles: true, composed: true,
            })), type);
            const event = await wireEvent(type);
            assert.deepEqual(event.coord, event.raw, type);
          }
          await page.evaluate(() => { document.getElementById('overlay').hidden = true; });
        }

        await go(1.5, 1.17, true);
        const link = await row(6);
        for (const key of ['Control', 'Meta']) {
          await page.keyboard.down(key);
          await page.mouse.click(link.x + link.cell * 20, link.y);
          await page.keyboard.up(key);
        }
        assert.deepEqual(await page.evaluate(() => window.links), [['first', true, false], ['first', false, true]]);
        const click = await wireEvent('click');
        assert.notDeepEqual(click.coord, click.raw);

        await page.evaluate(() => new Promise((resolve) =>
          window.terms.first.write('\x1b[?1000h\x1b[?1006h', resolve),
        ));
        const target = await row(10);
        await page.mouse.move(target.x + target.cell * 7, target.y);
        await page.mouse.wheel(0, 120);
        await page.waitForFunction(() => window.data.some((data) => data.includes('\x1b[<65;8;11M')));
        const wheel = await wireEvent('wheel');
        assert.ok(wheel.raw[2] > 0);
        assert.equal(wheel.coord[2], wheel.raw[2]);
        assert.notDeepEqual(wheel.coord.slice(0, 2), wheel.raw.slice(0, 2));
      }
      await page.close();
    }
    assert.deepEqual(failures, []);
    console.log(`PASS: ${combinations} zoom, line-height and DPI combinations, plus pane, overlay, link and wheel checks.`);
  } finally {
    await browser.close();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
