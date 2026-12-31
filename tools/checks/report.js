// A page tells what it saw in its title, for tools/page-checks.mjs: saw('text', 'abc') makes it "text=abc".
// Names are in alphabetical order, so that it doesn't matter which answer came first.
const seen = {}
function saw(name, value) {
  seen[name] = String(value).replace(/\s+/g, ' ').trim()
  document.title = Object.keys(seen).sort().map((k) => `${k}=${seen[k]}`).join(' | ')
}
// What a script gets wrong is seen too, unless the page expects it and says so with its own handler.
addEventListener('error', (e) => { if (e.message && !window.expectsErrors) saw('error', e.message) })
addEventListener('unhandledrejection', (e) => { if (!window.expectsErrors) saw('error', e.reason) })
// After the next picture, when styles, layout and scrolling have been done.
const painted = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
