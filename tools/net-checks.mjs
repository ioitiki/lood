#!/usr/bin/env node
// Sees that `lood-net` keeps what pages are given, and keeps them apart: with real pages, and with one made up here
// that says what no page should.
//
//   node tools/net-checks.mjs [--net PATH] [--page PATH] [--times N] [NAME ...]
//
// --net      the program to check, out/lood-net if it isn't given
// --page     the page program, out/lood-page if it isn't given
// --times    instead of the checks: how long a page with 60 small files takes, and how long a tab takes to start, with
//            a `lood-net` and without one. N pairs, the two of each at the same moment; on a busy machine take 200
// NAME       only these checks
//
// Every check has folders, sites and a `lood-net` of its own, so several run at once. Exits with 1 when one fails.
import http from 'node:http'
import http2 from 'node:http2'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { frames, packed } from './page-wire.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const opt = { net: path.join(here, '../out/lood-net'), page: path.join(here, '../out/lood-page'), times: 0 }
const names = []
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a === '--net' || a === '--page') opt[a.slice(2)] = path.resolve(process.argv[++i] ?? '')
  else if (a === '--times') opt.times = Number(process.argv[++i])
  else if (a.startsWith('-')) stop(`unknown option ${a}`)
  else names.push(a)
}
for (const bin of [opt.net, opt.page]) {
  if (!fs.statSync(bin, { throwIfNoEntry: false })?.isFile()) stop(`there is no program ${bin}`)
}
function stop(why) { console.error(why); process.exit(2) }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// A machine that does much else needs its time. What goes well doesn't wait for it.
const PATIENCE = 20000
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
        'cache-control': 'no-store', 'access-control-allow-origin': '*' })
      return pour(res, blocks)
    }
    case '/small': return answer(`small ${url.search}`)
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
const release = async (query) => {
  const all = await until(`/slow${query} to be asked for`, () => waiting.get(query))
  waiting.delete(query)
  for (const go of all) go()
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
  async tab(url, o = {}) { const t = new Tab(this, o); this.tabs.push(t); await t.open(url); return t }
  raw(hello) { return Raw.open(this.sock, hello) }
  async end() {
    for (const t of this.tabs) t.close()
    if (this.net?.over === undefined) this.net?.kill('SIGKILL')
    await this.net?.ended
  }
}

// A real page, with us for its window.
class Tab {
  constructor(place, { net: uses = place.sock, size = [400, 300] } = {}) {
    this.place = place; this.state = {}; this.count = 0; this.pictures = 0; this.began = performance.now()
    const sock = path.join(place.dir, `t${place.tabs.length}`)
    this.up = new Promise((r) => {
      this.server = net.createServer((c) => {
        this.conn = c
        c.on('error', () => {})
        c.on('data', frames(5, (all) => {
          if (all[4] === 1) { const n = JSON.parse(all.subarray(5)); if (n.op === 'state') this.state = n }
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
        this.page = program(opt.page, args, { XDG_CACHE_HOME: path.join(place.dir, 'cache') })
      })
    })
  }
  send(cmd) { if (!this.conn.destroyed) this.conn.write(packed(cmd)) }
  async open(url) {
    await this.up
    this.url = url; this.asked = performance.now(); this.pictures = 0
    this.send({ op: 'go', url })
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
  close() { this.conn?.destroy(); this.server.close(); this.page?.kill('SIGKILL') }
}

// A page that isn't one: it says to `lood-net` whatever it likes.
const KIND = { hello: 0, start: 1, cancel: 2, cookie: 3, upload: 4, wsOpen: 5, wsSend: 6, wsClose: 7, head: 16,
  data: 17, part: 18, done: 19, failed: 20, cookies: 21, order: 64, obeyed: 65 }
class Raw {
  static async open(sock, hello = { v: 1, role: 'page' }) {
    const r = new Raw()
    r.id = 0
    r.open = new Map() // Who waits for an answer, by its number.
    r.heard = []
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
  // Ask for an address. Answers when it is all there: the head, the body, or how it failed. `each` hears every frame.
  get(url, more = {}, each = () => {}) {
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
      this.say(KIND.start, id, Buffer.concat([size, text]))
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
  async forget(site) { return JSON.parse(await this.one(KIND.order, { op: 'forget', site })) }
  close() { this.conn.destroy() }
}
const middle = (all, at = 1 / 2) => [...all].sort((a, b) => a - b)[Math.floor(all.length * at)]
const memory = (child) => +/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${child.pid}/status`, 'latin1'))[1] / 1024
// What a program has used of a processor, in ms.
const used = (child) => {
  const s = fs.readFileSync(`/proc/${child.pid}/stat`, 'latin1'), f = s.slice(s.lastIndexOf(')') + 2).split(' ')
  return (+f[11] + +f[12]) * 10
}
const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8)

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

  // Over HTTP/2 all pages share one connection to a server, and that can't wait for one of them. Needs a certificate
  // that `lood-net` trusts, and so a list of its own in place of the system's.
  async together(p) {
    const list = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem',
      '/etc/ssl/cert.pem'].find((f) => fs.existsSync(f))
    if (os.platform() !== 'linux' || !list) return 'skipped: no list of certificates to put another in place of'
    const [key, cert, rootKey, root] = ['key', 'cert', 'root-key', 'root'].map((f) => path.join(p.dir, f))
    const make = (name, key, cert, ...more) => spawnSync('openssl', ['req', '-x509', '-nodes', '-days', '2',
      '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-subj', `/CN=${name}`, '-keyout', key, '-out', cert,
      ...more]).status === 0
    const signed = ['-CA', root, '-CAkey', rootKey, '-addext', `subjectAltName=DNS:${p.host()}`,
      '-addext', 'basicConstraints=critical,CA:FALSE']
    if (!make('checks', rootKey, root) || !make(p.host(), key, cert, ...signed)) {
      return 'skipped: openssl makes no certificates'
    }
    let lines = 0
    const secure = http2.createSecureServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
      if (req.url.startsWith('/big')) pour(res, 50 * 16)
      else res.end('small')
    }).on('session', () => lines++).on('error', () => {})
    await new Promise((r) => secure.listen(0, '127.0.0.1', r))
    const site = `https://${p.host()}:${secure.address().port}`
    try {
      const no = await p.within('mount --bind "$0" "$1" && shift', [root, fs.realpathSync(list)], p.args())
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
    } finally { secure.close() }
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
}

for (const n of names) if (!checks[n]) stop(`no check is called ${n}. There are: ${Object.keys(checks).join(' ')}`)

async function play(name) {
  const place = new Place(name), began = performance.now()
  const took = () => `${((performance.now() - began) / 1000).toFixed(1)} s`
  try {
    const late = new Promise((_, no) => setTimeout(() => no(new Error('it never came to an end')), 120_000).unref())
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

server.keepAliveTimeout = 60000
server.listen(0, '127.0.0.1', async () => {
  if (opt.times) { await times(opt.times); process.exit(0) }
  const todo = names.length ? names : Object.keys(checks)
  let fine = true
  const worker = async () => { while (todo.length) fine = await play(todo.shift()) && fine }
  await Promise.all(Array.from({ length: 5 }, worker))
  process.exit(fine ? 0 : 1)
})
