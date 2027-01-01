#!/usr/bin/env node
// Plays the window for one `lood-page`: docs/protocol.md from the other end.
//
//   node tools/page-probe.mjs [options] URL [step ...]
//
// Steps run in order, once the page has loaded:
//   wait:MS          let time pass
//   load             wait until the page is not loading
//   quiet            wait until no picture has come for 300 ms
//   settle           wait until everything the page has done so far is in the picture, however slow the machine is
//   wheel:N[:DY]     N wheel steps of DY (100) px, one after each picture; prints latency
//   flood:N[:DY]     N wheel steps every 8 ms, whatever comes back; prints the picture rate, and how many were
//                    painted ahead while the page was busy
//   tap:X,Y[:N[:DO]] press there N times, whatever the page is doing; prints how long it took each time until a picture
//                    had another colour there. DO: `paste` or `back` instead of the press
//   turn:N[:DY]      N wheel steps, whatever the page is doing; prints how long it took each time until a picture
//                    showed another place
//   pictures:TEXT    count the pictures until the title has TEXT in it; prints the rate
//   count:MS         count the pictures of that time; prints the rate
//   move:X,Y  click:X,Y[:BUTTON[:MODS]]  hold:X,Y  release  drag:X,Y,X2,Y2  type:TEXT  key:NAME  paste:TEXT  copy
//   go:URL back forward reload stop
//   follow           go where the page wanted a new tab, and say who asked, as the window does in the new tab
//   size:WxH[@S]  dark:0|1  visible:0|1  find:TEXT  scroll:Y
//   answer:yes|no|hush|=TEXT   answer the question of alert, confirm or prompt (with --asks)
//   pick:N           choose row N of the menu of a select, -1 for none
//   title            print the title
//   until:TEXT       wait until the title has TEXT in it
//   shot:FILE        write the last picture as PNG
//   cpu:MS           what the page process uses while nothing happens
//   kill             kill -9 the page
//   close            close the socket and see that the page exits
//
// `tap`, `turn` and `pictures` leave out the time the page was ready to run but the machine gave it no processor.
//
// Without --asks every question is answered No at once.
// Options: --size WxH  --scale S  --dark  --go (start without the URL and send it, as the window does)
//   --early (begin with the steps at once)  --bin PATH  --out DIR  --quiet  --timeout MS
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const opt = { w: 1280, h: 800, scale: 1, dark: 0, bin: path.join(root, 'out/lood-page'), out: '.', quiet: false, timeout: 30000 }
const rest = []
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a === '--size') [opt.w, opt.h] = process.argv[++i].split('x').map(Number)
  else if (a === '--scale') opt.scale = +process.argv[++i]
  else if (a === '--dark') opt.dark = 1
  else if (a === '--go') opt.go = true
  else if (a === '--early') opt.early = true
  else if (a === '--asks') opt.asks = true
  else if (a === '--bin') opt.bin = process.argv[++i]
  else if (a === '--out') opt.out = process.argv[++i]
  else if (a === '--timeout') opt.timeout = +process.argv[++i]
  else if (a === '--quiet') opt.quiet = true
  else rest.push(a)
}
const url = rest.shift()
if (!url) { console.error(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 37).join('\n')); process.exit(2) }

const t0 = performance.now()
const ms = (n) => n.toFixed(1)
const at = () => `${((performance.now() - t0) / 1000).toFixed(3)}s`
const say = (...a) => console.log(at(), ...a)
const sleep = (n) => new Promise((r) => setTimeout(r, n))

// ---- the wire
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lood-probe-'))
// Also when it is interrupted or breaks off. The page ends by itself once nobody is at the socket.
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }))
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(130))
const sock = path.join(dir, 's')
let conn = null, child = null, gone = false, exit = null
let state = {}, notes = [], pic = null, pics = 0, bytes = 0, lastPic = 0, icon = null, thumb = null
let onPicture = []
let question = 0, list = 0, followed = 0
let auto = true // answer `shown` at once

const blank = { op: '', url: '', from: '', site: '', policy: '', text: '', key: '', code: '', vk: 0, buttons: 0, mods: 0, seq: 0, button: 0, count: 0, x: 0, y: 0, dx: 0, dy: 0, w: 0, h: 0, scale: 1, value: 0, at: 0, on: false, hush: false }
function send(cmd) {
  const body = Buffer.from(JSON.stringify({ ...blank, ...cmd }))
  const head = Buffer.alloc(5)
  head.writeUInt32LE(body.length, 0)
  head[4] = 1
  if (conn && !gone) conn.write(Buffer.concat([head, body]))
}

function got(kind, b) {
  if (kind === 1) {
    const n = JSON.parse(b.toString())
    if (n.op === 'state') state = n
    notes.push(n)
    if (n.op === 'ask') { question = n.kind ? n.seq : 0; if (n.kind && !opt.asks) send({ op: 'answer', seq: n.seq }) }
    if (n.op === 'choices') list = n.on ? n.seq : 0
    if (!opt.quiet) {
      if (n.op === 'state') say('state', n.loading ? `${Math.round(n.progress * 100)}%` : 'done', JSON.stringify(n.url), JSON.stringify(n.title), `tint ${hex(n.tint)} bg ${hex(n.bg)}`, `${n.can_back ? 'back ' : ''}${n.can_forward ? 'forward ' : ''}${n.secure ? 'secure' : ''}`, n.error ? `ERROR ${n.error}` : '')
      else say(n.op, JSON.stringify(Object.fromEntries(Object.entries(n).filter(([k, v]) => k !== 'op' && v !== '' && v !== 0 && v !== false))))
    }
  } else if (kind === 2) {
    pic = { w: b.readUInt32LE(0), h: b.readUInt32LE(4), x: b.readFloatLE(8), y: b.readFloatLE(12), pw: b.readFloatLE(16), ph: b.readFloatLE(20), seq: b.readUInt32LE(24), scale: b.readFloatLE(28), px: b.subarray(32) }
    if (pic.px.length !== pic.w * pic.h * 4) say(`BAD picture: ${pic.px.length} bytes for ${pic.w}x${pic.h}`)
    pics++; bytes += b.length; lastPic = performance.now()
    if (pics === 1) say(`first picture, ${pic.w}x${pic.h}, page ${pic.pw}x${pic.ph}`)
    if (auto) send({ op: 'shown', seq: pic.seq })
    const w = onPicture; onPicture = []; for (const f of w) f(pic)
  } else if (kind === 3 || kind === 4) {
    const m = { w: b.readUInt32LE(0), h: b.readUInt32LE(4), px: b.subarray(8) }
    if (kind === 3) icon = m; else thumb = m
    say(kind === 3 ? 'favicon' : 'thumbnail', `${m.w}x${m.h}`)
  } else say('unknown kind', kind)
}
const hex = (n) => '#' + n.toString(16).padStart(6, '0')

const server = net.createServer((c) => {
  conn = c
  let chunks = [], have = 0
  c.on('data', (d) => {
    chunks.push(d); have += d.length
    while (have >= 5) {
      if (chunks[0].length < 5) chunks = [Buffer.concat(chunks)]
      const need = 5 + chunks[0].readUInt32LE(0)
      if (have < need) break
      const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
      chunks = all.length > need ? [all.subarray(need)] : []
      have -= need
      got(all[4], all.subarray(5, need))
    }
  })
  c.on('close', () => { gone = true })
  c.on('error', () => { gone = true })
})

// ---- small helpers
const nextPicture = (limit = 2000) => new Promise((r) => {
  const t = setTimeout(() => { onPicture = onPicture.filter((f) => f !== done); r(null) }, limit)
  const done = (p) => { clearTimeout(t); r(p) }
  onPicture.push(done)
})
async function until(what, test, limit = opt.timeout) {
  const end = performance.now() + limit
  while (!test()) {
    if (exit) { say(`page has exited (${exit}) while waiting for ${what}`); return false }
    if (performance.now() > end) { say(`TIMEOUT waiting for ${what}`); return false }
    await sleep(5)
  }
  return true
}
const quiet = (n = 300) => until('quiet', () => performance.now() - lastPic > n, 10000)
// A silent page may only be slow. But it obeys a command, paints, and only then takes the next command, and it always
// answers `copy`: when two answers in a row come without a picture between them, there is nothing left to paint.
async function painted() {
  for (let calm = 0; calm < 2;) {
    const from = notes.length, was = pics
    send({ op: 'copy' })
    if (!await until('an answer', () => notes.slice(from).some((n) => n.op === 'copied'))) return false
    calm = pics === was ? calm + 1 : 0
  }
  return true
}
async function settle(limit = 10000) {
  const end = performance.now() + limit
  while (await painted()) {
    // What goes by the clock, such as the next image of a GIF, gets the time to come.
    const was = pics
    await sleep(300)
    if (!await painted() || pics === was) return
    if (performance.now() > end) return say('TIMEOUT waiting for the page to settle')
  }
}
function stats(all) {
  const s = [...all].sort((a, b) => a - b)
  if (!s.length) return 'nothing'
  const q = (p) => ms(s[Math.min(s.length - 1, Math.floor(s.length * p))])
  return `n=${s.length} min ${ms(s[0])} p50 ${q(0.5)} p90 ${q(0.9)} max ${ms(s.at(-1))} ms`
}
// Older versions of Node have none.
const crc32 = zlib.crc32 ?? ((b) => {
  let c = ~0
  for (const v of b) {
    c ^= v
    for (let k = 0; k < 8; k++) c = c >>> 1 ^ (c & 1 && 0xedb88320)
  }
  return ~c >>> 0
})
function png(file, m) {
  const row = m.w * 4
  const raw = Buffer.alloc((row + 1) * m.h)
  for (let y = 0; y < m.h; y++) m.px.copy(raw, y * (row + 1) + 1, y * row, (y + 1) * row)
  const part = (name, data) => {
    const b = Buffer.alloc(12 + data.length)
    b.writeUInt32BE(data.length, 0); b.write(name, 4, 'latin1'); data.copy(b, 8)
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length)
    return b
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(m.w, 0); head.writeUInt32BE(m.h, 4); head[8] = 8; head[9] = 6
  fs.writeFileSync(file, Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), part('IHDR', head), part('IDAT', zlib.deflateSync(raw, { level: 3 })), part('IEND', Buffer.alloc(0))]))
  say('wrote', file)
}
function ticks() {
  const s = fs.readFileSync(`/proc/${child.pid}/stat`, 'latin1')
  const f = s.slice(s.lastIndexOf(')') + 2).split(' ')
  return (+f[11] + +f[12]) * 10 // ms at 100 Hz
}
// How long the page's own thread has waited for a processor. Only Linux tells.
function starved() {
  const file = `/proc/${child.pid}/task/${child.pid}/schedstat`
  try { return +fs.readFileSync(file, 'latin1').split(' ')[1] / 1e6 } catch { return 0 }
}
// Send something and see how long it takes until `test` is true of a picture. Pictures of the page's own may come
// between.
async function answered(cmd, test) {
  const began = performance.now(), held = starved()
  send(cmd)
  while (performance.now() < began + 2000) {
    const p = await nextPicture(500)
    if (p && test(p)) return Math.max(0, performance.now() - began - (starved() - held))
  }
  return null
}
const rss = () => Math.round(+/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${child.pid}/status`, 'latin1'))[1] / 1024)

const keys = {
  Enter: ['Enter', 13, '\r'], Tab: ['Tab', 9, ''], Escape: ['Escape', 27, ''], Backspace: ['Backspace', 8, ''], Delete: ['Delete', 46, ''],
  Space: ['Space', 32, ' ', ' '], ArrowLeft: ['ArrowLeft', 37, ''], ArrowUp: ['ArrowUp', 38, ''], ArrowRight: ['ArrowRight', 39, ''], ArrowDown: ['ArrowDown', 40, ''],
  PageUp: ['PageUp', 33, ''], PageDown: ['PageDown', 34, ''], End: ['End', 35, ''], Home: ['Home', 36, ''], F4: ['F4', 115, ''],
}
function press(name) {
  let mods = 0
  while (/^(shift|ctrl|alt|super)\+/.test(name)) {
    const m = name.slice(0, name.indexOf('+')); mods |= { shift: 1, ctrl: 2, alt: 4, super: 8 }[m]; name = name.slice(name.indexOf('+') + 1)
  }
  const k = keys[name]
  if (k) return send({ op: 'key', key: k[3] ?? name, code: k[0], vk: k[1], text: k[2], mods })
  const up = name.toUpperCase()
  send({ op: 'key', key: name, code: /[A-Z]/.test(up) ? `Key${up}` : '', vk: up.charCodeAt(0), text: mods & 14 ? '' : name, mods })
}

// ---- the steps
let pointer = { x: 640, y: 400 }
async function step(s) {
  const cut = s.indexOf(':')
  const op = cut < 0 ? s : s.slice(0, cut), arg = cut < 0 ? '' : s.slice(cut + 1)
  const from = notes.length
  switch (op) {
    case 'wait': await sleep(+arg); break
    case 'load': {
      await sleep(30)
      const began = performance.now()
      if (await until('load', () => question || state.loading === false && state.url)) say(`loaded after ${ms(performance.now() - began)} ms: ${JSON.stringify(state.title)} ${state.error ? 'ERROR ' + state.error : ''}`)
      break
    }
    case 'quiet': await quiet(); break
    case 'settle': await settle(); break
    case 'wheel': {
      const [n, dy = 100] = arg.split(':').map(Number)
      await quiet(100)
      const all = []
      for (let i = 0; i < n; i++) {
        const y = pic?.y
        const began = performance.now()
        send({ op: 'wheel', x: pointer.x, y: pointer.y, dx: 0, dy })
        const p = await nextPicture()
        if (!p) { say(`no picture for wheel ${i} at y=${y}`); break }
        all.push(performance.now() - began)
        await sleep(20)
      }
      say(`wheel ${dy}: ${stats(all)}, now y=${pic?.y}`)
      break
    }
    case 'flood': {
      const [n, dy = 24] = arg.split(':').map(Number)
      const p0 = pics, began = performance.now(), times = []
      let last = began, ahead = 0
      const watch = () => {
        const t = performance.now(); times.push(t - last); last = t
        if (pic.seq >>> 31) ahead++
        onPicture.push(watch)
      }
      onPicture.push(watch)
      for (let i = 0; i < n; i++) {
        send({ op: 'wheel', x: pointer.x, y: pointer.y, dx: 0, dy })
        await sleep(Math.max(0, began + (i + 1) * 8 - performance.now()))
      }
      const took = performance.now() - began
      onPicture = onPicture.filter((f) => f !== watch)
      const came = pics - p0, rate = (came * 1000 / took).toFixed(0)
      say(`flood: ${came} pictures in ${ms(took)} ms = ${rate}/s, ${ahead} painted ahead, gaps ${stats(times)}`)
      break
    }
    case 'tap': {
      const [xy, n = 1, how = 'tap'] = arg.split(':'), all = []
      ;[pointer.x, pointer.y] = xy.split(',').map(Number)
      const px = (n) => Math.round(n * pic.scale)
      const colour = (p) => p.px.readUInt32LE((px(pointer.y) * p.w + px(pointer.x)) * 4)
      const down = { op: 'down', ...pointer, buttons: 1, count: 1 }
      const cmd = { tap: down, paste: { op: 'paste', text: 'x' }, back: { op: 'back' } }[how]
      if (how === 'tap') send({ op: 'move', ...pointer })
      for (let i = 0; i < +n; i++) {
        const was = colour(pic)
        const took = await answered(cmd, (p) => colour(p) !== was)
        if (how === 'tap') send({ op: 'up', ...pointer, buttons: 0, count: 1 })
        if (took === null) { say(`no picture for ${how} ${i}`); break }
        all.push(took)
        // Not in step with the page.
        await sleep(97)
      }
      say(`${how}: ${stats(all)}`)
      break
    }
    case 'turn': {
      const [n, dy = 100] = arg.split(':').map(Number), all = []
      for (let i = 0; i < n; i++) {
        const y = pic.y
        const took = await answered({ op: 'wheel', x: pointer.x, y: pointer.y, dx: 0, dy }, (p) => p.y !== y)
        if (took === null) { say(`no picture for turn ${i}`); break }
        all.push(took)
        await sleep(97)
      }
      say(`turn ${dy}: ${stats(all)}, now y=${pic.y}`)
      break
    }
    case 'pictures': case 'count': {
      const p0 = pics, began = performance.now(), held = starved()
      if (op === 'count') await sleep(+arg)
      else if (!await until(`the title ${JSON.stringify(arg)}`, () => state.title?.includes(arg))) break
      const took = performance.now() - began, without = starved() - held
      const rate = (time) => ms((pics - p0) * 1000 / time)
      say(`${op}: ${pics - p0} in ${ms(took)} ms = ${rate(took)}/s,`,
        `${rate(took - without)}/s without the time it waited for a processor`)
      break
    }
    case 'move': [pointer.x, pointer.y] = arg.split(',').map(Number); send({ op: 'move', ...pointer }); await sleep(120); break
    case 'click': {
      const [xy, b = '0', mods = '0'] = arg.split(':')
      ;[pointer.x, pointer.y] = xy.split(',').map(Number)
      const mask = [1, 4, 2][+b]
      send({ op: 'move', ...pointer })
      const began = performance.now()
      send({ op: 'down', ...pointer, button: +b, buttons: mask, count: 1, mods: +mods })
      await sleep(30)
      send({ op: 'up', ...pointer, button: +b, buttons: 0, count: 1, mods: +mods })
      await sleep(80)
      if (!opt.quiet) say(`clicked at ${pointer.x},${pointer.y} (${ms(performance.now() - began)} ms)`)
      break
    }
    case 'hold': [pointer.x, pointer.y] = arg.split(',').map(Number); send({ op: 'move', ...pointer }); send({ op: 'down', ...pointer, buttons: 1, count: 1 }); await sleep(200); break
    case 'release': send({ op: 'up', ...pointer, buttons: 0, count: 1 }); await sleep(200); break
    case 'drag': {
      const [x, y, x2, y2] = arg.split(',').map(Number)
      const at = { button: 0, count: 1 }
      send({ op: 'move', x, y }); send({ op: 'down', x, y, ...at, buttons: 1 })
      for (let i = 1; i <= 8; i++) { await sleep(16); send({ op: 'move', x: x + (x2 - x) * i / 8, y: y + (y2 - y) * i / 8, buttons: 1 }) }
      send({ op: 'up', x: x2, y: y2, ...at, buttons: 0 })
      ;[pointer.x, pointer.y] = [x2, y2]
      await sleep(150)
      break
    }
    case 'type': {
      const all = []
      for (const c of arg) {
        const began = performance.now()
        press(c === ' ' ? 'Space' : c)
        if (await nextPicture(400)) all.push(performance.now() - began)
      }
      say(`typed ${arg.length} keys, to picture: ${stats(all)}`)
      break
    }
    case 'key': press(arg); await sleep(150); break
    case 'paste': send({ op: 'paste', text: arg }); await sleep(150); break
    case 'copy': case 'cut': send({ op }); await until('copied', () => notes.slice(from).some((n) => n.op === 'copied'), 2000); break
    case 'go': send({ op: 'go', url: arg }); await sleep(30); break
    case 'follow': {
      const next = () => notes.findIndex((n, i) => i >= followed && n.op === 'open')
      if (!await until('a new tab', () => next() >= 0, 5000)) break
      const { url, from, site, policy } = notes[next()]
      followed = notes.length
      send({ op: 'go', url, from, site, policy })
      await sleep(30)
      break
    }
    case 'stop': send({ op }); await sleep(200); say(`stop: ${state.loading ? 'still loading' : 'not loading'} ${state.url}`); break
    case 'back': case 'forward': case 'reload': {
      const began = performance.now(), was = pics
      send({ op })
      await until('a picture', () => pics > was, 8000)
      say(`${op}: first picture after ${ms(performance.now() - began)} ms, ${state.url}`)
      break
    }
    case 'size': {
      const [wh, s = opt.scale] = arg.split('@'), [w, h] = wh.split('x').map(Number)
      const began = performance.now()
      send({ op: 'size', w, h, scale: +s })
      const ok = await until('the new size', () => pic && pic.w === Math.ceil(w * s - 0.01) && pic.h === Math.ceil(h * s - 0.01), 4000)
      if (ok) say(`size ${pic.w}x${pic.h} after ${ms(performance.now() - began)} ms`)
      break
    }
    case 'dark': case 'visible': send({ op, on: arg === '1' }); await sleep(150); break
    case 'find': send({ op: 'find', text: arg }); await sleep(150); say(`find: y=${pic?.y}`); break
    case 'scroll': send({ op: 'scroll', y: +arg }); await sleep(100); say(`scroll: y=${pic?.y}`); break
    case 'answer': {
      if (!await until('a question', () => question, 3000)) break
      send({ op: 'answer', seq: question, on: arg === 'yes' || arg[0] === '=', hush: arg === 'hush', text: arg[0] === '=' ? arg.slice(1) : '' }); question = 0
      await sleep(150)
      break
    }
    case 'pick': if (await until('a menu', () => list, 3000)) { send({ op: 'pick', seq: list, at: +arg }); list = 0; await sleep(150) } break
    case 'title': await sleep(100); say('title', JSON.stringify(state.title)); break
    case 'until': {
      const there = await until(`the title ${JSON.stringify(arg)}`, () => state.title?.includes(arg))
      if (!there) say('the title is', JSON.stringify(state.title))
      break
    }
    case 'shot': png(path.resolve(opt.out, arg || 'shot.png'), pic); break
    case 'icon': if (icon) png(path.resolve(opt.out, arg || 'icon.png'), icon); else say('no icon'); break
    case 'thumb': if (thumb) png(path.resolve(opt.out, arg || 'thumb.png'), thumb); else say('no thumbnail'); break
    case 'cpu': {
      const a = ticks(), was = pics
      await sleep(+arg || 3000)
      say(`idle: ${ticks() - a} ms of CPU in ${+arg || 3000} ms, ${pics - was} pictures, ${rss()} MB resident`)
      break
    }
    case 'kill': child.kill('SIGKILL'); await until('the end', () => gone && exit, 3000); say(`killed: socket closed ${gone}, exit ${exit}`); break
    case 'close': {
      const began = performance.now()
      conn.destroy()
      while (!exit && performance.now() - began < 4000) await sleep(2)
      say(exit ? `page exited ${ms(performance.now() - began)} ms after the socket closed (${exit})` : 'page is STILL RUNNING 4 s after the socket closed')
      break
    }
    default: say('unknown step', s)
  }
}

server.listen(sock, async () => {
  child = spawn(opt.bin, ['--socket', sock, '--width', opt.w, '--height', opt.h, '--scale', opt.scale, '--dark', opt.dark, ...(opt.go ? [] : [url])].map(String), { stdio: ['ignore', 'inherit', 'inherit'] })
  child.on('exit', (code, sig) => { exit = sig ?? `code ${code}`; if (!gone) say('page process ended:', exit) })
  child.on('error', (e) => { exit = String(e) })
  let failed = false
  if (await until('the connection', () => conn, 5000)) {
    say('connected')
    if (opt.go) {
      // Nothing may come before it is told where to go.
      await sleep(400)
      if (pics || notes.length || thumb) say(`FAULT: ${pics} pictures and ${notes.length} notes before \`go\``)
      send({ op: 'go', url })
    }
    if (!opt.early) { await step('load'); await quiet() }
    for (const s of rest) { if (exit && s !== 'close') { failed = true; break } await step(s) }
  } else failed = true
  say(`${pics} pictures, ${(bytes / 1e6).toFixed(0)} MB`)
  if (!exit) child.kill()
  server.close(); conn?.destroy()
  process.exit(failed ? 1 : 0)
})
