#!/usr/bin/env node
// Sees that `lood-net` keeps what pages are given, and keeps them apart: with real pages, and with one made up here
// that says what no page should.
//
//   node tools/net-checks.mjs [--net PATH] [--page PATH] [--times N] [--stores N --old PATH] [NAME ...]
//
// --net      the program to check, out/lood-net if it isn't given
// --page     the page program, out/lood-page if it isn't given
// --times    instead of the checks: how long a page with 60 small files takes, and how long a tab takes to start, with
//            a `lood-net` and without one. N pairs, the two of each at the same moment; on a busy machine take 200
// --stores   instead of the checks: how long scripts take with localStorage, beside the page program at --old. N times,
//            both at the same moment
// NAME       only these checks
//
// Every check has folders, sites and a `lood-net` of its own, so several run at once. Exits with 1 when one fails.
import http from 'node:http'
import http2 from 'node:http2'
import net from 'node:net'
import dgram from 'node:dgram'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { frames, packed } from './page-wire.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const opt = { net: path.join(here, '../out/lood-net'), page: path.join(here, '../out/lood-page'),
  times: 0, stores: 0 }
const names = []
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a === '--net' || a === '--page' || a === '--old') opt[a.slice(2)] = path.resolve(process.argv[++i] ?? '')
  else if (a === '--times' || a === '--stores') opt[a.slice(2)] = Number(process.argv[++i])
  else if (a.startsWith('-')) stop(`unknown option ${a}`)
  else names.push(a)
}
if (opt.stores && !opt.old) stop('--stores needs a program to compare with: --old PATH')
for (const bin of [opt.net, opt.page, opt.old ?? opt.page]) {
  if (!fs.statSync(bin, { throwIfNoEntry: false })?.isFile()) stop(`there is no program ${bin}`)
}
function stop(why) { console.error(why); process.exit(2) }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// A machine that does much else needs its time. What goes well doesn't wait for it.
const PATIENCE = 60000 // Nothing here is judged by it. A machine busy with other things takes 20 s for what floods.
async function until(what, test, limit = PATIENCE) {
  for (const end = performance.now() + limit; ;) {
    const got = await test()
    if (got) return got
    if (performance.now() > end) throw new Error(`waited in vain for ${what}`)
    await sleep(10)
  }
}
function same(what, is, wanted) {
  const [a, b] = [is, wanted].map((x) => JSON.stringify(x))
  if (a !== b) throw new Error(`${what}: ${a}, and not ${b}`)
}
function holds(what, is) { if (!is) throw new Error(what) }

// ---- the web: every name that ends in .localhost is a site of its own here
const waiting = new Map() // Who has asked for /slow, by its query, until the check lets them go.
const asked = [] // Everything that was asked for, as "METHOD host/path".
// A page that runs what stands after the # of its address, and has the answer in its title. So it can be told something
// new without asking the network for anything.
const talking = `<!doctype html><title>ready</title><script>
addEventListener('hashchange', async () => {
  const [n, ...code] = decodeURIComponent(location.hash.slice(1)).split(':')
  let out
  try { out = await (0, eval)('(async () => {' + code.join(':') + '})()') } catch (e) { out = 'ERROR ' + e }
  document.title = n + ' ' + JSON.stringify(out ?? null)
})
const text = async (url, o) => (await fetch(url, o)).text()
</script><p>A page</p>`
const many = `<!doctype html><title>many</title><script>
onload = () => { document.title = 'loaded ' + Math.round(performance.now()) }
</script>${Array.from({ length: 20 }, (_, i) => `<link rel="stylesheet" href="/file.css?${i}">
<script src="/file.js?${i}"></script><img src="/file.svg?${i}" width="30" height="30">`).join('')}<p>Many files</p>`
const drawing = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 30"><path d="M3 3h24v24z" fill="#28c"/></svg>'
const block = Buffer.alloc(65536, 'lood '.repeat(13))
// Bodies that are made once, when somebody first asks for them.
const made = new Map()
const once = (key, make) => { if (!made.has(key)) made.set(key, make()); return made.get(key) }
const quick = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }
const packers = { gzip: zlib.gzipSync, deflate: zlib.deflateSync, br: (b) => zlib.brotliCompressSync(b, quick),
  ...(zlib.zstdCompressSync ? { zstd: zlib.zstdCompressSync } : {}) }
const long = () => Array.from({ length: 20000 }, (_, i) => `${i} a line that is like the others \u00e9\n`).join('')
// What a server can send in few bytes: 60 MB of nothing.
const bomb = () => zlib.gzipSync(Buffer.alloc(60_000_000))
const files = new Map()
// Sends so many of them, as fast as they are taken.
function pour(res, left) {
  while (left > 0) { left--; if (!res.write(block)) return res.once('drain', () => pour(res, left)) }
  res.end()
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const answer = (body, headers = {}, code = 200) => {
    res.writeHead(code, { 'content-type': 'text/plain', 'cache-control': 'no-store',
      'access-control-allow-origin': req.headers.origin ?? '*', 'access-control-allow-credentials': 'true',
      ...headers })
    res.end(body)
  }
  asked.push(`${req.method} ${url.hostname}${url.pathname}${url.search}`)
  const html = { 'content-type': 'text/html' }
  switch (url.pathname) {
    case '/page': return answer(talking, html)
    // A page that writes down what the server has heard of who asked for it, and may give cookies.
    case '/told':
      asked.push(`TOLD ${url.hostname}${url.search} ${req.headers['sec-fetch-site']} ${req.headers.cookie ?? ''}`)
      return answer(talking, { ...html, 'set-cookie': url.searchParams.getAll('c') })
    // What a site wants gone, with what else the address says.
    case '/clear': {
      const { what, to, kept } = Object.fromEntries(url.searchParams)
      return answer('clear', { 'clear-site-data': what, 'set-cookie': url.searchParams.getAll('c'),
        ...(kept ? { 'cache-control': 'max-age=1000' } : {}), ...(to ? { location: to } : {}) }, to ? 302 : 200)
    }
    // A cookie that ends half an hour after, or before, what this server takes for now.
    case '/clock': {
      const { ahead, name, ends } = Object.fromEntries(url.searchParams)
      const now = Date.now() + ahead * 3600000, utc = (t) => new Date(t).toUTCString()
      res.sendDate = false
      const line = `${name}=1; Path=/; Expires=${utc(now + ends * 1800000)}`
      return answer('clock', { date: utc(now), 'set-cookie': line })
    }
    // What the address says, as what it says.
    case '/say': return answer(url.searchParams.get('text'), { 'content-type': url.searchParams.get('as') })
    case '/calls': return answer("<script>new WebSocket(`ws://${location.host}/ws-framed`)</script>", html)
    // A page for a frame, which runs what it is told and says what came of it.
    case '/obeys': return answer(`<script>onmessage = (e) => { let out
      try { out = (0, eval)(e.data) } catch (x) { out = 'ERROR ' + x }
      e.source.postMessage(out, '*') }</script>`, html)
    case '/frames': {
      const frames = url.searchParams.getAll('src').map((s) => `<iframe src="${s}"></iframe>`)
      return answer(talking + frames.join(''), html)
    }
    case '/in': return answer('in', { 'set-cookie': [
      'sid=secret; HttpOnly; Path=/; SameSite=Lax', 'strict=yes; HttpOnly; SameSite=Strict', 'name=Ada; Path=/'] })
    case '/out': return answer('out', { 'set-cookie': 'sid=; HttpOnly; Path=/; Max-Age=0' })
    case '/set': return answer('set', { 'set-cookie': url.searchParams.getAll('c') })
    case '/who': return answer(req.headers.cookie ?? '')
    case '/slow': {
      const at = new Promise((r) => { waiting.set(url.search, [...(waiting.get(url.search) ?? []), r]) })
      const gone = new Promise((r) => req.socket.on('close', () => r('gone')))
      const end = await Promise.race([at, gone])
      if (end === 'gone') return asked.push(`GONE ${url.hostname}${url.pathname}${url.search}`)
      if (url.search.startsWith('?page')) return answer(talking, { ...html, 'cache-control': 'max-age=1000' })
      return answer(`slow ${req.headers.cookie ?? ''}`)
    }
    case '/hash': {
      const h = createHash('sha256')
      let n = 0
      for await (const part of req) { h.update(part); n += part.length }
      return answer(`${n} ${h.digest('hex')}`)
    }
    case '/big': {
      const blocks = +url.searchParams.get('mb') * 16
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': blocks * block.length,
        'cache-control': url.searchParams.get('keep') ?? 'no-store', 'access-control-allow-origin': '*' })
      return pour(res, blocks)
    }
    case '/small': return answer(`small ${url.search}`)
    case '/move': return answer('', { location: url.searchParams.get('to') }, 302)
    case '/bomb':
      return answer(once('bomb', bomb), { 'content-type': 'image/png', 'content-encoding': 'gzip' })
    // Long, and whoever has it must ask each time whether it is still good. It always is.
    case '/still':
      if (req.headers['if-none-match'] === '"1"') return answer('', { etag: '"1"' }, 304)
      return answer(once('still', () => Buffer.alloc(20 * 1048576, 's')), { etag: '"1"', 'cache-control': 'no-cache' })
    // The same however it is packed: a page, a script that sets a variable, or a long text.
    case '/packed': {
      const { as, kind = 'plain', kept, torn } = Object.fromEntries(url.searchParams)
      const what = { html: () => talking, javascript: () => `var said = '${as} \u00e9'`, plain: long }[kind]
      const body = once(`${kind} ${as}`, () => packers[as](what()))
      return answer(torn ? Buffer.concat([body.subarray(0, 10), Buffer.alloc(900, 7)]) : body, {
        'content-type': `text/${kind};charset=utf-8`, 'content-encoding': as,
        ...(kept ? { 'cache-control': 'max-age=1000' } : {}) })
    }
    // A script, or what else one takes it for, that says with which cookies it was asked for.
    case '/kept': return answer(`var kept = ${JSON.stringify(req.headers.cookie ?? '')}`,
      { 'content-type': 'text/javascript', 'cache-control': url.searchParams.get('cc') })
    case '/file': return answer(files.get(url.search) ?? '', { 'content-type': 'application/pkix-cert' })
    case '/many': return answer(many, html)
    case '/file.css': return answer(`.c${url.search.slice(1)} { color: #123456 }\n`.repeat(40),
      { 'content-type': 'text/css' })
    case '/file.js': return answer('globalThis.n = (globalThis.n ?? 0) + 1;\n'.repeat(40),
      { 'content-type': 'text/javascript' })
    case '/file.svg': return answer(drawing, { 'content-type': 'image/svg+xml' })
    default: return answer('not here', {}, 404)
  }
})
// The least of a WebSocket: what comes goes back, in one frame, and a close is answered.
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  asked.push(`WS ${req.headers.host.split(':')[0]}${req.url} ${req.headers.origin} ${req.headers.cookie ?? ''}`)
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${createHash('sha1').update(key).digest('base64')}`, '', ''].join('\r\n'))
  let all = Buffer.alloc(0)
  socket.on('error', () => {})
  socket.on('close', () => asked.push(`GONE ${req.headers.host.split(':')[0]}${req.url}`))
  socket.on('data', (d) => {
    all = Buffer.concat([all, d])
    for (;;) {
      if (all.length < 6) return
      let n = all[1] & 127, at = 2
      if (n === 126) { n = all.readUInt16BE(2); at = 4 }
      else if (n === 127) { n = Number(all.readBigUInt64BE(2)); at = 10 }
      if (all.length < at + 4 + n) return
      const mask = all.subarray(at, at + 4)
      const body = Buffer.from(all.subarray(at + 4, at + 4 + n)).map((b, i) => b ^ mask[i & 3])
      const head = Buffer.alloc(n < 126 ? 2 : 10)
      head[0] = all[0]
      head[1] = n < 126 ? n : 127
      if (n >= 126) head.writeBigUInt64BE(BigInt(n), 2)
      const closes = (all[0] & 15) === 8
      socket.write(Buffer.concat([head, body]))
      if (closes) return socket.end()
      all = all.subarray(at + 4 + n)
    }
  })
})
// Answer them, and say how many there were.
const release = async (query) => {
  const all = await until(`/slow${query} to be asked for`, () => waiting.get(query))
  waiting.delete(query)
  for (const go of all) go()
  return all.length
}

// ---- the programs
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lood-net-'))
const running = new Set()
process.on('exit', () => {
  for (const p of running) p.kill('SIGKILL')
  fs.rmSync(scratch, { recursive: true, force: true })
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(130))
let places = 0

function program(bin, args, env = {}) {
  const child = spawn(bin, args.map(String), { stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, DISPLAY: '', WAYLAND_DISPLAY: '', ...env } })
  running.add(child)
  child.said = ''
  child.stderr.setEncoding('utf8').on('data', (d) => { child.said += d })
  const end = (how) => { running.delete(child); child.over = how }
  child.ended = new Promise((r) => {
    child.on('exit', (code, signal) => { end(signal ?? code); r(child.over) })
    child.on('error', (e) => { end(e.code); r(e.code) })
  })
  return child
}

// What one check has: a folder, sites that nobody else uses, a `lood-net` and its pages.
class Place {
  constructor(name) {
    // The path of a socket may have no more than 103 characters on a Mac, so the folder has a short name.
    this.dir = path.join(scratch, String(places++))
    this.name = name
    this.tabs = []
    this.net = null
    fs.mkdirSync(this.dir)
    this.sock = path.join(this.dir, 'n')
    this.profile = path.join(this.dir, 'profiles/main')
    this.cookies = path.join(this.profile, 'cookies')
    this.storage = path.join(this.profile, 'storage')
  }
  host(n = 'a') { return `${this.name}-${n}.localhost` }
  site(n = 'a') { return `http://${this.host(n)}:${server.address().port}` }
  args(...more) {
    return ['--socket', this.sock, '--profile', this.profile, '--cache', path.join(this.dir, 'http'), ...more]
  }
  async start(...more) {
    this.net = program(opt.net, this.args(...more))
    await this.listens()
    return this.net
  }
  // Start it where the files are others: after `mount`, which nobody else sees. Says so if the system doesn't allow it.
  async within(mount, places, args) {
    this.net = program('unshare', ['-rm', 'sh', '-c', `${mount} && exec "$@"`, ...places, opt.net, ...args])
    try { await this.listens() } catch (e) {
      if (/unshare|mount/.test(this.net.said)) return `skipped: ${this.net.said.trim()}`
      throw e
    }
  }
  async listens() {
    await until('lood-net to listen', () => {
      if (this.net.over !== undefined) throw new Error(`lood-net ended with ${this.net.over}: ${this.net.said}`)
      return new Promise((r) => {
        const c = net.connect(this.sock, () => { c.destroy(); r(true) }).on('error', () => r(false))
      })
    })
  }
  async kill() { this.net.kill('SIGKILL'); await this.net.ended }
  async stop() { this.net.kill('SIGTERM'); return this.net.ended }
  lines() { return fs.readFileSync(this.cookies, 'utf8').split('\n') }
  // What the files of the cache say of themselves.
  copies() {
    const at = path.join(this.dir, 'http')
    const all = fs.readdirSync(at, { recursive: true }).filter((f) => f.endsWith('.response'))
    return all.map((f) => JSON.parse(fs.readFileSync(path.join(at, f), 'utf8').split('\n')[0]))
  }
  // Put an answer from each of these addresses into the cache, as somebody has them who has used it for a while.
  // Answers where they are.
  fill(urls) {
    const at = path.join(this.dir, 'http'), body = Buffer.alloc(5000, 'x')
    for (let i = 0; i < 256; i++) fs.mkdirSync(path.join(at, i.toString(16).padStart(2, '0')), { recursive: true })
    return urls.map((url) => {
      const name = createHash('sha256').update(url).digest('hex')
      const file = path.join(at, name.slice(0, 2), `${name}.response`)
      const head = { url, reason: 'OK', stored: 1, headers: [], vary: [], until: 2, disk: true }
      fs.writeFileSync(file, `${JSON.stringify(head)}\n${body}`)
      return file
    })
  }
  async tab(url, o = {}) { const t = new Tab(this, o); this.tabs.push(t); await t.open(url, o.by); return t }
  raw(hello) { return Raw.open(this.sock, hello) }
  async end() {
    for (const t of this.tabs) t.close()
    if (this.net?.over === undefined) this.net?.kill('SIGKILL')
    await this.net?.ended
  }
}

// A real page, with us for its window.
class Tab {
  constructor(place, { net: uses = place.sock, size = [400, 300], bin = opt.page } = {}) {
    this.place = place; this.state = {}; this.count = 0; this.pictures = 0; this.began = performance.now()
    this.asks = [] // What scripts ask: alert, confirm and prompt.
    const sock = path.join(place.dir, `t${place.tabs.length}`)
    this.up = new Promise((r) => {
      this.server = net.createServer((c) => {
        this.conn = c
        c.on('error', () => {})
        c.on('data', frames(5, (all) => {
          if (all[4] === 1) {
            const n = JSON.parse(all.subarray(5))
            if (n.op === 'state') this.state = n
            if (n.op === 'ask' && n.kind) this.asks.push(n)
          }
          if (all[4] === 2) {
            // What still comes of the page before doesn't count.
            if (this.state.url === this.url && !this.pictures++) this.first = performance.now()
            this.send({ op: 'shown', seq: all.readUInt32LE(29) })
          }
        }))
        r()
      }).listen(sock, () => {
        const args = ['--socket', sock, '--width', size[0], '--height', size[1], '--scale', 1, '--dark', 0]
        if (uses) args.push('--net', uses)
        this.page = program(bin, args, { XDG_CACHE_HOME: path.join(place.dir, 'cache') })
      })
    })
  }
  send(cmd) { if (!this.conn.destroyed) this.conn.write(packed(cmd)) }
  // `by` is what the window says of a page that has asked for this one.
  async open(url, by = {}) {
    await this.up
    this.url = url; this.asked = performance.now(); this.pictures = 0
    this.send({ op: 'go', url, ...by })
    await this.title((t) => t === 'ready' || t.startsWith('loaded') || t.startsWith('many'), `${url} to load`)
  }
  title(test, what) {
    return until(what, () => {
      if (this.page.over !== undefined) throw new Error(`the page ended with ${this.page.over}: ${this.page.said}`)
      return test(this.state.title ?? '') && this.state.title
    })
  }
  // Run something in the page and wait for what it returns.
  begin(code) {
    const n = ++this.count
    this.send({ op: 'go', url: `${this.url}#${encodeURIComponent(`${n}:${code}`)}` })
    return n
  }
  async result(n) {
    const title = await this.title((t) => t.startsWith(`${n} `), `the page to have done its step ${n}`)
    return JSON.parse(title.slice(String(n).length + 1))
  }
  run(code) { return this.result(this.begin(code)) }
  // Have a script, and answer what it says.
  script(url) {
    return this.run(`const s = document.createElement('script')
      s.src = ${JSON.stringify(url)}
      await new Promise((r, no) => { s.onload = r; s.onerror = no; document.head.append(s) })
      return kept`)
  }
  close() { this.conn?.destroy(); this.server.close(); this.page?.kill('SIGKILL') }
}

// A page that isn't one: it says to `lood-net` whatever it likes.
const KIND = { hello: 0, start: 1, cancel: 2, cookie: 3, upload: 4, wsOpen: 5, wsSend: 6, wsClose: 7, head: 16,
  data: 17, part: 18, done: 19, failed: 20, cookies: 21, order: 64, obeyed: 65, signed: 66, store: 70, stored: 71 }
// What pages and `lood-net` say of localStorage: see engine/vendor/net/storage_news.blood. A change is a key, what was
// there and what is.
const WORDS = ['Ask', 'Wrote', 'Took', 'Whole', 'Changed', 'Kept', 'Forgot', 'Refused']
function news(word, origin, ops = [], { n = 0, era = '', url = '' } = {}) {
  const head = Buffer.alloc(9)
  head[0] = WORDS.indexOf(word)
  head.writeBigUInt64LE(BigInt(n), 1)
  const put = (s) => {
    const b = Buffer.from(s ?? ''), size = Buffer.alloc(4)
    size.writeUInt32LE(s == null ? 0xffffffff : b.length)
    return Buffer.concat([size, b])
  }
  return Buffer.concat([head, put(origin), put(era), put(url), ...ops.flatMap(([k, v]) => [put(k), put(null), put(v)])])
}
function readNews(b) {
  let at = 9
  const get = () => {
    const n = b.readUInt32LE(at)
    at += 4
    if (n === 0xffffffff) return null
    at += n
    return b.toString('utf8', at - n, at)
  }
  const s = { word: WORDS[b[0]], n: Number(b.readBigUInt64LE(1)), origin: get(), era: get(), url: get(), ops: [] }
  while (at < b.length) s.ops.push([get(), get(), get()])
  return s
}
class Raw {
  static async open(sock, hello = { v: 1, role: 'page' }) {
    const r = new Raw()
    r.id = 0
    r.open = new Map() // Who waits for an answer, by its number.
    r.heard = []
    r.stored = [] // What it was told of localStorage.
    r.signed = [] // And of somebody who has signed out in another window.
    await new Promise((ok, no) => { r.conn = net.connect(sock, ok).on('error', no) })
    r.conn.on('error', () => {})
    r.closed = new Promise((ok) => r.conn.on('close', () => {
      r.gone = true
      ok('closed')
      for (const f of [...r.open.values()]) f(null)
    }))
    r.conn.on('data', r.reader())
    if (hello) r.say(KIND.hello, 0, hello)
    return r
  }
  reader() {
    let have = Buffer.alloc(0)
    return (d) => {
      have = have.length ? Buffer.concat([have, d]) : d
      let at = 0
      while (have.length >= at + 13 && have.length >= at + 13 + have.readUInt32LE(at)) {
        const n = have.readUInt32LE(at), kind = have[at + 4], id = Number(have.readBigUInt64LE(at + 5))
        const body = have.subarray(at + 13, at + 13 + n)
        at += 13 + n
        this.heard.push({ kind, id, size: n })
        if (kind === KIND.stored) this.stored.push(readNews(body))
        if (kind === KIND.signed) this.signed.push([id, JSON.parse(body)])
        this.open.get(id)?.({ kind, body })
      }
      have = have.subarray(at)
    }
  }
  say(kind, id, body) {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)), head = Buffer.alloc(13)
    head.writeUInt32LE(b.length, 0)
    head[4] = kind
    head.writeBigUInt64LE(BigInt(id), 5)
    this.conn.write(Buffer.concat([head, b]))
  }
  // Ask for an address. Answers when it is all there: the head, the body, or how it failed. `each` hears every frame,
  // and `body` goes up.
  get(url, more = {}, each = () => {}, body = Buffer.alloc(0)) {
    const id = more.id ?? ++this.id
    const text = Buffer.from(JSON.stringify({ url, dest: 'Fetch', mode: 'Cors', stream: true, ...more }))
    const size = Buffer.alloc(4)
    size.writeUInt32LE(text.length)
    return new Promise((ok) => {
      const out = { id, bytes: 0, text: '' }
      if (this.gone) { out.failed = { kind: 'Closed' }; return ok(out) }
      const end = () => { this.open.delete(id); ok(out) }
      this.open.set(id, (f) => {
        if (!f) { out.failed = { kind: 'Closed' }; return end() }
        each(f)
        if (f.kind === KIND.head) out.head = JSON.parse(f.body)
        else if (f.kind === KIND.failed) { out.failed = JSON.parse(f.body); end() }
        else if (f.kind === KIND.data || f.kind === KIND.part || f.kind === KIND.done) {
          out.bytes += f.body.length
          if (out.text.length < 4096) out.text += f.body.subarray(0, 4096)
          if (f.kind === KIND.done) end()
        }
      })
      this.say(KIND.start, id, Buffer.concat([size, text, body]))
    })
  }
  // A document, as a page asks for one when somebody typed its address.
  visit(url) { return this.get(url, { dest: 'Document', mode: 'Navigate' }) }
  one(kind, body) {
    const id = ++this.id
    return new Promise((ok) => {
      if (this.gone) return ok('')
      this.open.set(id, (f) => { this.open.delete(id); ok(f ? f.body.toString() : '') })
      this.say(kind, id, body)
    })
  }
  cookie(url, set = '', top = url) { return this.one(KIND.cookie, { url, set, top, above: [] }) }
  // Say something of localStorage, and wait for the answer: the next thing that is no change of somebody else.
  async store(word, origin, ops, more) {
    const before = this.stored.length
    this.say(KIND.store, 0, news(word, origin, ops, more))
    return until(`an answer to ${word}`, () => this.stored.slice(before).find((s) => s.word !== 'Changed'))
  }
  async forget(site, more) { return JSON.parse(await this.one(KIND.order, { op: 'forget', site, ...more })) }
  close() { this.conn.destroy() }
}
const httpPort = () => server.address().port
// Where a Linux keeps the certificates it trusts. A check puts a list of its own in its place.
const trusted = () => os.platform() === 'linux' && ['/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem'].find((f) => fs.existsSync(f))
// Make `name.key` and `name.crt` in a folder, for a host or for somebody who signs.
const certificate = (dir, name, ...more) => spawnSync('openssl', ['req', '-x509', '-nodes', '-days', '2',
  '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-subj', `/CN=${name}`,
  '-keyout', path.join(dir, `${name}.key`), '-out', path.join(dir, `${name}.crt`), ...more]).status === 0
const signed = (dir, by) => ['-CA', path.join(dir, `${by}.crt`), '-CAkey', path.join(dir, `${by}.key`)]
const host = (name) => ['-addext', `subjectAltName=DNS:${name}`, '-addext', 'basicConstraints=critical,CA:FALSE']
const secure = async (dir, name, answer) => {
  const [key, cert] = ['key', 'crt'].map((x) => fs.readFileSync(path.join(dir, `${name}.${x}`)))
  const s = http2.createSecureServer({ key, cert }, answer).on('error', () => {})
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  return s
}
const soon = (what, got) => Promise.race([got, sleep(5000).then(() => ({ failed: `no answer ${what}` }))])
const middle = (all, at = 1 / 2) => [...all].sort((a, b) => a - b)[Math.floor(all.length * at)]
const memory = (child) => +/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${child.pid}/status`, 'latin1'))[1] / 1024
// What a program has used of a processor, in ms.
const used = (child) => {
  const s = fs.readFileSync(`/proc/${child.pid}/stat`, 'latin1'), f = s.slice(s.lastIndexOf(')') + 2).split(' ')
  return (+f[11] + +f[12]) * 10
}
// In a page: note what is heard of localStorage, and wait until it was so often.
const listening = `window.got = []; addEventListener('storage', (e) => got.push([e.key, e.oldValue, e.newValue, e.url,
  e.storageArea === localStorage]))`
const heard = (n) => `for (let i = 0; i < 1000 && got.length < ${n}; i++) await new Promise((r) => setTimeout(r, 10))`
const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8)
// Pieces of code that are put into each other: as text in a script, and as an address of a page that runs it.
const quoted = (code) => JSON.stringify(code).replaceAll('<', '\\x3c')
const script = (code) => `<!doctype html><body><script>${code}</script>`
const says = (site, code) => `${site}/say?as=text/html&text=${encodeURIComponent(script(code))}`
// In a page: put a frame there, which `how` tells where it is from.
const framing = (how) => `{ const f = document.createElement('iframe'); ${how}; document.body.append(f) }`

// ---- the checks
const checks = {
  // Signing in on one page is signing in on all, and no script sees what it is done with.
  async shared(p) {
    await p.start()
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`), p.tab(`${p.site()}/page`)])
    same('before', await b.run("return text('/who')"), '')
    same('signing in', await a.run("return text('/in')"), 'in')
    same('the other page is signed in', await b.run("return text('/who')"), 'sid=secret; strict=yes; name=Ada')
    for (const t of [a, b]) same('what scripts see', await t.run('return document.cookie'), 'name=Ada')
    await b.run("document.cookie = 'mine=1; path=/'")
    same('what one script sets another sees', await a.run('return document.cookie'), 'name=Ada; mine=1')
    await b.run("return text('/out')")
    const left = 'strict=yes; name=Ada; mine=1'
    for (const t of [a, b]) same('signed out in both', await t.run("return text('/who')"), left)
  },

  // It is shot while a page waits. The page hears nothing of it but that what can't be asked twice has failed.
  async shot(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`)
    await a.run("return text('/in')")
    await a.run(`window.was = text('/slow?shot')
      window.sent = fetch('/slow?sent', { method: 'POST', body: 'x' }).then(() => 'came', () => 'failed')
      window.ws = new WebSocket(location.origin.replace('http', 'ws') + '/ws')
      window.shut = new Promise((r) => { ws.onclose = (e) => r(e.code) })
      await new Promise((r) => { ws.onopen = r })`)
    await until('both to be asked for', () => waiting.has('?shot') && waiting.has('?sent'))
    waiting.delete('?shot')
    await p.kill()
    await p.start()
    same('what was sent once', await a.run('return sent'), 'failed')
    same('the socket', await a.run('return shut'), 1006)
    await release('?shot')
    same('what was only asked for is asked again', await a.run('return was'), 'slow sid=secret; strict=yes; name=Ada')
    same('the next step', await a.run("return text('/who')"), 'sid=secret; strict=yes; name=Ada')
    same('scripts are at home too', await a.run('return document.cookie'), 'name=Ada')
  },

  // While nobody is there a page waits, and then goes on.
  async waits(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`)
    await p.kill()
    const n = a.begin("return text('/who?waits')")
    await sleep(700)
    holds('nothing is answered while nobody is there', !asked.includes(`GET ${p.host()}/who?waits`))
    await p.start()
    same('it goes on', await a.result(n), '')
    await p.kill()
    const began = performance.now()
    same('not for ever', await a.run("return text('/who').catch((e) => e.name)"), 'TypeError')
    holds('but for a while', performance.now() - began > 8000)
  },

  // What is kept outlives everything, and is nobody else's business.
  async kept(p) {
    await p.start()
    const a = await p.raw()
    await a.visit(`${p.site()}/in`)
    await a.visit(`${p.site()}/set?c=old%3D1%3B Max-Age%3D1000&c=short%3D1%3B Max-Age%3D1`)
    const only = (wanted, ...files) => { for (const f of files) same(`who may use ${f}`, mode(f), wanted) }
    only('700', p.profile, path.dirname(p.profile))
    only('600', p.cookies, path.join(p.profile, 'lock'), path.join(p.profile, 'key'), p.sock)
    same('it ends when told to', await p.stop(), 0)
    holds('its socket is gone', !fs.existsSync(p.sock))
    // A crash has cut the last line short, and something has hit another. Somebody opened the file to all.
    fs.appendFileSync(p.cookies, `%%%\n${p.lines()[0].slice(0, 60)}`)
    fs.chmodSync(p.cookies, 0o644)
    await sleep(1100)
    await p.start()
    const b = await p.raw()
    same('all but what is over', (await b.visit(`${p.site()}/who`)).text, 'sid=secret; strict=yes; name=Ada; old=1')
    same('who may use the file now', mode(p.cookies), '600')
    same('the file is as new', p.lines().filter(Boolean).map((l) => JSON.parse(l).cookie.name),
      ['sid', 'strict', 'name', 'old'])
    await b.visit(`${p.site()}/set?c=late%3D1`)
    await p.kill()
    await p.start()
    const c = await (await p.raw()).visit(`${p.site()}/who`)
    same('what came after it too', c.text, 'sid=secret; strict=yes; name=Ada; old=1; late=1')
  },

  // An answer that the page has heard is a promise: what it set is kept, whatever happens in the next moment.
  async promise(p) {
    for (let i = 0; i <= 20; i++) {
      await p.start()
      const a = await p.raw()
      const there = await a.visit(`${p.site()}/who`)
      same(`after round ${i}`, there.text, Array.from({ length: i }, (_, n) => `c${n}=${n}`).join('; '))
      // At the first word of the answer, not at its end.
      const shoot = (f) => { if (f.kind === KIND.head) p.net.kill('SIGKILL') }
      a.get(`${p.site()}/set?c=c${i}%3D${i}`, { dest: 'Document' }, shoot)
      await p.net.ended
    }
  },

  // Two that write the same files would each lose what the other knows.
  async alone(p) {
    await p.start()
    const second = program(opt.net, ['--socket', path.join(p.dir, 'other'), '--profile', p.profile])
    same('the second one ends', await second.ended, 3)
    same('and says nothing', second.said, '')
    const third = program(opt.net, p.args())
    same('the third one ends', await third.ended, 3)
    const lives = async () => (await (await p.raw()).visit(`${p.site()}/who`)).head?.status
    same('the first one is still there', await lives(), 200)
    // Without a profile there is no lock, but a socket that somebody listens at is as good.
    const fourth = program(opt.net, ['--socket', p.sock])
    same('the fourth one ends', await fourth.ended, 3)
    await p.kill()
    await p.start()
    same('what a dead one left behind is no hindrance', await lives(), 200)
    await p.stop()
    // One that is on its way out has still the lock, but nobody can come to it any more. The next one waits for it.
    const lock = path.join(p.profile, 'lock'), last = program('flock', [lock, 'sleep', '1'])
    if (await Promise.race([last.ended, sleep(200)]) !== undefined) return
    await p.start()
    same('the next one', await lives(), 200)
  },

  // It stays as long as somebody needs it.
  async leaves(p) {
    await p.start('--linger', '400')
    const a = await p.raw()
    await a.visit(`${p.site()}/in`)
    await sleep(1500)
    same('while a page is there', p.net.over, undefined)
    a.close()
    const began = performance.now()
    same('when it has gone', await p.net.ended, 0)
    holds('not at once', performance.now() - began > 300)
    holds('nothing is left of its socket', !fs.existsSync(p.sock))
    // The first may take its time, but one that nobody ever needed goes too.
    const idle = program(opt.net, [...p.args(), '--linger', '300'])
    same('when nobody ever came', await idle.ended, 0)
    await p.start()
    const b = await (await p.raw()).visit(`${p.site()}/who`)
    same('what was kept is kept', b.text, 'sid=secret; strict=yes; name=Ada')
  },

  // What a page says of itself is only believed as far as `lood-net` has seen it.
  async refused(p) {
    await p.start()
    const home = await p.raw(), bad = await p.raw(), [mine, bank] = [p.site('a'), p.site('b')]
    await home.visit(`${bank}/in`)
    await bad.visit(`${mine}/page`)
    const { headers } = (await home.visit(`${bank}/in`)).head
    same('what a page sees of the cookies it is given', headers.filter((h) => /cookie/i.test(h.name)), [])
    same('cookies of a page that isn\'t there', await bad.cookie(`${bank}/`), '')
    same('with itself as the top page', await bad.cookie(`${bank}/`, 'planted=1; path=/', `${mine}/page`), '')
    await bad.cookie(`${bank}/`, 'planted=1; path=/')
    same('nor can it set any', (await home.visit(`${bank}/who`)).text, 'sid=secret; strict=yes; name=Ada')
    same('where it is, it can', await bad.cookie(`${mine}/`, 'own=1; path=/'), 'own=1')
    const sees = async (more) => (await bad.get(`${bank}/who`, { ...more, credentials: 'Include' })).text
    same('a request of a top page that isn\'t there', await sees({ referrer: `${bank}/`, top: `${bank}/` }), '')
    same('one of a page that isn\'t there', await sees({ referrer: `${bank}/` }), '')
    same('one of no page at all', await sees({}), '')
    same('one that is honest gets as little', await sees({ referrer: `${mine}/page` }), '')
    same('and at home it is at home', (await bad.get(`${mine}/who`, { referrer: `${mine}/page` })).text, 'own=1')
    bad.say(KIND.wsOpen, 900, { url: `${bank.replace('http', 'ws')}/ws-bad`, protocols: [], origin: bank })
    const opened = await until('the socket to open', () => asked.find((a) => a.startsWith(`WS ${p.host('b')}/ws-bad`)))
    same('a socket from nowhere', opened.split(' ').slice(2), ['null', ''])
    same('no files', (await bad.get('file:///etc/passwd')).failed?.kind, 'Blocked')
    // How often a request was redirected is counted here, and no page can have it counted past the end.
    for (const chain of [{ hops: 4294967295 }, { rel: 'Cross', tainted: true, cors: true, end_ns: 1 }]) {
      const moved = await bad.get(`${mine}/move?to=/who`, { referrer: `${mine}/page`, chain })
      same('a request that says it was redirected before', moved.failed ?? moved.text, 'own=1')
    }
    // Lists of cookies, settings, orders of a window and words nobody knows: none of it is answered, or does anything.
    const before = bad.heard.length
    for (let kind = 8; kind < 256; kind++) bad.say(kind, 7000 + kind, { op: 'forget', site: '' })
    for (const kind of [1, 3, 5]) bad.say(kind, 8000 + kind, Buffer.from('\xff\xff\xff\xffnonsense', 'latin1'))
    same('it is still heard', (await bad.get(`${mine}/who`, { referrer: `${mine}/page` })).text, 'own=1')
    const told = bad.heard.slice(before).filter((f) => f.id >= 7000).map((f) => [f.kind, f.id])
    same('what it heard of all that', told, [[KIND.failed, 8001], [KIND.cookies, 8003], [KIND.failed, 8005]])
    holds('nobody was signed out', (await home.visit(`${bank}/who`)).text.startsWith('sid=secret'))
    for (const hello of [{ v: 2, role: 'page' }, { v: 1 }, { v: 1, role: 'king' }, { url: 'x' }]) {
      const r = await p.raw(hello)
      same(`${JSON.stringify(hello)} is sent away`, await Promise.race([r.closed, sleep(PATIENCE)]), 'closed')
    }
    const rude = await p.raw(null)
    rude.say(KIND.start, 1, {})
    same('who doesn\'t greet first is sent away', await Promise.race([rude.closed, sleep(PATIENCE)]), 'closed')
    const silent = await p.raw(null), began = performance.now()
    same('who says nothing too', await Promise.race([silent.closed, sleep(PATIENCE)]), 'closed')
    holds('after a while', performance.now() - began > 4000)
    const long = await p.raw(), head = Buffer.alloc(13)
    head.writeUInt32LE(0x40000001, 0)
    head[4] = 1
    long.conn.write(head)
    same('a frame beyond all reason ends it', await Promise.race([long.closed, sleep(PATIENCE)]), 'closed')
  },

  // A page that lives on when `lood-net` is another shows what it had. Nobody else can.
  async tickets(p) {
    await p.start()
    const a = await p.raw()
    await a.visit(`${p.site()}/in`)
    const { ticket } = (await a.visit(`${p.site()}/page`)).head
    const ask = (r) => r.get(`${p.site()}/who`, { referrer: `${p.site()}/page` })
    await p.kill()
    await p.start()
    const own = await p.raw({ v: 1, role: 'page', documents: [ticket], frames: [] })
    same('with a ticket', (await ask(own)).text, 'sid=secret; strict=yes; name=Ada')
    same('a stranger', (await ask(await p.raw())).text, '')
    const forged = ticket.replace(p.host(), p.host('b'))
    const bad = await p.raw({ v: 1, role: 'page', documents: [forged, 'd x y', ''], frames: [ticket] })
    same('with a ticket for elsewhere', (await ask(bad)).text, '')
    same('and its cookies', await bad.cookie(`${p.site()}/`), '')
  },

  // Signing out of one site leaves the others alone, and leaves nothing of it on the disk.
  async forget(p) {
    await p.start()
    const a = await p.raw(), w = await p.raw({ v: 1, role: 'window' })
    for (const n of ['a', 'b']) await a.visit(`${p.site(n)}/in`)
    await a.visit(`http://deep.${p.host()}:${server.address().port}/in`)
    // One that another site keeps in the name of this one, and one this site keeps in the name of another.
    await a.visit(`${p.site('b')}/page`)
    const under = (top, at) => a.get(`${p.site(at)}/set?c=under%3D${top}%3B Secure%3B SameSite%3DNone%3B Partitioned`,
      { dest: 'Image', mode: 'NoCors', referrer: `${p.site(top)}/page` })
    await a.visit(`${p.site()}/page`)
    await under('a', 'b')
    await under('b', 'a')
    same('before', p.lines().filter((l) => /under/.test(l)).length, 2)
    a.get(`${p.site()}/slow?forget`, { referrer: `${p.site()}/page` })
    await until('it to be asked for', () => waiting.has('?forget'))
    same('the answer', await w.forget(p.host()), { ok: true })
    await until('what is under way to end', () => asked.includes(`GONE ${p.host()}/slow?forget`))
    const kept = fs.readFileSync(p.cookies, 'utf8')
    holds('nothing of it is on the disk', !kept.includes(p.host()))
    holds('the other one is', kept.includes(p.host('b')))
    same('signed out', (await a.visit(`${p.site()}/who`)).text, '')
    same('and there', (await a.visit(`http://deep.${p.host()}:${server.address().port}/who`)).text, '')
    same('the other one is not', (await a.visit(`${p.site('b')}/who`)).text, 'sid=secret; strict=yes; name=Ada')
    await p.kill()
    await p.start()
    const b = await p.raw(), v = await p.raw({ v: 1, role: 'window' })
    same('still so after a crash', (await b.visit(`${p.site()}/who`)).text, '')
    const other = async () => (await b.visit(`${p.site('b')}/who`)).text
    same('and the other one too', await other(), 'sid=secret; strict=yes; name=Ada')
    same('an order nobody knows', JSON.parse(await v.one(KIND.order, { op: 'dance' })), { ok: false })
    same('one that can\'t be read', JSON.parse(await v.one(KIND.order, Buffer.from('{'))), { ok: false })
    same('both do nothing', await other(), 'sid=secret; strict=yes; name=Ada')
    same('all of it', await v.forget(''), { ok: true })
    same('the file', p.lines(), [''])
    same('signed out everywhere', await other(), '')
  },

  // What a page of the site has opened in another tab and elsewhere has nothing to do with signing out, and goes on. It
  // is kept as what it is, and not as something of the site that asked.
  async opened(p) {
    await p.start()
    const w = await p.raw({ v: 1, role: 'window' })
    const opening = p.tab(`${p.site('b')}/slow?page`, { by: { site: p.site(), from: `${p.site()}/` } })
    await until('the page to be asked for', () => waiting.has('?page'))
    same('the answer', await w.forget(p.host()), { ok: true })
    await sleep(100)
    await release('?page')
    await opening
    await until('a copy', () => p.copies().length)
    same('whose it is', p.copies().map((m) => m.partition), [`${p.site('b')} ${p.site('b')} true`])
  },

  // A page in a tab that a page of another site has asked for: strict cookies stay at home for it, though another page
  // had them from the server. From then on it is at home.
  async strict(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`)
    await a.run("return text('/in')")
    const all = 'sid=secret; strict=yes; name=Ada', near = p.site().replace('//', '//near.')
    for (const [who, site, rel, sent] of [['foreign', p.site('b'), 'cross-site', 'sid=secret; name=Ada'],
      ['near', near, 'same-site', all], ['own', p.site(), 'same-origin', all], ['typed', '', 'none', all]]) {
      const b = await p.tab(`${p.site()}/told?${who}`, { by: { site, from: site && `${site}/` } })
      same(who, asked.find((x) => x.startsWith(`TOLD ${p.host()}?${who} `)), `TOLD ${p.host()}?${who} ${rel} ${sent}`)
      same(`${who}, once it is there`, await b.run("return text('/who')"), all)
    }
  },

  // A socket has the cookies that a request would have: none that are strict for a page of another site, nor for a
  // frame in one. Nor does it help to name a page that isn't there.
  async socket(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`), ws = p.site().replace('http', 'ws')
    await a.run("return text('/in')")
    await a.run("return text('/set?c=open%3D1%3B Secure%3B SameSite%3DNone%3B Path%3D/')")
    const heard = (name) =>
      until(`the socket ${name}`, () => asked.find((x) => x.startsWith(`WS ${p.host()}/${name} `)))
    const call = (t, name) => t.run(`window.ws = new WebSocket('${ws}/${name}')`).then(() => heard(name))
    same('of its own page', await call(a, 'ws-own'),
      `WS ${p.host()}/ws-own ${p.site()} sid=secret; strict=yes; name=Ada; open=1`)
    const b = await p.tab(`${p.site('b')}/page`)
    same('of another site', await call(b, 'ws-other'), `WS ${p.host()}/ws-other ${p.site('b')} open=1`)
    await p.tab(`${p.site('b')}/frames?src=${p.site()}/calls`)
    same('of a frame in another site', await heard('ws-framed'), `WS ${p.host()}/ws-framed ${p.site()} open=1`)
    const bad = await p.raw()
    await bad.visit(`${p.site('b')}/page`)
    const claim = { origin: p.site(), top: `${p.site()}/page`, above: [] }
    bad.say(KIND.wsOpen, 900, { url: `${ws}/ws-bad`, protocols: [], ...claim })
    same('of a page that isn\'t there', await heard('ws-bad'), `WS ${p.host()}/ws-bad null open=1`)
  },

  // A worker has no page of its own. What it asks for counts as asked for by the page that made it, wherever its script
  // is from, and when that page is a frame, the ones around it count too. A frame that has no address is its maker's.
  async workers(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`), at = p.site(), ws = at.replace('http', 'ws')
    await a.run("return text('/in')")
    await a.run("return text('/set?c=open%3D1%3B Secure%3B SameSite%3DNone%3B Path%3D/')")
    const all = 'sid=secret; strict=yes; name=Ada; open=1', js = 'text/javascript', html = 'text/html'
    const say = (type, code) => quoted(`${at}/say?as=${type}&text=${encodeURIComponent(code)}`)
    const blob = (type, code) => `URL.createObjectURL(new Blob([${quoted(code)}], { type: '${type}' }))`
    const calls = (name) => `new WebSocket('${ws}/${name}')
      fetch('${at}/told?${name}-fetch', { credentials: 'include' })
      if (self.importScripts) try { importScripts('${at}/told?${name}-import') } catch {}`
    const heard = async (what, name, cookies, { origin = at, imports = true } = {}) => {
      const starts = [`WS ${p.host()}/${name} `, `TOLD ${p.host()}?${name}-fetch `]
      if (imports) starts.push(`TOLD ${p.host()}?${name}-import `)
      const [socket, ...told] = await until(`what ${what} asks for`, () => {
        const found = starts.map((start) => asked.find((x) => x.startsWith(start)))
        return found.every(Boolean) && found
      })
      same(`the socket of ${what}`, socket, `WS ${p.host()}/${name} ${origin} ${cookies}`)
      for (const x of told) same(`what ${what} asks for`, x.split(' ').slice(3).join(' '), cookies)
    }

    await a.run(`new Worker(${say(js, calls('plain'))})`)
    await heard('a worker', 'plain', all)
    await a.run(`new Worker(${blob(js, calls('made'))})`)
    await heard('a worker from an object URL', 'made', all)
    await a.run(`new SharedWorker(${blob(js, calls('common'))})`)
    await heard('a shared worker', 'common', all)
    await a.run(`new Worker('data:${js},' + encodeURIComponent(${quoted(calls('nobody'))}))`)
    await heard("a worker that is nobody's", 'nobody', 'open=1', { origin: 'null' })
    await a.run(framing(`f.srcdoc = ${quoted(script(calls('inline')))}`))
    await heard('a frame without an address', 'inline', all, { imports: false })
    await a.run(framing(`f.sandbox = 'allow-scripts'; f.srcdoc = ${quoted(script(calls('locked')))}`))
    await heard('a frame that is locked in', 'locked', 'open=1', { origin: 'null', imports: false })
    await a.run(framing(`f.src = ${blob(html, script(framing(`f.srcdoc = ${quoted(script(calls('deep')))}`)))}`))
    await heard('a frame in one from an object URL', 'deep', all, { imports: false })

    // This tab has been on the site, so `lood-net` can't know better than the page.
    const outer = `new Worker(${blob(js, calls('inner'))}); ${calls('outer')}`
    const inside = script(`new Worker(${say(js, outer)}); new SharedWorker(${blob(js, calls('shared'))})
      navigator.serviceWorker.register(${say(js, calls('service'))})`)
    await a.open(`${p.site('b')}/frames?src=${encodeURIComponent(JSON.parse(say(html, inside)))}`)
    await heard('a worker of a frame in another site', 'outer', 'open=1')
    await heard('a worker of that worker', 'inner', 'open=1')
    await heard('a shared worker of that frame', 'shared', 'open=1')
    await heard('a service worker of that frame', 'service', 'open=1')
  },

  // A frame that moves on by itself is still where it is: in the page of another site it takes along what it had when
  // it was put there, and at home it has all. This tab has been on the site, so only the page can know.
  async moves(p) {
    await p.start()
    const at = p.site('b'), all = 'sid=secret; strict=yes; name=Ada; open=1', some = 'open=1; part=1'
    let tab = await p.tab(`${at}/page`)
    await tab.run("return text('/in')")
    await tab.run("return text('/set?c=open%3D1%3B Secure%3B SameSite%3DNone%3B Path%3D/')")
    const ways = {
      place: (to) => `location = ${quoted(to)}`,
      link: (to) => `const l = document.createElement('a'); l.href = ${quoted(to)}; document.body.append(l); l.click()`,
      form: (to) => `const f = document.createElement('form'); f.method = 'post'; f.action = ${quoted(to)}
        document.body.append(f); f.submit()`,
      refresh: (to) => `const m = document.createElement('meta'); m.httpEquiv = 'refresh'
        m.content = '0;url=' + ${quoted(to)}; document.head.append(m)`,
    }
    const part = 'part%3D1%3B Secure%3B SameSite%3DNone%3B Path%3D/%3B Partitioned'
    const first = (then) => `fetch('/set?c=${part}').then(() => { ${then} })`
    const heard = async (what, name, from, cookies) => {
      const start = `TOLD ${p.host('b')}?${name} `
      same(what, await until(what, () => asked.find((x) => x.startsWith(start))), `${start}${from} ${cookies}`)
    }
    for (const [where, around, cookies] of [['there', p.site('a'), some], ['home', at, `${all}; part=1`]]) {
      if (where === 'there') await tab.open(`${around}/page`)
      else { tab.close(); tab = await p.tab(`${around}/page`) }
      for (const [way, go] of Object.entries(ways)) {
        await tab.run(framing(`f.src = ${quoted(says(at, first(go(`${at}/told?${way}-${where}`))))}`))
        await heard(`${way}, ${where}`, `${way}-${where}`, 'same-origin', cookies)
      }
      // The page around it sends it on, and then it does so itself.
      await tab.run(`${framing(`f.name = 'sent'; f.src = '${at}/small'`)}
        await new Promise((r) => document.querySelector('[name=sent]').onload = r)
        frames.sent.location = ${quoted(says(at, ways.place(`${at}/told?sent-${where}`)))}`)
      await heard(`sent on, ${where}`, `sent-${where}`, 'same-origin', cookies)
    }
    // At home on top, and still in the page of a stranger.
    const inner = says(at, ways.place(`${at}/told?between`))
    await tab.run(framing(`f.src = ${quoted(says(p.site('a'), framing(`f.src = ${quoted(inner)}`)))}`))
    await heard('a stranger between', 'between', 'same-origin', 'open=1')
    // One from an object URL asks as the page that made it, and is where that one is.
    const blob = (name) => framing(`f.src = URL.createObjectURL(new Blob([${quoted(script(
      `fetch('${at}/told?${name}', { credentials: 'include' })`))}], { type: 'text/html' }))`)
    const inside = says(at, blob('blob-between'))
    await tab.run(framing(`f.src = ${quoted(says(p.site('a'), framing(`f.src = ${quoted(inside)}`)))}`))
    await heard('an object URL with a stranger between', 'blob-between', 'same-origin', 'open=1')
    await tab.run(blob('blob-home'))
    await heard('an object URL at home', 'blob-home', 'same-origin', `${all}; part=1`)
  },

  // Who is sent to another site and comes back from there is at home again: that is how a page signs in once more
  // without a word. What was asked elsewhere gets nothing for it.
  async renews(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`), all = 'sid=secret; strict=yes; name=Ada; open=1'
    const heard = async (who, name, from) => {
      const start = `TOLD ${p.host()}?${name}`
      const x = await until(`${name} to be asked for`, () => asked.find((x) => x.startsWith(start)))
      const [, , rel, ...cookies] = x.split(' ')
      same(`${who}, asked as`, rel, 'cross-site')
      return cookies.join(' ')
    }
    const picture = (to) =>
      `await new Promise((r) => { const i = new Image; i.onload = i.onerror = r; i.src = ${quoted(to)} })`
    const by = (by, name) => `${p.site(by)}/move?to=` + encodeURIComponent(
      `${p.site()}/told?${name}&c=${name}=1;Path=/;SameSite=Strict&c=${name}-hid=1;Path=/;HttpOnly`)
    await a.run("return text('/in')")
    await a.run("return text('/set?c=open%3D1%3B Secure%3B SameSite%3DNone%3B Path%3D/')")
    await a.run(picture(by('b', 'picture')))
    same('a picture', await heard('a picture', 'picture'), all)
    await a.run(`await text(${quoted(by('b', 'fetch'))}, { credentials: 'include' })`)
    same('a script', await heard('a script', 'fetch'), `${all}; picture=1; picture-hid=1`)
    await a.run(`await text(${quoted(by('b', 'plain'))})`)
    same('a script that asks for none', await heard('a script', 'plain'), '')
    await a.run(framing(`f.src = ${quoted(by('b', 'frame'))}`))
    const then = `${all}; picture=1; picture-hid=1; fetch=1; fetch-hid=1`
    same('a frame', await heard('a frame', 'frame'), then)
    same('all that came with them', await a.run("return text('/who')"), `${then}; frame=1; frame-hid=1`)
    const b = await p.tab(`${p.site('b')}/page`)
    await b.run(picture(by('b', 'foreign')))
    same('a page of the other site', await heard('a page of the other site', 'foreign'), 'open=1')
    same('which sets nothing', await a.run("return text('/who')"), `${then}; frame=1; frame-hid=1`)
  },

  // Some sites sign out with a header. What it names goes before the page has the answer, and nothing else does.
  async cleared(p) {
    await p.start()
    const [a, c] = [await p.tab(`${p.site()}/page`), await p.tab(`${p.site()}/page`)]
    const b = await p.tab(`${p.site('b')}/page`)
    const near = `http://near.${p.host()}:${httpPort()}`, raw = await p.raw()
    // A frame of the site in a page of the other one.
    const around = await p.tab(`${p.site('b')}/frames?src=${encodeURIComponent(`${p.site()}/obeys`)}`)
    const inside = (code) => around.run(`return new Promise((r) => {
      onmessage = (e) => { clearInterval(again); r(e.data) }
      const again = setInterval(() => frames[0].postMessage(${quoted(code)}, '*'), 50) })`)
    const all = 'sid=secret; strict=yes; name=Ada', both = [all, 'here']
    const look = "return [await text('/who'), String(localStorage.token)]"
    const signIn = async (t) => t.run(`await text('/in'); localStorage.token = 'here'; ${look}`)
    const clear = (what, more = '') => `/clear?what=${encodeURIComponent(what)}${more}`
    // In the page that asks as soon as it has the answer, and in another tab.
    const after = async (what, url, wanted, o = '{}') => {
      same('signed in', await signIn(a), both)
      same(what, await a.run(`await text('${url}', ${o}); ${look}`), wanted)
      same(`${what}, in another tab`, await c.run(look), wanted)
    }
    await signIn(b)
    await inside("localStorage.token = 'inside'")
    await raw.visit(`${near}/set?c=near%3D1`)
    // What the other site keeps in the pages of this one.
    await raw.visit(`${p.site()}/page`)
    const shown = (url) => raw.get(p.site('b') + url, { dest: 'Image', mode: 'NoCors', referrer: `${p.site()}/page` })
    await shown('/set?c=shown%3D1%3B Secure%3B SameSite%3DNone%3B Partitioned')
    same('it has it there', (await shown('/who')).text, 'shown=1')

    await after('the word of nobody', clear('cookies, storage, "cookie", "STORAGE"'), both)
    await after('an answer without credentials', clear('"*"'), both, "{ credentials: 'omit' }")
    same('all of this so far', (await raw.visit(`${near}/who`)).text, 'near=1')
    await after('cookies, also one that comes with it', clear('"cookies"', '&c=late%3D1'), ['', 'here'])
    same('those of the whole site', (await raw.visit(`${near}/who`)).text, '')
    same('but not what another one has there', (await shown('/who')).text, 'shown=1')
    same('a frame elsewhere', await inside('String(localStorage.token)'), 'inside')
    await after('what is stored', clear('"executionContexts", "storage"'), [all, 'undefined'])
    same('in a frame elsewhere too', await inside('String(localStorage.token)'), 'undefined')
    await after('all, on the way to another site', clear('"*"', `&to=${p.site('b')}/small`), ['', 'undefined'])
    // What is said once isn't said again by a copy of it.
    const kept = clear('"cookies"', '&kept=1')
    await after('an answer that is kept', kept, ['', 'here'])
    await after('the copy of it', kept, both)
    same('which was asked for once', asked.filter((x) => x === `GET ${p.host()}${kept}`).length, 1)
    await after('the copies', clear('"cache"'), both)
    await until('them to be gone', () => !p.copies().some((m) => m.url.startsWith(p.site())))
    await after('all', clear('"*"'), ['', 'undefined'])
    same('the other site', await b.run(look), both)
    await p.kill()
    await p.start()
    same('after a crash', await (await p.tab(`${p.site()}/page`)).run(look), ['', 'undefined'])
    same('and there', await (await p.tab(`${p.site('b')}/page`)).run(look), both)
  },

  // `Expires` is a time by the clock of the server, which may be another than ours.
  async clocks(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`)
    const has = (ahead, ends) => a.run(`document.cookie = 'old=1'
      await text('/clock?ahead=${ahead}&name=old&ends=${ends}'); return document.cookie`)
    for (const ahead of [-20, -1, 0, 1, 20]) {
      same(`half an hour on, ${ahead} h ahead`, await has(ahead, 1), 'old=1')
      same(`half an hour ago, ${ahead} h ahead`, await has(ahead, -1), '')
    }
    // Nobody is off by more than a day. Still it is clear what is to go.
    for (const [ahead, ends, left] of [[30, 1, 'old=1'], [30, -1, ''], [-30, 1, ''], [-30, -1, '']]) {
      same(`${ends} half an hour on, ${ahead} h ahead`, await has(ahead, ends), left)
    }
  },

  // A frame without an address has the cookies of the page that made it, and is as far from home as that.
  async blank(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`), at = p.site()
    const ways = {
      empty: (code) => `${framing('window.f = f')}; f.contentWindow.eval(${quoted(code)})`,
      written: (code) => `${framing('window.f = f')}; f.contentDocument.write(${quoted(`<script>${code}</script>`)})
        f.contentDocument.close()`,
      inline: (code) => framing(`f.srcdoc = ${quoted(script(code))}`),
      object: (code) =>
        framing(`f.src = URL.createObjectURL(new Blob([${quoted(script(code))}], { type: 'text/html' }))`),
    }
    // What it sees, and what it sets in two ways: one is for here only.
    const look = (name) => `const was = document.cookie; document.cookie = '${name}=1; Path=/'
      document.cookie = '${name}-open=1; Path=/; Secure; SameSite=None'; top.postMessage(was, '*')`
    const heard = (t, then) => t.run(`return new Promise((r) => { onmessage = (e) => r(e.data); ${then} })`)
    await a.run("return text('/in')")
    await a.run("return text('/set?c=open%3D1%3B Secure%3B SameSite%3DNone%3B Path%3D/')")
    let now = 'name=Ada; open=1'
    for (const way of ['empty', 'written', 'inline']) {
      same(`${way}, sees`, await heard(a, ways[way](look(way))), now)
      now += `; ${way}=1; ${way}-open=1`
      same(`${way}, the page sees`, await a.run('return document.cookie'), now)
    }
    same('from an object URL', await heard(a, ways.object(look('object'))), '')
    same('which sets nothing', await a.run('return document.cookie'), now)
    const open = 'open=1; empty-open=1; written-open=1; inline-open=1'
    const b = await p.tab(`${p.site('b')}/page`)
    const there = says(at, ways.inline(look('there')))
    same('in the page of another site', await heard(b, framing(`f.src = ${quoted(there)}`)), open)
    same('what it set there', await a.run('return document.cookie'), `${now}; there-open=1`)
  },

  // Who signs out in one window does so in all. The others are told, once, and what they ask for then is told to
  // nobody.
  async windows(p) {
    await p.start()
    const window = () => p.raw({ v: 1, role: 'window' })
    const [one, two, three, page] = [await window(), await window(), await window(), await p.raw()]
    // What was said before it has come by then.
    const settled = async () => { for (const w of [one, two, three]) await w.one(KIND.order, { op: 'dance' }) }
    const told = () => [one, two, three, page].map((w) => w.signed.map(([id, s]) => `${id} ${s.site}`))
    const follow = async (w, site) => {
      const n = w.signed.length
      await until('word of it', () => w.signed.length > n)
      return w.forget(site, { again: true })
    }
    await page.visit(`${p.site()}/in`)
    const others = [two, three].map((w) => follow(w, p.host()))
    same('the answer', await one.forget(p.host().toUpperCase()), { ok: true })
    await settled()
    same('who was told', told(), [[], [`0 ${p.host()}`], [`0 ${p.host()}`], []])
    await page.visit(`${p.site()}/in`)
    same('the answers to the others', await Promise.all(others), [{ ok: true }, { ok: true }])
    same('the answer to another', await two.forget(p.host(), { again: true }), { ok: true })
    same('what it did', (await page.visit(`${p.site()}/who`)).text, '')
    await settled()
    same('nobody hears of that', told(), [[], [`0 ${p.host()}`], [`0 ${p.host()}`], []])
    const all = [one, three].map((w) => follow(w, ''))
    same('the answer for all', await two.forget('', { again: false }), { ok: true })
    await Promise.all(all)
    same('who was told of all', told(), [['0 '], [`0 ${p.host()}`], [`0 ${p.host()}`, '0 '], []])
  },

  // A window hears that somebody is signed out, and has pages again, once the others have ended theirs. Sooner those
  // could sign in again what comes new, or what they forget would be what that has just got. The others come after it.
  async follows(p) {
    await p.start()
    const window = () => p.raw({ v: 1, role: 'window' })
    const [one, two, old, now] = [await window(), await window(), await p.raw(), await p.raw()]
    const answer = (w, site, more) => {
      const a = { at: 0 }, began = performance.now()
      a.there = w.forget(site, more).then((r) => { a.at = performance.now() - began; return r })
      return a
    }
    for (const site of [p.host(), '']) {
      await old.visit(`${p.site()}/in`)
      const n = two.signed.length, first = answer(one, site)
      await until('word of it', () => two.signed.length > n)
      same('signed out at once', (await old.visit(`${p.site()}/who`)).text, '')
      await old.cookie(`${p.site()}/`, 'token=ada; Path=/; Max-Age=9999')
      await sleep(150)
      same('nobody begins while a page can do that', first.at, 0)
      const second = answer(two, site, { again: true })
      same('the answer', await first.there, { ok: true })
      await sleep(150)
      same('the other one waits for the first', second.at, 0)
      // To be sent on isn't to be there.
      const moved = `${p.site()}/move?to=/who`
      await now.get(moved, { dest: 'Document', mode: 'Navigate', redirect: 'Manual' })
      await sleep(150)
      same('nor is the first one there yet', second.at, 0)
      await now.visit(`${p.site()}/set?c=sid%3Dnew`)
      same('the answer to the other', await second.there, { ok: true })
      holds(`the other one waited ${second.at.toFixed(0)} ms, not for a page`, second.at < 1900)
      same('only what came first is there', (await now.visit(`${p.site()}/who`)).text, 'sid=new')
    }
    // One that hangs, and one that goes.
    const hung = answer(one, p.host())
    same('the answer though one hangs', await hung.there, { ok: true })
    holds(`it came after ${hung.at.toFixed(0)} ms`, hung.at > 1000 && hung.at < 4500)
    const n = two.signed.length, left = answer(one, p.host())
    await until('word of it', () => two.signed.length > n)
    two.close()
    same('the answer though one has gone', await left.there, { ok: true })
    holds(`it came after ${left.at.toFixed(0)} ms, and not when that one went`, left.at < 1900)
    same('the answer when there is no other', await one.forget(''), { ok: true })
  },

  // What a page has said before somebody signs out comes before that, also when it has gone since and has said a lot.
  async overtaken(p) {
    await p.start()
    const w = await p.raw({ v: 1, role: 'window' })
    for (let round = 0; round < 12; round++) {
      const a = await p.raw()
      await a.visit(`${p.site()}/page`)
      await a.store('Ask', p.site(), [], { url: 'mine' })
      // More than is done in one turn, and then also more than is read in one.
      if (round % 2) for (let i = 0; i < 600; i++) a.cookie(`${p.site()}/`, `token=${i}; Path=/; Max-Age=9999`)
      else for (let n = 1; n <= 5000; n++) a.say(KIND.store, 0, news('Wrote', p.site(), [[`k${n}`, 'mine']], { n }))
      await new Promise((r) => a.conn.end(r))
      same('the answer', await w.forget(p.host()), { ok: true })
      await sleep(50)
      const b = await p.raw()
      same(`round ${round}`, (await b.visit(`${p.site()}/who`)).text, '')
      same(`round ${round}, what it stored`, (await b.store('Ask', p.site(), [], { url: 'other' })).ops, [])
      b.close()
    }
    // One that doesn't read what it has asked for can't hold it up.
    const slow = await p.raw()
    await slow.visit(`${p.site('b')}/page`)
    slow.conn.pause()
    for (let i = 0; i < 20; i++) slow.get(`${p.site('b')}/big?mb=8&${i}`)
    for (let i = 0; i < 3000; i++) slow.cookie(`${p.site('b')}/`, `n${i}=${'x'.repeat(1000)}; Path=/`)
    await sleep(300)
    const t = performance.now()
    same('the answer meanwhile', await w.forget(p.host()), { ok: true })
    holds('it came soon', performance.now() - t < 5000)
  },

  // Being signed in doesn't switch the cache off, neither the one in memory nor the one on the disk. But nobody gets
  // what was sent to another account.
  async cached(p) {
    await p.start()
    const open = '/kept?cc=public,max-age=1000', own = '/kept?cc=private,max-age=1000'
    const count = (url) => asked.filter((x) => x === `GET ${p.host()}${url}`).length
    const a = await p.tab(`${p.site()}/page`)
    await a.run("return text('/in')")
    const first = 'sid=secret; strict=yes; name=Ada; seen=0'
    for (let i = 0; i < 3; i++) {
      await a.run(`document.cookie = 'seen=${i}'`)
      same(`what is for all, time ${i}`, await a.script(open), first)
    }
    same('how often it was asked for', count(open), 1)
    await a.script(own)
    await p.stop()
    await p.start()
    const b = await p.tab(`${p.site()}/page`)
    same('after a new start', await b.script(open), first)
    same('from the disk', count(open), 1)
    await b.script(own)
    same('what is for one only isn\'t on it', count(own), 2)
    await b.run("return text('/set?c=sid%3Dbob%3B HttpOnly%3B Path%3D/%3B SameSite%3DLax')")
    same('another account', await b.script(open), 'sid=bob; strict=yes; name=Ada; seen=2')
    same('nobody can sign in with what lies there', p.copies().filter((m) => /secret|bob/.test(JSON.stringify(m))), [])
  },

  // Signing out of a site also takes from the cache what it has sent, and what its pages have asked others for.
  async swept(p) {
    await p.start()
    const load = async (t, from) => t.script(`${p.site(from)}/kept?cc=public,max-age=1000&by=${t.at}`)
    const count = (from, by) =>
      asked.filter((x) => x.startsWith(`GET ${p.host(from)}/kept`) && x.endsWith(`=${by}`)).length
    const tab = async (at) => Object.assign(await p.tab(`${p.site(at)}/page`), { at })
    const [a, b] = [await tab('a'), await tab('b')], w = await p.raw({ v: 1, role: 'window' })
    await a.run("return text('/in')")
    for (const t of [a, b]) for (const from of ['a', 'b']) await load(t, from)
    same('before', p.copies().length, 4)
    a.close()
    same('the answer', await w.forget(p.host()), { ok: true })
    same('what is left', p.copies().map((m) => m.url), [`${p.site('b')}/kept?cc=public,max-age=1000&by=b`])
    for (const t of [await tab('a'), b]) for (const from of ['a', 'b']) await load(t, from)
    const counts = [count('a', 'a'), count('b', 'a'), count('a', 'b'), count('b', 'b')]
    same('how often each was asked for', counts, [2, 2, 2, 1])
    same('all of it', await w.forget(''), { ok: true })
    same('nothing is left', p.copies(), [])
  },

  // Thousands of files are looked into for it. Nobody else waits for that.
  async meanwhile(p) {
    p.fill(Array.from({ length: 6000 }, (_, i) => `https://${i % 3 ? 'other' : 'gone'}.test/${i}`))
    await p.start()
    const a = await p.raw(), w = await p.raw({ v: 1, role: 'window' })
    await a.visit(`${p.site()}/small`)
    let over = false, n = 0
    const began = performance.now(), took = []
    const done = w.forget('gone.test').then((r) => { over = performance.now(); return r })
    while (!over) {
      const t = performance.now()
      await a.visit(`${p.site()}/small`)
      took.push(performance.now() - t)
      if (!over) n++
    }
    same('the answer', await done, { ok: true })
    same('what is left', p.copies().length, 4000)
    holds(`only ${n} answers came meanwhile`, n > 3)
    p.note = `6000 files took ${(over - began).toFixed(0)} ms, and ${n} answers came meanwhile, each after `
      + `${middle(took).toFixed(1)} ms, ${Math.max(...took).toFixed(0)} ms at most`
  },

  // Sites may want their copies gone as well, and a page can ask hundreds of them. Nobody who signs out waits for that,
  // nor does the next `lood-net`. What came after a site has said it goes too when it says it again.
  async clearing(p) {
    const others = p.fill(Array.from({ length: 8000 }, (_, i) => `https://other.test/${i}`))
    const own = p.fill(Array.from({ length: 60 }, (_, i) => `${p.site(`n${i}`)}/old`))
    await p.start()
    const a = await p.raw(), w = await p.raw({ v: 1, role: 'window' })
    await a.visit(`${p.site()}/page`)
    const from = { referrer: `${p.site()}/page`, top: `${p.site()}/page` }, image = { dest: 'Image', mode: 'NoCors' }
    const clear = (n, i) => a.get(`${p.site(n)}/clear?what="cache"&${i}`, { ...from, ...image })
    const timed = async (what) => { const t = performance.now(); return [await what(), performance.now() - t] }
    const out = (n) => timed(() => w.forget(p.host(n)))

    const kept = '/kept?cc=private,max-age=1000', get = () => a.get(p.site() + kept, from)
    const count = () => asked.filter((x) => x === `GET ${p.host()}${kept}`).length
    await clear('a', 1)
    await get()
    await get()
    same('asked for once', count(), 1)
    await clear('a', 2)
    await get()
    same('and again when it is to go', count(), 2)

    const [, alone] = await out('x')
    const soon = (what, took) => holds(`${what} took ${took.toFixed(0)} ms, and ${alone.toFixed(0)} ms signing out `
      + 'when nobody else wants anything', took < 6 * alone + 500)
    const all = (k) => Promise.all(own.map((_, i) => clear(`n${i}`, k)))
    await all(3)
    const [answer, took] = await out('y')
    same('the answer', answer, { ok: true })
    soon('signing out behind them', took)
    await until('their copies to be gone', () => !own.some((f) => fs.existsSync(f)))
    same('the others', others.filter((f) => !fs.existsSync(f)).length, 0)
    await all(4)
    const [code, end] = await timed(() => p.stop())
    same('how it ended', code, 0)
    soon('its end', end)
    await p.start()
    p.note = `signing out took ${alone.toFixed(0)} ms alone and ${took.toFixed(0)} ms behind 60 sites, and the end `
      + `${end.toFixed(0)} ms`
  },

  // Where there are too many cookies some have to go. They stay away, and so does who was last of use and who wasn't.
  async crowded(p) {
    await p.start()
    const a = await p.raw(), some = (from, n) => Array.from({ length: n }, (_, i) => `c=c${from + i}%3D1`).join('&')
    for (let i = 0; i < 200; i += 20) await a.visit(`${p.site()}/set?${some(i, 20)}`)
    const there = (await a.visit(`${p.site()}/who`)).text
    holds('some had to go', there.split('; ').length < 181)
    const gone = () => p.lines().filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.gone).length
    same('the file knows', gone(), 200 - there.split('; ').length)
    await p.kill()
    await p.start()
    same('after a crash', (await (await p.raw()).visit(`${p.site()}/who`)).text, there)
    await p.stop()
    const old = Math.floor(Date.now() / 1000) - 5000
    fs.writeFileSync(p.cookies, p.lines().filter(Boolean).slice(0, 2).map((l, i) => {
      const line = JSON.parse(l)
      Object.assign(line.cookie, { created: old, used: old, path: i ? '/who' : '/other' })
      return `${JSON.stringify(line)}\n`
    }).join(''))
    await p.start()
    await (await p.raw()).visit(`${p.site()}/who`)
    await p.stop()
    same('when each was last of use', p.lines().filter(Boolean).map((l) => JSON.parse(l).cookie)
      .map((c) => [c.created - old, c.used === old]), [[0, true], [0, false]])
  },

  // What one network left on the disk is of use to the other: that of a page without `lood-net`, which has it as it is
  // meant, and that of `lood-net`, which has it packed. What one of them can't use it asks for again.
  async left(p) {
    // Where a page on its own has its cache.
    const shared = path.join(p.dir, 'cache/lood/http'), url = '/packed?as=gzip&kept=1&kind=javascript'
    const start = () => p.start('--cache', shared)
    const count = () => asked.filter((x) => x === `GET ${p.host()}${url}`).length
    const have = async (uses) => {
      const t = await p.tab(`${p.site()}/page`, { net: uses })
      same('what it is', await t.run(`return text('${url}')`), "var said = 'gzip \u00e9'")
      t.close()
      return count()
    }
    same('a page on its own asks for it', await have(''), 1)
    same('and has it from the disk then', await have(''), 1)
    await start()
    same('so has lood-net', await have(), 1)
    fs.rmSync(shared, { recursive: true })
    await p.stop()
    await start()
    same('now lood-net asks for it', await have(), 2)
    await p.stop()
    await start()
    same('and has it from the disk then', await have(), 2)
    same('a page on its own can\'t use that', await have(''), 3)
    same('but leaves one that it can', await have(''), 3)
    await p.stop()
    await start()
    same('and lood-net too', await have(), 3)
  },

  // A host that wants https is never asked without it again, also after a new start, until all is forgotten. It needs
  // a certificate that `lood-net` trusts and a name that isn't this computer's own, and so files in place of the
  // system's.
  async https(p) {
    const list = trusted(), name = `${p.name}.test`
    if (!list) return 'skipped: no list of certificates to put another in place of'
    const mine = certificate(p.dir, 'checks') && certificate(p.dir, name, ...signed(p.dir, 'checks'), ...host(name))
    if (!mine) return 'skipped: openssl makes no certificates'
    const there = await secure(p.dir, name, (req, res) => {
      const fine = req.url !== '/login' || req.headers.authorization === `Basic ${btoa('me:p@w')}`
      res.writeHead(fine ? 200 : 401, { 'strict-transport-security': 'max-age=1000', 'content-type': 'text/html' })
      res.end(fine ? talking : '<title>who is there?</title>')
    })
    const at = `${name}:${there.address().port}`, hosts = path.join(p.dir, 'hosts'), file = path.join(p.profile, 'hsts')
    fs.writeFileSync(hosts, `127.0.0.1 ${name}\n`)
    const start = () => p.within('mount --bind "$0" "$1" && mount --bind "$2" "$3" && shift 3',
      [path.join(p.dir, 'checks.crt'), fs.realpathSync(list), hosts, fs.realpathSync('/etc/hosts')], p.args())
    const see = async (url) => { const r = await (await p.raw()).visit(url); return r.failed ? 'failed' : r.head.url }
    try {
      const no = await start()
      if (no) return no
      same('before', await see(`http://${at}/`), 'failed')
      same('over https', await see(`https://${at}/`), `https://${at}/`)
      same('from then on', await see(`http://${at}/`), `https://${at}/`)
      same('who may use the file', mode(file), '600')
      await p.kill()
      await start()
      same('after a crash', await see(`http://${at}/`), `https://${at}/`)
      // A name and password in the address were meant for this host, and it still gets them.
      const t = await p.tab(`http://me:p%40w@${at}/login`)
      same('the address', t.url = t.state.url, `https://me:p%40w@${at}/login`)
      same('where a page is', await t.run('return location.origin'), `https://${at}`)
      const w = await p.raw({ v: 1, role: 'window' })
      same('signing out of it', await w.forget(name), { ok: true })
      same('changes nothing in that', await see(`http://${at}/`), `https://${at}/`)
      same('forgetting everything', await w.forget(''), { ok: true })
      same('does', await see(`http://${at}/`), 'failed')
      same('the file', fs.readFileSync(file, 'utf8'), '')
    } finally { there.close() }
  },

  // Two pages that set cookies at the same time lose none.
  async crowd(p) {
    await p.start()
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`), p.tab(`${p.site()}/page`)])
    const set = (who) => `for (let i = 0; i < 25; i++) document.cookie = '${who}' + i + '=1; path=/'
      await Promise.all(Array.from({ length: 25 }, (_, i) => text('/set?c=${who}' + (i + 25) + '%3D1')))`
    await Promise.all([a.run(set('a')), b.run(set('b'))])
    same('how many there are', await a.run("return new Set(document.cookie.split('; ')).size"), 100)
    await p.stop()
    await p.start()
    same('and after it was started again', await b.run("return (await text('/who')).split('; ').length"), 100)
  },

  // Without one a page is as it always was, and nobody knows what another one is told.
  async without(p) {
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`, { net: '' }), p.tab(`${p.site()}/page`, { net: '' })])
    await a.run("return text('/in')")
    same('signed in', await a.run("return text('/who')"), 'sid=secret; strict=yes; name=Ada')
    same('the other one isn\'t', await b.run("return text('/who')"), '')
  },

  // A page that is told of a `lood-net` that never comes looks for it, and then goes on by itself.
  async nobody(p) {
    const began = performance.now()
    const a = await p.tab(`${p.site()}/page`)
    holds('it has looked for a while', performance.now() - began > 4500)
    await a.run("return text('/in')")
    same('it has its own network', await a.run("return text('/who')"), 'sid=secret; strict=yes; name=Ada')
    same('and its own cookies', await a.run('return document.cookie'), 'name=Ada')
    same('and says so, once', a.page.said.match(/nobody listens at/g)?.length, 1)
  },

  // ---- localStorage
  // What one tab writes is in all others, which hear of it, and the one that wrote doesn't.
  async stored(p) {
    await p.start()
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`), p.tab(`${p.site()}/page`)])
    // One of them has its copy already, and the other has never asked for one.
    same('nothing at first', await b.run('return localStorage.length'), 0)
    await Promise.all([a, b].map((t) => t.run(listening)))
    await a.run("localStorage.name = 'Ada'; localStorage.setItem('n', 1); localStorage.n = 2; sessionStorage.s = 'own'")
    await b.run(heard(3))
    const from = await b.run('return got.splice(0)')
    same('what the other one hears', from.map((e) => e.slice(0, 3)),
      [['name', null, 'Ada'], ['n', null, '1'], ['n', '1', '2']])
    holds('where it was written', from.every((e) => e[3].startsWith(`${p.site()}/page`) && e[4]))
    same('and has', await b.run('return [localStorage.name, localStorage.n, sessionStorage.length]'), ['Ada', '2', 0])
    await b.run("delete localStorage.n; localStorage.clear(); localStorage.odd = '\\ud800\\0é😀'")
    await a.run(heard(3))
    same('and back', (await a.run('return got.splice(0)')).map((e) => e.slice(0, 3)),
      [['n', '2', null], [null, null, null], ['odd', null, '\ud800\0é😀']])
    same('the writer hears nothing', await b.run('await new Promise((r) => setTimeout(r, 200)); return got.length'), 0)
    // A tab that comes later, and one of another site.
    const [c, d] = await Promise.all([p.tab(`${p.site()}/page?c`), p.tab(`${p.site('b')}/page`)])
    same('a new tab', await c.run('return Object.entries(localStorage)'), [['odd', '\ud800\0é😀']])
    same('another site', await d.run('return Object.entries(localStorage)'), [])
    same('it ends well', await p.stop(), 0)
    await p.start()
    const e = await p.tab(`${p.site()}/page`)
    same('after it was started again', await e.run('return Object.entries(localStorage)'), [['odd', '\ud800\0é😀']])
    same('who may read it', fs.readdirSync(p.storage).map((f) => mode(path.join(p.storage, f))), ['600'])
    same('and the folder', mode(p.storage), '700')
  },

  // Two that write the same at the same moment end with the same.
  async raced(p) {
    await p.start()
    const two = await Promise.all([p.tab(`${p.site()}/page`), p.tab(`${p.site()}/page`)])
    for (const t of two) await t.run('return localStorage.length')
    const race = (who) => `for (let i = 0; i < 300; i++) {
      localStorage.same = '${who}' + i; localStorage['k' + i % 7] = '${who}' + i
      if (i % 5 == 0) localStorage.removeItem('k' + i % 3)
      if (i % 3 == 0) await new Promise((r) => setTimeout(r)) }
      await text('/small')`
    await Promise.all(two.map((t, i) => t.run(race('ab'[i]))))
    const all = 'return Object.entries(localStorage).sort()'
    // What the other one wrote last may be on its way.
    await until('both to have the same', async () => {
      const [x, y] = await Promise.all(two.map((t) => t.run(all)))
      return JSON.stringify(x) === JSON.stringify(y)
    })
    const c = await p.tab(`${p.site()}/page`)
    same('and so has the next one', await c.run(all), await two[0].run(all))
  },

  // What was written before something else was answered is kept, whoever dies then.
  async survives(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`)
    for (let i = 0; i < 5; i++) {
      const how = ["await text('/small')", "document.cookie = 'x=1'; document.cookie"][i % 2]
      await a.run(`for (let j = 0; j < 50; j++) localStorage['k' + j] = ${i} + 'x'.repeat(j); ${how}`)
      await p.kill()
      await p.start()
      const b = await p.tab(`${p.site()}/page`)
      same('after lood-net was killed', await b.run('return [localStorage.length, localStorage.k49]'),
        [50, i + 'x'.repeat(49)])
      b.close()
    }
    await a.run("localStorage.last = 'yes'; await text('/small')")
    a.page.kill('SIGKILL')
    const c = await p.tab(`${p.site()}/page`)
    same('after the page was killed', await c.run('return localStorage.last'), 'yes')
    // The window hangs up while that is on its way.
    await c.run("localStorage.end = 'x'.repeat(2000000)")
    c.conn.destroy()
    same('the page ends by itself', await c.page.ended, 0)
    const d = await p.tab(`${p.site()}/page`)
    same('and what it wrote last is there', await d.run('return localStorage.end.length'), 2000000)
    // Just then there is no lood-net, and soon there is one again.
    await p.kill()
    await d.run("localStorage.end = 'away'")
    d.conn.destroy()
    await sleep(150)
    await p.start()
    same('that page ends by itself too', await d.page.ended, 0)
    const e = await p.tab(`${p.site()}/page`)
    same('and what it wrote is there', await e.run('return localStorage.end.slice(0, 9)'), 'away')
  },

  // Of thousands of writes, or of very long ones, only how each name ends is told. What makes room has to come before
  // what needs it, or a page alone loses what it was allowed to write.
  async room(p) {
    await p.start()
    const has = 'return Object.entries(localStorage).map(([k, v]) => [k, v.length])'
    const often = 'for (let i = 0; i < 5000; i++) localStorage.n = i'
    const ways = [
      ['one is removed', "localStorage.b = 'x'.repeat(1300000)",
        `${often}; localStorage.a = '1'; delete localStorage.b; localStorage.a = 'x'.repeat(2000000)`],
      ['one gets short', "localStorage.b = 'x'.repeat(1300000)",
        `${often}; localStorage.a = '1'; localStorage.b = ''; localStorage.a = 'x'.repeat(2000000)`],
      ['one goes and comes back', "localStorage.b = 'x'.repeat(1300000)",
        `${often}; localStorage.a = '1'; delete localStorage.b; localStorage.a = 'x'.repeat(2000000)
         localStorage.b = '2'`],
      ['they are long', "localStorage.old = 'x'.repeat(1300000)",
        `for (let i = 0; i < 9; i++) localStorage.next = i + 'x'.repeat(1000000)
         localStorage.next = ''; delete localStorage.old; localStorage.next = 'x'.repeat(1500000)`],
    ]
    const a = await p.tab(`${p.site()}/page`)
    for (const [what, before, then] of ways) {
      await a.run(`localStorage.clear(); ${before}; await text('/small')`)
      const own = await a.run(`${then}; ${has}`)
      await a.run("await text('/small')")
      // It hears now what isn't kept.
      await sleep(100)
      same(`${what}, in the page`, await a.run(has), own)
      const b = await p.tab(`${p.site()}/page`)
      same(`${what}, in a new one`, await b.run(has), own)
      b.close()
    }
    // The same while there is no lood-net, in more turns than it waits for one by one.
    await a.run("localStorage.clear(); localStorage.b = 'x'.repeat(1300000); await text('/small')")
    await p.kill()
    const own = await a.run(`localStorage.a = '1'; delete localStorage.b; localStorage.a = 'x'.repeat(2000000)
      for (let i = 0; i < 1100; i++) { localStorage['n' + i % 3] = i; await new Promise((r) => setTimeout(r)) } ${has}`)
    await p.start()
    const b = await p.tab(`${p.site()}/page`)
    await until('a new one to have it', async () => JSON.stringify(await b.run(has)) === JSON.stringify(own))
    same('and the page still has it', await a.run(has), own)
  },

  // Who only listens, and never looked at what is stored, hears of it as well.
  async listens(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`)
    const hears = 'window.got = []; window.hear = (e) => got.push([e.key, e.oldValue, e.newValue])'
    const ways = {
      'a listener': `${hears}; addEventListener('storage', hear)`,
      'a handler': `${hears}; onstorage = hear`,
      'an attribute': `${hears}; document.body.setAttribute('onstorage', 'hear(event)')`,
    }
    await a.run("localStorage.was = '1'; await text('/small')")
    const tabs = []
    for (const [what, code] of Object.entries(ways)) {
      const t = await p.tab(`${p.site()}/page`)
      // What is asked before something else is there before the answer to that.
      await t.run(`${code}; await text('/small')`)
      tabs.push([what, t])
    }
    const framed = `/frames?src=${encodeURIComponent(`${p.site()}/obeys`)}`
    const [in_b, also] = [await p.tab(p.site('b') + framed), await p.tab(p.site('b') + framed)]
    const ask = (code) => `return Promise.race([new Promise((r) => setTimeout(r, 1000, 0)), new Promise((r) => {
      onmessage = (e) => r(e.data)
      document.querySelector('iframe').contentWindow.postMessage(${JSON.stringify(code)}, '*') })])`
    for (const t of [in_b, also]) {
      await until('the frame', () => t.run(ask("window.got = []; onstorage = (e) => got.push(e.key + e.newValue); 1")))
      await t.run("await text('/small')")
    }
    await a.run("localStorage.logout = 'x'; localStorage.logout = 'y'; await text('/small')")
    for (const [what, t] of tabs) {
      await t.run('for (let i = 0; i < 300 && got.length < 2; i++) await new Promise((r) => setTimeout(r, 10))')
      same(`${what} hears`, await t.run('return got'), [['logout', null, 'x'], ['logout', 'x', 'y']])
      same(`${what} has it`, await t.run('return Object.entries(localStorage)'), [['was', '1'], ['logout', 'y']])
    }
    // In the page of another site it is somewhere else, the same in all pages of that site.
    await in_b.run(ask("localStorage.within = 'b'; 1"))
    await until('the one in another frame to hear', async () => await also.run(ask('got.join()')) === 'withinb')
    same('and nothing else', await also.run(ask('JSON.stringify(localStorage)')), '{"within":"b"}')
    same('nor does the one who wrote', await in_b.run(ask('got.join()')), '')
    // And who listens and looks at once has all of it, and hears nothing of what was there.
    const c = await p.tab(`${p.site()}/page`)
    same('at once', await c.run(`${ways['a listener']}; return Object.entries(localStorage)`),
      [['was', '1'], ['logout', 'y']])
    same('without a word', await c.run("await text('/small'); return got"), [])
  },

  // A question holds the script, maybe for hours. What was written before it is kept meanwhile.
  async asking(p) {
    await p.start()
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`), p.tab(`${p.site()}/page`)])
    await b.run('return localStorage.length')
    a.begin("localStorage.note = 'saved'; alert('Saved'); localStorage.note = 'later'")
    await until('the question', () => a.asks.length)
    await until('the other one to have it', async () => await b.run('return localStorage.note') === 'saved', 5000)
    a.page.kill('SIGKILL')
    const c = await p.tab(`${p.site()}/page`)
    same('and it is there when the page dies then', await c.run('return localStorage.note'), 'saved')
  },

  // Without a profile nobody can prove to the next lood-net what the last one gave him. With the next document he can.
  async unproven(p) {
    const start = async () => { p.net = program(opt.net, ['--socket', p.sock]); await p.listens() }
    await start()
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`), p.tab(`${p.site()}/page`)])
    await a.run("localStorage.x = '1'; await text('/small')")
    await until('the other one to have it', async () => await b.run('return localStorage.x') === '1')
    await p.kill()
    await start()
    await a.run("localStorage.y = '1'; await text('/small')")
    same('it has its own', await a.run('return Object.keys(localStorage)'), ['x', 'y'])
    await Promise.all([a, b].map((t, i) => t.open(`${p.site()}/page?${i}`)))
    await b.run(`${listening}; await text('/small')`)
    await a.run("localStorage.z = '1'; await text('/small')")
    await b.run(heard(1))
    same('they hear of each other', (await b.run('return got')).map((e) => e.slice(0, 3)), [['z', null, '1']])
    const c = await p.tab(`${p.site()}/page`)
    same('and a new one has it', await c.run('return localStorage.z'), '1')
  },

  // While there is no `lood-net` pages go on with what they have. Then they hear what they missed, and tell what they
  // wrote.
  async orphans(p) {
    await p.start()
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`), p.tab(`${p.site()}/page`)])
    await a.run("localStorage.x = 'before'; localStorage.y = 'before'; await text('/small')")
    await b.run(listening)
    await until('the other one to have it', async () => await b.run('return localStorage.y') === 'before')
    for (let i = 0; i < 3; i++) {
      await p.kill()
      await a.run(`for (let j = 0; j < 1000; j++) localStorage.x = ${i} + 'a' + j; localStorage.removeItem('y')`)
      await b.run(`localStorage.b = 'b${i}'`)
      same('they have their own', [await a.run('return localStorage.x'), await a.run("return localStorage.b ?? ''"),
        await b.run('return localStorage.x')], [`${i}a999`, i ? `b${i - 1}` : '', i ? `${i - 1}a999` : 'before'])
      await p.start()
      await until('both to have all', async () => {
        const has = 'return [localStorage.x, localStorage.b, localStorage.length].join()'
        return (await Promise.all([a.run(has), b.run(has)])).every((x) => x === `${i}a999,b${i},2`)
      })
    }
    const got = await b.run('return got')
    const what = (key, value) => got.some((e) => e[0] === key && e[2] === value)
    holds('it heard of it', what('x', '2a999') && what('y', null))
  },

  // An origin is only for who was given a document of it. What no page would say does no harm.
  async foreign(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`)
    await a.run("localStorage.secret = 'yes'; await text('/small')")
    const r = await p.raw()
    await r.visit(`${p.site('b')}/page`)
    await r.get(`${p.site()}/small`, { referrer: `${p.site('b')}/page` })
    for (const origin of [p.site(), `http://deep.${p.host('b')}:${httpPort()}`, `http://${p.host('b')}`, 'null', '',
      `${p.site('b')}/`]) {
      same(`asked for ${origin}`, (await r.store('Ask', origin, [], { url: 'me' })).word, 'Refused')
      same(`written to ${origin}`, (await r.store('Wrote', origin, [['secret', 'no']], { n: 1 })).word, 'Refused')
    }
    same('its own', (await r.store('Ask', p.site('b'), [], { url: 'me' })).ops, [])
    same('may be written', (await r.store('Wrote', p.site('b'), [['k', 'v']], { n: 1 })).word, 'Kept')
    // Halves of messages, lengths that are wrong, and words that only lood-net has.
    const good = news('Wrote', p.site('b'), [['k', 'evil']], { n: 2 })
    for (let n = 0; n < good.length; n++) r.say(KIND.store, 0, good.subarray(0, n))
    for (let n = 9; n <= good.length - 4; n += 4) {
      const b = Buffer.from(good)
      b.writeUInt32LE(0xfffffff0, n)
      r.say(KIND.store, 0, b)
    }
    for (const word of WORDS.slice(3)) r.say(KIND.store, 0, news(word, p.site('b'), [['k', 'evil']]))
    same('nobody is at it', (await (await p.raw()).visit(`${p.site()}/small`)).text, 'small ')
    // Nor a text that says it is base64, and isn't.
    const odd = await p.raw()
    await odd.visit(`${p.site('b')}/page`)
    await odd.store('Ask', p.site('b'), [], { url: 'odd' })
    for (const [n, text] of ['', '=', '==', '===', 'A==', '=='.repeat(9)].map((t) => '\0u16:' + t).entries()) {
      const answer = await odd.store('Wrote', p.site('b'), [[text, text], [text, null]], { n: n + 1 })
      same(`after ${text.slice(1)}`, [answer.word, answer.n], ['Kept', n + 1])
    }
    const own = await p.raw()
    await own.visit(`${p.site('b')}/page`)
    same('and it is as it was', (await own.store('Ask', p.site('b'), [], { url: 'me' })).ops.map((o) => o[0]), ['k'])
    same('the secret too', await a.run('return Object.entries(localStorage)'), [['secret', 'yes']])
    // After a crash the proof of a document is good for its origin, and for no other.
    const { ticket } = (await own.visit(`${p.site()}/page`)).head
    await p.kill()
    await p.start()
    const again = await p.raw({ v: 1, role: 'page', documents: [ticket], frames: [] })
    same('with a ticket', (await again.store('Ask', p.site(), [], { url: 'x' })).ops, [['secret', null, 'yes']])
    same('for elsewhere', (await again.store('Ask', p.site('b'), [], { url: 'x' })).word, 'Refused')
  },

  // In a page of its own site a frame has what its origin has. In the pages of another site it has what it stored in just
  // those, and one that is nobody's has nothing.
  async framed(p) {
    await p.start()
    const around = (who) => `${p.site(who)}/frames?src=${encodeURIComponent(`${p.site()}/obeys`)}`
    const ask = (code) => `return new Promise((r) => { onmessage = (e) => r(e.data)
      document.querySelector('iframe').contentWindow.postMessage(${JSON.stringify(code)}, '*') })`
    const there = (t) => until('the frame to be there', () => t.run(`return Promise.race([
      new Promise((r) => setTimeout(r, 300, 0)), (async () => { ${ask('1')} })()])`))
    const a = await p.tab(`${p.site()}/page`)
    await a.run(`localStorage.of = 'a'; ${listening}; await text('/small')`)
    const [b, c, own] = await Promise.all([p.tab(around('b')), p.tab(around('b')), p.tab(around())])
    for (const t of [b, c, own]) await there(t)
    await b.run("localStorage.of = 'b'; await text('/small')")
    same('a frame at home', await own.run(ask('localStorage.of')), 'a')
    same('one elsewhere', await b.run(ask('"" + localStorage.of')), 'undefined')
    for (const t of [c, own]) await t.run(ask("window.got = []; onstorage = (e) => got.push(e.key + e.newValue); 1"))
    await c.run(ask("localStorage.length; 1"))
    await b.run(ask("localStorage.from = 'the frame'"))
    await until('the same frame in another tab to hear', async () => await c.run(ask('got.join()')) === 'fromthe frame')
    await own.run(ask("localStorage.back = 'there'"))
    await a.run(heard(1))
    same('its site hears of what is at home only', (await a.run('return got')).map((e) => e.slice(0, 3)),
      [['back', null, 'there']])
    same('and has that', await a.run('return Object.entries(localStorage)'), [['of', 'a'], ['back', 'there']])
    same('the frame has its own', await c.run(ask('JSON.stringify(localStorage)')), '{"from":"the frame"}')
    same('and heard nothing else', await c.run(ask('got.join()')), 'fromthe frame')
    same('above it', await b.run('return Object.entries(localStorage)'), [['of', 'b']])
    const said = await b.run(`const f = document.createElement('iframe'); f.sandbox = 'allow-scripts'
      return new Promise((r) => { onmessage = (e) => r(e.data); f.srcdoc = "<script>" +
        "let t; try { t = String(localStorage.length) } catch (e) { t = e.name } parent.postMessage(t, '*')<\/script>"
        document.body.append(f) })`)
    same('a frame of nobody', said, 'SecurityError')
  },

  // Forgetting a site takes it from the disk, and from those that have it in a frame, which don't hear of it. What it
  // stored in the pages of others goes too, and what others stored in its own.
  async unstored(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`), w = await p.raw({ v: 1, role: 'window' })
    await a.run("localStorage.of = 'a'; await text('/small')")
    const framed = `${p.site('b')}/frames?src=${encodeURIComponent(`${p.site()}/obeys`)}`
    const [b, other] = await Promise.all([p.tab(framed), p.tab(framed)])
    await b.run("localStorage.of = 'b'; await text('/small')")
    const ask = (code) => `return Promise.race([new Promise((r) => setTimeout(r, 1000, 0)), new Promise((r) => {
      onmessage = (e) => r(e.data)
      document.querySelector('iframe').contentWindow.postMessage(${JSON.stringify(code)}, '*') })])`
    for (const t of [b, other]) {
      await until('the frame', () => t.run(ask("window.got = []; onstorage = (e) => got.push(e.key); 1")))
    }
    await b.run(ask("localStorage.within = 'b'"))
    await until('the other frame to have it', async () => await other.run(ask('"" + localStorage.within')) === 'b')
    a.close()
    const files = () => fs.readdirSync(p.storage).map((f) => fs.readFileSync(path.join(p.storage, f), 'utf8'))
    same('how many there are', files().length, 3)
    same('the answer', await w.forget(p.host()), { ok: true })
    holds('nothing of it is on the disk', !files().join('').includes(p.host()))
    holds('the other one is', files().join('').includes(p.host('b')))
    for (const t of [b, other]) {
      await until('the frame to have nothing', async () => await t.run(ask('"" + localStorage.length')) === '0')
    }
    same('who wrote heard nothing', await b.run(ask('"" + got.length')), '0')
    same('the other one heard of no end', await other.run(ask('got.join()')), 'within')
    same('the one above is there', await b.run('return localStorage.of'), 'b')
    await b.run(ask("localStorage.again = '1'"))
    await until('it to begin anew', async () => await other.run(ask('JSON.stringify(localStorage)')) === '{"again":"1"}')
    const c = await p.tab(`${p.site()}/page`)
    await c.run("localStorage.home = '1'; await text('/small')")
    same('how many there are then', files().length, 3)
    same('the one around is forgotten', await w.forget(p.host('b')), { ok: true })
    same('only what is at home is left', files().map((t) => /"home"/.test(t)), [true])
    await p.kill()
    await p.start()
    const v = await p.raw({ v: 1, role: 'window' })
    same('all of it', await v.forget(''), { ok: true })
    same('no file is left', fs.readdirSync(p.storage), [])
  },

  // There is as much room as ever, and two that write at once don't get more.
  async quota(p) {
    await p.start()
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`), p.tab(`${p.site()}/page`)])
    await Promise.all([a, b].map((t) => t.run('return localStorage.length')))
    const fill = `let n = 0
      try { for (; n < 100; n++) localStorage['k' + n] = 'x'.repeat(100000) } catch (e) { return [n, e.name] }`
    same('a page alone', await a.run(fill), [26, 'QuotaExceededError'])
    await until('the other one to have it', async () => await b.run('return localStorage.length') === 26)
    same('the other one', await b.run("try { localStorage.more = 'x'.repeat(100000) } catch (e) { return e.name }"),
      'QuotaExceededError')
    await a.run("localStorage.clear(); await text('/small')")
    await until('room', async () => await b.run('return localStorage.length') === 0)
    // Each of them thinks that there is enough.
    await Promise.all([a, b].map((t, i) => t.run(`for (let n = 0; n < 15; n++)
      localStorage['${'ab'[i]}' + n] = 'x'.repeat(100000)
      await text('/small')`)))
    const size = (t) => t.run('return [localStorage.length, JSON.stringify(localStorage).length]')
    await until('both to have the same', async () => {
      const [x, y] = await Promise.all([size(a), size(b)])
      return x[0] === y[0] && x[1] === y[1] && x[1] < 2_700_000
    })
    await p.kill()
    await p.start()
    const c = await p.tab(`${p.site()}/page`)
    same('and the next one', await size(c), await size(a))
  },

  // A page that writes all the time, and one that doesn't listen: neither fills the memory of the others.
  async flood(p) {
    if (os.platform() !== 'linux') return 'skipped: needs /proc'
    await p.start()
    const a = await p.tab(`${p.site()}/page`), b = await p.tab(`${p.site()}/page`)
    await b.run('return localStorage.length')
    const deaf = await p.raw()
    await deaf.visit(`${p.site()}/page`)
    await deaf.store('Ask', p.site(), [], { url: 'deaf' })
    deaf.conn.pause()
    const before = [memory(p.net), memory(b.page)]
    await a.run(`for (let i = 0; i < 400; i++) { localStorage.big = i + 'x'.repeat(1000000)
      if (i % 4 == 0) await new Promise((r) => setTimeout(r)) } await text('/small')`)
    for (let i = 0; i < 10; i++) {
      await a.run(`for (let i = 0; i < 10000; i++) localStorage['k' + i % 100] = i; await text('/small')`)
    }
    await until('the other one to have it', async () => await b.run('return localStorage.big?.slice(0, 4)') === '399x')
    const grown = [memory(p.net) - before[0], memory(b.page) - before[1]].map(Math.round)
    holds(`lood-net took ${grown[0]} MB more, and the other page ${grown[1]}`, grown[0] < 150 && grown[1] < 250)
    const files = fs.readdirSync(p.storage).map((f) => fs.statSync(path.join(p.storage, f)).size)
    holds(`the files are ${files} long`, files.every((n) => n < 12_000_000))
    // What was too much for it is told at once when it listens again.
    deaf.conn.resume()
    deaf.say(KIND.store, 0, news('Took', '', [], { n: 1e12 }))
    await until('it to hear all', () => deaf.stored.at(-1)?.word === 'Whole' && deaf.stored.at(-1).ops.length === 101)
    p.note = `lood-net took ${grown[0]} MB more, and the other page ${grown[1]}`
  },

  // Without `lood-net` it is as it always was: for one page, and gone with it.
  async unshared(p) {
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`, { net: '' }), p.tab(`${p.site()}/page`, { net: '' })])
    await a.run("localStorage.x = '1'")
    await a.open(`${p.site()}/page?again`)
    same('it has it', await a.run('return localStorage.x'), '1')
    same('the other one doesn\'t', await b.run('return localStorage.length'), 0)
  },

  // ---- much of everything
  // Much at once, and beside it what is small. It comes whole, in both directions.
  async big(p) {
    await p.start()
    const [a, b] = await Promise.all([p.tab(`${p.site()}/page`), p.tab(`${p.site()}/page`)])
    const n = a.begin("const r = await fetch('/big?mb=32'); return (await r.arrayBuffer()).byteLength")
    const took = await b.run(`const all = []
      for (let i = 0; i < 40; i++) {
        const t = performance.now()
        await text('/small?' + i)
        all.push(performance.now() - t)
      }
      all.sort((x, y) => x - y)
      return [all[20], all[39]].map(Math.round)`)
    same('the big one', await a.result(n), 32 * 1048576)
    p.note = `beside 32 MB a small fetch took ${took[0]} ms in the middle, ${took[1]} ms at most`
    const body = Buffer.alloc(9_000_000, 'up and down ')
    const up = await a.run("return text('/hash', { method: 'POST', body: 'up and down '.repeat(750000) })")
    same('what goes up', up, `${body.length} ${createHash('sha256').update(body).digest('hex')}`)
    const over = await a.run(`const ws = new WebSocket(location.origin.replace('http', 'ws') + '/ws')
      const said = 'x'.repeat(3000000), next = (what) => new Promise((r) => { ws['on' + what] = r })
      await next('open')
      ws.send(said)
      const back = (await next('message')).data
      ws.close(3001, 'so')
      const { code, wasClean } = await next('close')
      return [back === said, code, wasClean]`)
    same('over a socket', over, [true, 3001, true])
  },

  // What went up is in nobody's memory any more, also while the pages that sent it stay open.
  async uploads(p) {
    if (os.platform() !== 'linux') return 'skipped: not Linux'
    await p.start()
    const body = Buffer.alloc(50_000_000, 'up and down '), pages = []
    const right = `${body.length} ${createHash('sha256').update(body).digest('hex')}`, sizes = []
    for (let i = 0; i < 4; i++) {
      const a = await p.raw()
      pages.push(a)
      await a.visit(`${p.site()}/page`)
      same('what goes up', (await a.get(`${p.site()}/hash`, { method: 'POST' }, () => {}, body)).text, right)
      await sleep(200)
      sizes.push(Math.round(memory(p.net)))
    }
    p.note = `${sizes.join(', ')} MB after uploads of 50 MB from one page each`
    holds(p.note, sizes[3] - sizes[0] < 50)
  },

  // One that doesn't read what it asked for costs the others nothing, and fills nobody's memory.
  async slow(p) {
    await p.start()
    const a = await p.raw(), b = await p.raw()
    await a.visit(`${p.site()}/page`)
    const all = Array.from({ length: 6 }, () => a.get(`${p.site()}/big?mb=50`, { referrer: `${p.site()}/page` }))
    a.conn.pause()
    let most = 0
    const linux = os.platform() === 'linux', began = performance.now(), took = []
    await sleep(1000)
    const before = linux && used(p.net)
    while (performance.now() - began < 3000) {
      const t = performance.now()
      await b.visit(`${p.site('b')}/small`)
      took.push(performance.now() - t)
      if (linux) most = Math.max(most, memory(p.net))
      await sleep(20)
    }
    if (linux) holds(`waiting costs ${used(p.net) - before} ms of 2000`, used(p.net) - before < 300)
    p.note = `${Math.round(most)} MB while 300 MB waited for a page that didn't read, another had its answer after `
      + `${middle(took).toFixed(1)} ms`
    holds(`it uses ${Math.round(most)} MB`, most < 200)
    a.conn.resume()
    same('and then it gets all of it', (await Promise.all(all)).map((r) => r.failed ?? r.bytes),
      Array(6).fill(50 * 1048576))
    holds('it is still there', p.net.over === undefined)
  },

  // What a page asked for as a whole isn't gathered for it, and what is packed isn't unpacked for it: both would cost
  // everybody, and a server needs to send only little for it.
  async whole(p) {
    if (os.platform() !== 'linux') return 'skipped: not Linux'
    await p.start()
    const a = await p.raw(), b = await p.raw(), referrer = `${p.site()}/page`
    for (const r of [a, b]) await r.visit(referrer)
    const whole = { stream: false, referrer, mode: 'Cors', credentials: 'Omit' }
    const most = async (until) => {
      let all = 0
      while (!await Promise.race([until.then(() => true), sleep(20)])) {
        await b.visit(`${p.site('b')}/small`)
        all = Math.max(all, memory(p.net))
      }
      return Math.round(all)
    }
    // Ask, don't read for a while, and then do.
    const big = async (what, n, size, url) => {
      const all = Array.from({ length: n }, (_, i) => a.get(url(i), whole))
      a.conn.pause()
      const before = await most(sleep(1500))
      a.conn.resume()
      const after = await most(Promise.all(all))
      same(what, (await Promise.all(all)).map((r) => r.failed ?? r.bytes), Array(n).fill(size * 1048576))
      holds(`${what}: it uses ${before} MB, and ${after} MB when they are read`, Math.max(before, after) < 400)
      return `${Math.max(before, after)} MB for ${n * size} MB ${what}`
    }
    const notes = []
    // From three servers, and the cache could have it all.
    notes.push(await big('of answers', 15, 50, (i) => `${p.site(`w${i % 3}`)}/big?mb=50&keep=max-age=1000&${i}`))
    // The same one over and over, which is there already: once as it is, and once to be asked about.
    await a.get(`${p.site()}/big?mb=40&keep=max-age=1000`, whole)
    notes.push(await big('of one copy', 20, 40, () => `${p.site()}/big?mb=40&keep=max-age=1000`))
    await a.get(`${p.site()}/still`, whole)
    notes.push(await big('of an old copy', 35, 20, () => `${p.site()}/still`))
    // And what is long only when it is unpacked.
    const from = used(p.net)
    const packed = Promise.all(Array.from({ length: 30 }, (_, i) => a.get(`${p.site()}/bomb?${i}`, whole)))
    const little = await most(packed)
    const worked = used(p.net) - from
    same('what is packed', (await packed).map((r) => r.failed ?? r.head.status), Array(30).fill(200))
    holds(`what is packed costs ${little} MB and ${worked} ms`, little < 400 && worked < 500)
    p.note = `${notes.join(', ')}, and ${worked} ms for 1800 MB that come packed`
  },

  // However an answer is packed, a page has what was meant: as it comes or whole, from the server or from the cache.
  async packed(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/packed?as=gzip&kind=html`), b = await p.tab(`${p.site()}/page`)
    const size = long().length
    for (const as of Object.keys(packers)) {
      for (const t of [a, b]) {
        const url = `/packed?as=${as}&kept=1`
        const got = await t.run(`const all = await text('${url}')
          const xhr = new XMLHttpRequest()
          xhr.open('GET', '${url}&xhr')
          await new Promise((r) => { xhr.onloadend = r; xhr.send() })
          const script = document.createElement('script')
          script.src = '${url}&kind=javascript'
          await new Promise((r, no) => { script.onload = r; script.onerror = no; document.head.append(script) })
          return [all.length, all.slice(-37), xhr.responseText === all, said, await text(script.src)]`)
        // The last one is what came for a script, which may be packed in ways that a page doesn't ask for with `fetch`.
        same(as, got, [size, '19999 a line that is like the others \u00e9\n'.slice(-37), true, `${as} \u00e9`,
          `var said = '${as} \u00e9'`])
      }
      const count = asked.filter((x) => x.startsWith(`GET ${p.host()}/packed?as=${as}&kept=1`)).length
      same(`how often ${as} was asked for`, count, 3)
      const torn = await a.run(`return text('/packed?as=${as}&torn=1').catch((e) => e.name)`)
      same(`${as} that is broken`, torn, 'TypeError')
    }
    same('the page goes on', await a.run("return text('/small?on')"), 'small ?on')
  },

  // No page can take all connections, neither those to one server nor those there are in all.
  async share(p) {
    await p.start()
    const a = await p.raw(), b = await p.raw(), referrer = `${p.site()}/page`
    for (const r of [a, b]) await r.visit(referrer)
    const six = Array.from({ length: 8 }, () => a.get(`${p.site()}/slow?six`, { referrer }))
    await until('as many as one page may have', () => waiting.get('?six')?.length === 6)
    const beside = await soon('beside six to the same server', b.get(`${p.site()}/small`, { referrer }))
    same('another page', beside.failed ?? beside.text, 'small ')
    same('a page has six', waiting.get('?six').length, 6)
    await release('?six')
    await until('the rest', () => waiting.get('?six')?.length === 2)
    await release('?six')
    same('all of them', (await Promise.all(six)).map((r) => r.failed ?? r.text), Array(8).fill('slow '))
    // And now to so many servers that it would have all there are.
    const open = { mode: 'Cors', credentials: 'Omit', referrer }
    const many = Array.from({ length: 600 }, (_, i) => a.get(`${p.site(`n${i % 100}`)}/slow?many`, open))
    await until('hundreds', () => waiting.get('?many')?.length >= 500)
    await sleep(300)
    const most = waiting.get('?many').length
    holds(`${most} are less than all`, most < 600)
    const other = await soon('beside hundreds', b.visit(`${p.site('b')}/small`))
    same('another page beside hundreds', other.failed ?? other.text, 'small ')
    for (let n = 0; n < 600;) n += await release('?many')
    same('none was forgotten', (await Promise.all(many)).filter((r) => r.text !== 'slow '), [])
  },

  // One request can't keep everybody waiting, however much it says, nor can many.
  async wordy(p) {
    await p.start()
    const a = await p.raw(), b = await p.raw(), referrer = `${p.site()}/page`
    for (const r of [a, b]) await r.visit(referrer)
    const took = []
    let over = false
    const beside = (async () => {
      while (!over) {
        const t = performance.now()
        await b.visit(`${p.site('b')}/small`)
        took.push(performance.now() - t)
        await sleep(5)
      }
    })()
    const headers = (n) => Array.from({ length: n }, (_, i) => ({ name: `x${i}`, value: '1' }))
    const from = os.platform() === 'linux' && used(p.net)
    const some = await a.get(`${p.site()}/small?some`, { referrer, headers: headers(300) })
    same('with 300 headers', some.failed ?? some.text, 'small ?some')
    const lots = await a.get(`${p.site()}/small?lots`, { referrer, headers: headers(20000) })
    same('with 20000', lots.failed?.kind, 'TooLarge')
    const wide = await a.get(`${p.site()}/small?wide`,
      { referrer, headers: [{ name: 'x', value: 'y'.repeat(300000) }] })
    same('with a long one', wide.failed?.kind, 'TooLarge')
    const many = await Promise.all(Array.from({ length: 3000 }, (_, i) => a.get(`${p.site()}/file.js?${i}`,
      { referrer, cache: 'OnlyIfCached' })))
    same('many at once', [...new Set(many.map((r) => r.failed?.kind))], ['NotFound'])
    over = true
    await beside
    if (os.platform() === 'linux') {
      const worked = used(p.net) - from
      holds(`it worked for ${worked} ms`, worked < 1500)
    }
    p.note = `beside it another page had its answer after ${middle(took).toFixed(1)} ms, ${Math.max(...took).toFixed(0)} `
      + 'ms at most'
  },

  // Who hangs up at once is asked again, but not without a pause.
  async rude(p) {
    await p.start()
    const a = await p.tab(`${p.site()}/page`)
    await p.kill()
    fs.rmSync(p.sock, { force: true })
    let came = 0
    const rude = net.createServer((c) => { came++; c.on('error', () => {}).on('data', () => c.destroy()) })
    await new Promise((r) => rude.listen(p.sock, r))
    await sleep(2000)
    await new Promise((r) => { rude.close(r) })
    holds(`it came ${came} times in 2 s`, came > 2 && came < 30)
    await p.start()
    same('and it finds the next one', await a.run("return text('/who')"), '')
  },

  // What couldn't be read at the start can't be forgotten either, and nobody is told that it was.
  async unread(p) {
    if (process.getuid() === 0) return 'skipped: nothing is closed to root'
    await p.start()
    await (await p.raw()).visit(`${p.site()}/in`)
    await p.stop()
    fs.chmodSync(p.cookies, 0)
    await p.start()
    const w = await p.raw({ v: 1, role: 'window' })
    same('all of it', await w.forget(''), { ok: false })
    same('one site', await w.forget(p.host()), { ok: false })
    await p.stop()
    fs.chmodSync(p.cookies, 0o600)
    await p.start()
    same('it is as it was', (await (await p.raw()).visit(`${p.site()}/who`)).text, 'sid=secret; strict=yes; name=Ada')
  },

  // Who moves to another network is told of other name servers, and `lood-net` is still the same. It needs a network
  // and an /etc of its own, where these checks run once more.
  async names(p) {
    if (!process.env.LOOD_CHECKS_ETC) {
      if (os.platform() !== 'linux') return 'skipped: not Linux'
      const etc = path.join(p.dir, 'etc')
      fs.mkdirSync(etc)
      const inside = program('unshare', ['-rmn', 'sh', '-c',
        'ip link set lo up && mount --bind "$0" /etc && echo ready >&2 && exec "$@" >&2', etc, process.execPath,
        fileURLToPath(import.meta.url), '--net', opt.net, '--page', opt.page, 'names'], { LOOD_CHECKS_ETC: etc })
      const how = await inside.ended
      if (!inside.said.startsWith('ready')) return `skipped: ${inside.said.trim()}`
      if (how !== 0) throw new Error(inside.said.replace('ready', '').trim())
      return
    }
    // It knows these names, and no other.
    const server = (address, names) => new Promise((ok) => {
      const s = dgram.createSocket('udp4'), heard = []
      s.on('message', (m, from) => {
        let at = 12
        const name = []
        while (m[at]) { name.push(m.toString('latin1', at + 1, at + 1 + m[at])); at += 1 + m[at] }
        const asks = m.subarray(12, at + 5), a = m.readUInt16BE(at + 1) === 1, known = names.includes(name.join('.'))
        heard.push(name.join('.'))
        const head = Buffer.from([m[0], m[1], 0x81, known ? 0x80 : 0x83, 0, 1, 0, known && a ? 1 : 0, 0, 0, 0, 0])
        const body = known && a ? [0xc0, 12, 0, 1, 0, 1, 0, 0, 1, 44, 0, 4, 127, 0, 0, 1] : []
        s.send(Buffer.concat([head, asks, Buffer.from(body)]), from.port, from.address)
      }).bind(53, address, () => ok({ heard, close: () => s.close() }))
    })
    const write = (file, text) => {
      fs.writeFileSync(path.join('/etc', `${file}.new`), text)
      fs.renameSync(path.join('/etc', `${file}.new`), path.join('/etc', file))
    }
    write('resolv.conf', 'nameserver 127.0.0.11\n')
    const first = await server('127.0.0.11', ['one.test'])
    await p.start()
    const a = await p.raw()
    const see = async (name) => {
      const r = await a.visit(`http://${name}:${httpPort()}/small`)
      return r.failed?.kind ?? r.text
    }
    same('a name', await see('one.test'), 'small ')
    same('one nobody knows', await see('two.test'), 'Dns')
    const second = await server('127.0.0.22', ['one.test', 'two.test'])
    first.close()
    write('resolv.conf', 'nameserver 127.0.0.22\n')
    same('what the next one knows', await see('two.test'), 'small ')
    same('what both know', await see('one.test'), 'small ')
    holds('is asked for again', second.heard.includes('one.test'))
    same('one that isn\'t there', await see('three.test'), 'Dns')
    write('hosts', '127.0.0.1 three.test\n')
    same('one that somebody wrote down', await see('three.test'), 'small ')
    second.close()
  },

  // Over HTTP/2 all pages share one connection to a server, and that can't wait for one of them. Needs a certificate
  // that `lood-net` trusts, and so a list of its own in place of the system's.
  async together(p) {
    const list = trusted()
    if (!list) return 'skipped: no list of certificates to put another in place of'
    const mine = certificate(p.dir, 'checks')
      && certificate(p.dir, p.host(), ...signed(p.dir, 'checks'), ...host(p.host()))
    if (!mine) return 'skipped: openssl makes no certificates'
    let lines = 0
    const held = []
    const there = await secure(p.dir, p.host(), (req, res) => {
      if (req.url.startsWith('/big')) pour(res, 50 * 16)
      else if (req.url.startsWith('/hold')) held.push(res)
      else res.end('small')
    })
    there.on('session', () => lines++)
    const site = `https://${p.host()}:${there.address().port}`
    try {
      const no = await p.within('mount --bind "$0" "$1" && shift', [path.join(p.dir, 'checks.crt'),
        fs.realpathSync(list)], p.args())
      if (no) return no
      const a = await p.raw(), b = await p.raw()
      const way = await b.visit(`${site}/small`)
      same('over HTTP/2', way.failed ?? way.head.protocol, 'h2')
      const many = () => {
        const all = Array.from({ length: 3 }, () => a.get(`${site}/big`, { dest: 'Document' }))
        a.conn.pause()
        return all
      }
      // Alone on it, the page has its servers wait.
      const first = many()
      await sleep(1500)
      holds(`it uses ${Math.round(memory(p.net))} MB`, memory(p.net) < 200)
      a.conn.resume()
      same('all of it', (await Promise.all(first)).map((r) => r.failed ?? r.bytes), Array(3).fill(50 * 1048576))
      // With another one beside it that isn't possible.
      const second = many()
      await sleep(1500)
      const began = performance.now()
      same('another page', (await b.visit(`${site}/small`)).text, 'small')
      const took = (performance.now() - began).toFixed(1)
      p.note = `beside a page that didn't read, another had its answer over the same connection after ${took} ms`
      a.conn.resume()
      same('what became of it', (await Promise.all(second)).map((r) => r.failed?.kind), Array(3).fill('Aborted'))
      same('it says so', p.net.said.match(/doesn't read what it asked for/g)?.length, 1)
      same('the page can go on', (await a.visit(`${site}/small`)).text, 'small')
      same('one connection', lines, 1)
      // Nor can one page have all that fits on the connection.
      const hold = Array.from({ length: 150 }, () => a.get(`${site}/hold`, { dest: 'Document' }))
      await until('a hundred', () => held.length >= 100)
      const other = await soon('beside a hundred', b.visit(`${site}/small`))
      same('another page beside a hundred', other.failed ?? other.text, 'small')
      for (let n = 0; n < 150; await sleep(20)) for (const res of held.splice(0)) { n++; res.end('held') }
      same('none was forgotten', (await Promise.all(hold)).filter((r) => r.text !== 'held'), [])
    } finally { there.close() }
  },

  // A server that forgets a certificate between its own and the root says where it is. That it was fetched isn't
  // forgotten with what sites know of somebody.
  async between(p) {
    const list = trusted()
    if (!list) return 'skipped: no list of certificates to put another in place of'
    const from = ['-addext', `authorityInfoAccess=caIssuers;URI:${p.site()}/file?${p.name}`]
    const mine = certificate(p.dir, 'checks')
      && certificate(p.dir, 'between', ...signed(p.dir, 'checks'), '-addext', 'basicConstraints=critical,CA:TRUE')
      && certificate(p.dir, p.host(), ...signed(p.dir, 'between'), ...host(p.host()), ...from)
    if (!mine) return 'skipped: openssl makes no certificates'
    files.set(`?${p.name}`,
      spawnSync('openssl', ['x509', '-in', path.join(p.dir, 'between.crt'), '-outform', 'der']).stdout)
    const there = await secure(p.dir, p.host(), (req, res) => res.end('small'))
    try {
      const no = await p.within('mount --bind "$0" "$1" && shift', [path.join(p.dir, 'checks.crt'),
        fs.realpathSync(list)], p.args())
      if (no) return no
      const a = await p.raw(), w = await p.raw({ v: 1, role: 'window' })
      for (const when of ['at first', 'after all was forgotten']) {
        const got = await a.visit(`https://${p.host()}:${there.address().port}/`)
        same(when, got.failed ?? got.text, 'small')
        same('forgotten', await w.forget(''), { ok: true })
      }
      same('fetched once', asked.filter((x) => x === `GET ${p.host()}/file?${p.name}`).length, 1)
    } finally { there.close() }
  },

  // What a page asked for ends with the page, and nobody who comes after it hears of it.
  async gone(p) {
    await p.start()
    const a = await p.raw()
    await a.visit(`${p.site()}/page`)
    for (let i = 0; i < 3; i++) a.get(`${p.site()}/slow?gone${i}`, { id: 50 + i, referrer: `${p.site()}/page` })
    a.say(KIND.wsOpen, 60, { url: `${p.site().replace('http', 'ws')}/ws-gone`, protocols: [], origin: p.site() })
    await until('all to be asked for', () => [0, 1, 2].every((i) => waiting.has(`?gone${i}`))
      && asked.some((x) => x.startsWith(`WS ${p.host()}/ws-gone`)))
    a.close()
    const b = await p.raw()
    const mine = b.get(`${p.site()}/slow?mine`, { id: 50 })
    const gone = ['/slow?gone0', '/slow?gone1', '/slow?gone2', '/ws-gone'].map((x) => `GONE ${p.host()}${x}`)
    await until('their servers to hear of it', () => gone.every((x) => asked.includes(x)))
    same('nothing for the next one', b.heard, [])
    await release('?mine')
    same('but its own', (await mine).text, 'slow ')
  },

  // Every page is a connection, and so is every server. A Mac lets a program have 256 files open if it says nothing.
  async many(p) {
    p.net = program('sh', ['-c', 'ulimit -Sn 64 && exec "$0" "$@"', opt.net, ...p.args()])
    await p.listens()
    const all = await Promise.all(Array.from({ length: 100 }, () => p.raw()))
    const got = await Promise.all(all.map((a) => a.visit(`${p.site()}/small`)))
    same('what they got', [...new Set(got.map((x) => x.failed?.kind ?? x.text))], ['small '])
  },

  // A disk that takes no more costs only what would be kept. Needs a small disk, which only Linux gives everybody.
  async full(p) {
    if (os.platform() !== 'linux') return 'skipped: not Linux'
    // Whoever started it may have gone, and then nobody reads what it says.
    for (const heard of [true, false]) {
      const disk = path.join(p.dir, `disk-${heard}`)
      fs.mkdirSync(disk)
      const no = await p.within('mount -t tmpfs -o size=64k none "$0"', [disk],
        ['--socket', p.sock, '--profile', path.join(disk, 'p')])
      if (no) return no
      if (!heard) p.net.stderr.destroy()
      const a = await p.raw()
      for (let i = 0; i < 40; i++) await a.visit(`${p.site()}/set?c=c%3D${i}-${'x'.repeat(3000)}`)
      same('the last one is in memory', (await a.cookie(`${p.site()}/`)).slice(0, 5), 'c=39-')
      if (heard) same('it says so once', p.net.said.match(/No space left/g)?.length, 1)
      same('and ends well', await p.stop(), 0)
    }
  },

  // `lood-net` may be silent for a while: it has something large of another page to do, or the whole machine stands
  // still. A script that got nothing then would begin anew for a stranger, and that would count in every tab.
  async frozen(p) {
    await p.start()
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => p.tab(`${p.site()}/page`)))
    await a.run("document.cookie = 'sid=real'; localStorage.token = 'real'; await text('/small')")
    p.net.kill('SIGSTOP')
    const began = performance.now()
    const looks = Promise.all([
      b.run("const sid = document.cookie; if (!sid) document.cookie = 'sid=guest'; return sid"),
      c.run("const { token } = localStorage; localStorage.token ??= 'guest'; return token ?? null")])
    await sleep(3000)
    p.net.kill('SIGCONT')
    same('what scripts saw', await looks, ['sid=real', 'real'])
    holds('they had to wait for it', performance.now() - began > 2900)
    await Promise.all([b, c].map((t) => t.run("await text('/small')")))
    same('what is there then', await a.run('return [document.cookie, localStorage.token]'), ['sid=real', 'real'])
  },

  // The time a script waits isn't its own: it still gets to its end, or the page would stay half built. And it doesn't
  // wait again and again for who doesn't answer, nor long where it only sets something.
  async resumed(p) {
    await p.start()
    const tabs = await Promise.all([1, 2, 3, 4].map(() => p.tab(`${p.site()}/page`)))
    await tabs[0].run("document.cookie = 'sid=real'; localStorage.token = 'real'; await text('/small')")
    const work = "for (const t = performance.now(); performance.now() - t < 1500;) document.createElement('p')"
    const all = async (silence, codes) => {
      p.net.kill('SIGSTOP')
      const ends = Promise.all(codes.map((code, i) => tabs[i + 1].run(code)))
      await sleep(silence)
      p.net.kill('SIGCONT')
      return ends
    }
    const timed = (code) => `const t = performance.now(); ${code}; const ms = performance.now() - t; ${work}; return ms`
    const [cookie, token, set] = await all(4200, [`const c = document.cookie; ${work}; return c`,
      `const { token } = localStorage; ${work}; return token ?? null`, timed("document.cookie = 'seen=1'")])
    same('what scripts saw that went on then', [cookie.replace('; seen=1', ''), token], ['sid=real', 'real'])
    holds(`setting a cookie took ${set.toFixed(0)} ms`, set < 4000)
    const [stood, both] = await all(7500, [
      timed("cookieStore.set('a', 'b'); for (let i = 0; i < 1000; i++) document.cookie"),
      "const c = document.cookie; await new Promise((r) => setTimeout(r)); return [c, document.cookie]"])
    holds(`looking a thousand times took ${stood.toFixed(0)} ms`, stood > 4900 && stood < 7400)
    same('what two scripts saw, one after the other', both.map((c) => c.includes('sid=real')), [false, true])
    const then = await tabs[1].run('return document.cookie')
    same('what is there then', then.split('; ').sort(), ['a=b', 'seen=1', 'sid=real'])
    p.note = `${set.toFixed(0)} ms for setting one, ${stood.toFixed(0)} ms for a thousand looks`
  },

  // It has died and nobody comes. A page waits for a while again and again, then it goes on without, whatever it wants.
  async absent(p) {
    await p.start()
    const wants = ["document.cookie = 'visit=1'", "document.cookie = 'test=1'; document.cookie"]
    const tabs = await Promise.all(wants.map(() => p.tab(`${p.site()}/page`)))
    await tabs[0].run("document.cookie = 'sid=real'; await text('/small')")
    await p.kill()
    await Promise.all(wants.map((code, i) => tabs[i].run(`const from = performance.now(); window.waits = []
      setInterval(() => {
        const t = performance.now(); ${code}; const ms = performance.now() - t
        if (ms > 500) waits.push([t - from, ms])
      }, 100)`)))
    await sleep(21000)
    await p.start()
    await sleep(1500) // Until the pages have found it.
    const stood = []
    for (const [i, t] of tabs.entries()) {
      const [waits, cookie] = await t.run('return [waits, document.cookie]')
      stood.push(waits.reduce((sum, [, ms]) => sum + ms, 0))
      const end = Math.max(...waits.map(([at, ms]) => at + ms))
      holds(`${wants[i]}: it stood still for ${stood[i].toFixed(0)} ms, until ${end.toFixed(0)}`, stood[i] > 9000 && end < 18500)
      holds(`what is there then: ${cookie}`, cookie.includes('sid=real'))
    }
    p.note = `the pages stood still for ${stood.map((ms) => (ms / 1000).toFixed(1)).join(' and ')} of 21 s`
  },

  // When it dies while a script waits for its cookies, the next one answers.
  async reread(p) {
    await p.start()
    const t = await p.tab(`${p.site()}/page`)
    await t.run("document.cookie = 'sid=real'; await text('/small')")
    await t.run(`window.seen = {}; window.goes = true
      const look = () => {
        for (let i = 0; i < 200; i++) { const c = document.cookie; seen[c] = (seen[c] ?? 0) + 1 }
        if (goes) setTimeout(look)
      }
      look()`)
    for (let i = 0; i < 5; i++) {
      await sleep(1100)
      await p.kill()
      await p.start()
    }
    await sleep(300)
    const seen = await t.run('goes = false; return seen')
    same('all that the script ever saw', Object.keys(seen), ['sid=real'])
    p.note = `${seen['sid=real']} looks`
  },

  // A profile that can only be read is one all the same: who is in it stays signed in. What changes is in memory.
  async unwritable(p) {
    const signedIn = 'sid=secret; strict=yes; name=Ada'
    const has = async (r) => [(await r.visit(`${p.site()}/who`)).text,
      (await r.store('Ask', p.site(), [], { url: 'me' })).ops.map(([k, , v]) => [k, v])]
    await p.start()
    const a = await p.raw()
    await a.visit(`${p.site()}/in`)
    await a.store('Ask', p.site(), [], { url: 'me' })
    await a.store('Wrote', p.site(), [['token', 'T1']], { n: 1 })
    await p.stop()
    if (process.getuid()) {
      const lock = path.join(p.profile, 'lock')
      fs.chmodSync(lock, 0o400)
      await p.start()
      same('with a lock that can only be read', await has(await p.raw()), [signedIn, [['token', 'T1']]])
      const late = program(opt.net, p.args())
      same('who comes second leaves', [await late.ended, late.said], [3, ''])
      await p.stop()
    }
    if (os.platform() !== 'linux') return
    const no = await p.within('mount --bind "$0" "$0" && mount -o remount,ro,bind "$0"', [p.profile], p.args())
    if (no) return no
    const b = await p.raw(), w = await p.raw({ v: 1, role: 'window' })
    same('on a disk that can only be read', await has(b), [signedIn, [['token', 'T1']]])
    same('what is new', await b.cookie(`${p.site()}/`, 'new=1; path=/'), 'name=Ada; new=1')
    same('it has the lock', await program(opt.net, p.args()).ended, 3)
    same('signing out', await w.forget(p.host()), { ok: false })
    same('is for now', (await b.visit(`${p.site()}/who`)).text, '')
    same('and ends well', await p.stop(), 0)
    await p.start()
    same('all is as it was', await has(await p.raw()), [signedIn, [['token', 'T1']]])
  },

  // What a page sends a server that doesn't read waits in `lood-net`. A page can't know how much that is, so it is
  // allowed a lot, but not without an end. And what the server has read doesn't stay.
  async heaped(p) {
    await p.start()
    let server, got = 0, enough = 0
    const there = net.createServer((c) => {
      c.on('error', () => {}).once('data', (d) => {
        const key = /sec-websocket-key: (.*)\r/i.exec(d.toString('latin1'))[1] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
        c.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${createHash('sha1').update(key).digest('base64')}`, '', ''].join('\r\n'))
        c.on('data', (part) => { got += part.length; if (got >= enough) c.pause() })
        c.pause()
        server = c
      })
    })
    await new Promise((r) => there.listen(0, '127.0.0.1', r))
    const a = await p.raw(), mb = 1e6
    await a.visit(`${p.site()}/page`)
    const open = async (id) => {
      a.say(KIND.wsOpen, id, { url: `ws://${p.host()}:${there.address().port}/`, protocols: [], origin: p.site(),
        top: `${p.site()}/page`, above: [] })
      await until('the socket to open', () => a.heard.find((f) => f.id === id))
    }
    // All of it has been taken in when what was said after it is answered.
    const send = async (id, n) => {
      const one = Buffer.alloc(14 + mb, 7) // A whole frame, so that nobody has to copy it each time.
      one.writeUInt32LE(1 + mb, 0)
      one[4] = KIND.wsSend
      one.writeBigUInt64LE(BigInt(id), 5)
      one[13] = 0 // No text.
      for (let i = 0; i < n; i++) a.conn.write(one)
      await a.cookie(p.site())
    }
    const read = async (n) => {
      enough = got + n * mb
      server.resume()
      await until('the server to read', () => got >= enough)
    }
    const over = (id) => a.heard.filter((f) => f.id === id).length > 1
    const size = () => (os.platform() === 'linux' ? memory(p.net) : 0)
    const empty = size()
    await open(900)
    await send(900, 240)
    holds('240 MB may wait', !over(900))
    const most = size() - empty
    await read(200)
    for (let i = 0; i < 6; i++) { await send(900, 50); await read(50) }
    holds('nothing ended', !over(900))
    const behind = size() - empty
    holds(`${behind.toFixed(0)} MB are in memory for 40 that wait`, behind < 300)
    await open(901)
    await send(901, 300)
    await until('the page to hear that it is over', () => over(901))
    await sleep(300)
    const then = size() - empty
    holds(`${then.toFixed(0)} MB are still there`, then < behind + 50)
    same('others are answered', (await a.get(`${p.site()}/who`, { referrer: `${p.site()}/page` })).head.status, 200)
    there.close()
    p.note = `${most.toFixed(0)} MB for 240 that wait, ${behind.toFixed(0)} after 300 more with 40 to 90 waiting, `
      + `${then.toFixed(0)} after the other one`
  },
}

// Of two with one name only the last would be in there, and nobody would miss the other.
const written = [...fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').matchAll(/^ {2}async (\w+)\(p\) \{$/gm)]
for (const [i, [, n]] of written.entries()) {
  if (written.findIndex((m) => m[1] === n) !== i) stop(`two checks are called ${n}`)
}
for (const n of names) if (!checks[n]) stop(`no check is called ${n}. There are: ${Object.keys(checks).join(' ')}`)

async function play(name) {
  const place = new Place(name), began = performance.now()
  const took = () => `${((performance.now() - began) / 1000).toFixed(1)} s`
  try {
    const late = new Promise((_, no) => setTimeout(() => no(new Error('it never came to an end')), 240_000).unref())
    const skipped = await Promise.race([checks[name](place), late])
    const note = skipped || place.note
    console.log(`${skipped ? 'skip' : 'ok  '} ${name}, ${took()}${note ? `: ${note}` : ''}`)
    return true
  } catch (e) {
    console.log(`FAIL ${name}, ${took()}: ${e.message}`)
    if (place.net?.said) console.log(`     lood-net said: ${place.net.said.trim()}`)
    for (const t of place.tabs) if (t.page?.said) console.log(`     a page said: ${t.page.said.trim()}`)
    return false
  } finally { await place.end() }
}

// Opens a tab, then the page with 60 files in it. Answers how long it took from nothing to a picture, from asking for
// the page to its first picture, and until all was there.
async function time(p, way, uses, round) {
  const t = new Tab(p, { net: uses, size: [1280, 800] })
  p.tabs.push(t)
  await t.open(`${p.site(way)}/page`)
  await until('a picture', () => t.pictures)
  const start = t.first - t.began
  await t.open(`${p.site(way)}/many?${round}`)
  await t.title((x) => x.startsWith('loaded'), 'all files')
  const loaded = performance.now() - t.asked
  await until('a picture', () => t.pictures)
  t.close()
  return [start, t.first - t.asked, loaded]
}
async function times(n) {
  const p = new Place('times'), got = { with: [], without: [] }
  await p.start()
  const ways = [['with', undefined], ['without', '']]
  for (let i = 0; i < n + 1; i++) {
    // Both at the same moment, so that they have the same machine. Each is the first to start every other time.
    const turn = i % 2 ? ways : [...ways].reverse()
    const both = await Promise.all(turn.map(([way, uses]) => time(p, way, uses, i)))
    // The first round brings both programs into memory.
    if (i) turn.forEach(([way], k) => got[way].push(both[k]))
  }
  const whats = ['a new tab, from nothing to its first picture', '60 files, first picture', '60 files, all loaded']
  whats.forEach((what, k) => {
    const [a, b] = ways.map(([way]) => got[way].map((x) => x[k]))
    // What else the machine does makes single ones slow. The fastest quarter has least of that.
    const at = (q) => {
      const [x, y] = [a, b].map((all) => middle(all, q))
      return `${x.toFixed(1)} ms with lood-net, ${y.toFixed(1)} ms without (${((x / y - 1) * 100).toFixed(0)}%)`
    }
    console.log(`${what}: ${at(1 / 2)}; the fastest quarter within ${at(1 / 4)}`)
  })
  await p.end()
}

// What scripts do with localStorage, in this page program and in an older one at the same moment.
async function stores(n) {
  const p = new Place('stores')
  await p.start()
  const loops = {
    '10,000 writes to one key': "for (let i = 0; i < 10000; i++) localStorage.setItem('k', v + i)",
    '10,000 writes to 100 keys': "for (let i = 0; i < 10000; i++) localStorage.setItem('k' + i % 100, v + i)",
    '10,000 writes to as many keys': "for (let i = 0; i < 10000; i++) localStorage.setItem('k' + i, v + i)",
    '100 writes of 50 kB':
      "const w = v.repeat(1000); for (let i = 0; i < 100; i++) localStorage.setItem('k' + i % 10, w + i)",
    '100,000 reads': "for (let i = 0; i < 100000; i++) s += localStorage.getItem('k' + i % 10)?.length ?? 0",
  }
  // `task` comes when the page is done with what the script left to do. All of this is in the page before: what it is
  // told to run is in its address, and each write has that with it.
  const prepare = (what) => `window.task = () => new Promise((r) => { const c = new MessageChannel()
    c.port1.onmessage = r; c.port2.postMessage(0) })
    window.timed = async () => { const v = 'x'.repeat(50); let s = 0; await task(); const t = performance.now()
      ${what}; const u = performance.now(); await task(); return [u - t, performance.now() - t] }
    window.clean = () => { localStorage.clear(); for (let i = 0; i < 10; i++) localStorage['k' + i] = 'v' }`
  const tabs = await Promise.all([opt.page, opt.old].map((bin) => p.tab(`${p.site()}/page`, { bin })))
  for (const [what, code] of Object.entries(loops)) {
    const got = [[], []]
    await Promise.all(tabs.map((t) => t.run(prepare(code))))
    for (let i = 0; i < n + 2; i++) {
      await Promise.all(tabs.map((t) => t.run('clean()')))
      const both = await Promise.all(tabs.map((t) => t.run('return timed()')))
      // The first rounds warm both up.
      if (i > 1) both.forEach((x, k) => got[k].push(x))
    }
    for (const [k, part] of ['the loop', 'until the next task'].entries()) {
      const [a, b] = got.map((all) => middle(all.map((x) => x[k])))
      const more = ((a / b - 1) * 100).toFixed(0)
      console.log(`${what}, ${part}: ${a.toFixed(2)} ms, ${b.toFixed(2)} ms before (${more}%)`)
    }
  }
  // How long the first look takes, with a little in it and with a lot.
  for (const size of [100, 4_000_000]) {
    await tabs[0].run(`localStorage.clear(); localStorage.big = 'x'.repeat(${size} / 2); await text('/small')`)
    const got = []
    for (let i = 0; i < n; i++) {
      const t = await p.tab(`${p.site()}/page`)
      got.push(await t.run('const t = performance.now(); localStorage.length; return performance.now() - t'))
      t.close()
    }
    console.log(`the first look at ${size} bytes: ${middle(got).toFixed(2)} ms`)
  }
  await p.end()
}

server.keepAliveTimeout = 60000
server.listen(0, '127.0.0.1', async () => {
  if (opt.times) { await times(opt.times); process.exit(0) }
  if (opt.stores) { await stores(opt.stores); process.exit(0) }
  const todo = names.length ? names : Object.keys(checks)
  let fine = true
  const worker = async () => { while (todo.length) fine = await play(todo.shift()) && fine }
  await Promise.all(Array.from({ length: 5 }, worker))
  process.exit(fine ? 0 : 1)
})
