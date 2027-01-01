#!/usr/bin/env node
// Opens the pages in tools/checks/ in a `lood-page` and sees that each does what it should.
//
//   node tools/page-checks.mjs [--bin PATH] [--against PATH] [--net PATH] [NAME ...]
//
// --bin       the program to check, out/lood-page if it isn't given
// --against   a second program: the pictures of both must be the same. Fonts differ from machine to machine, so
//             pictures are only ever compared between two programs on the same one, never with stored files.
// --net       a `lood-net`: the pages of the program to check go to the web through one, each through its own
// NAME        only these checks
//
// Exits with 1 when anything fails. What the probe said and the pictures of what failed are kept; the answer tells
// where.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pages = path.join(here, 'checks')

// name      what it is called on the command line and in the answer
// page      a file in tools/checks/, with a query if it wants one
// args      options for tools/page-probe.mjs
// host      the name of this machine the page is opened with, instead of 127.0.0.1
// steps     its steps, PORT being where this listens. They wait for what the page says (`until:`) and never for a time.
// expect    saw: everything the page has in its title at the end, see tools/checks/report.js
//           said: what the probe must have printed, in this order
//           colours: what the picture has at x,y. A photo's format may be off by a little.
//           limits: numbers the probe must have printed, in this order: `of` has the number in brackets, `least` and
//           `most` are a number or a function of what one whole picture cost in the middle, in ms
//           never: what the page must not have said
// timed     it is about time: it runs by itself when the others are done, a second time if nothing but `limits`,
//           `never` and `rate` failed, and pictures aren't compared on the way
// rate      `of` has a number in brackets that the probe prints: with --against it is at least `share` of the other
//           program's
// picture   whether --against compares the last picture
// known     why it is all right for now that what is expected doesn't come: it is told, and doesn't fail
const asked = (name, site, cookies, from) =>
  new RegExp(` done "[^"]*" "${name}=${site}, ${cookies}, ${from.replaceAll('.', '\\.')}"`)
// The page may ask for four tabs in a second.
const askedBy = (name, press) => ['wait:260', press, 'follow', `until:${name}=`, 'back', 'until:page=ready']
const checks = [
  {
    name: 'fields', page: 'fields.html', picture: true,
    steps: ['click:100,35', 'type:Hello lood', 'key:Backspace', 'click:100,85', 'type:12', 'key:ArrowUp',
      'click:40,135', 'type:03152026',
      'click:100,200', 'type:one', 'key:Enter', 'type:two', 'click:200,310', 'key:End', 'type: new'],
    expect: { saw: {
      text: 'Hello loo', 'text-changed': 'Hello loo', number: 13, 'number-changed': 13,
      date: '2026-03-15', 'date-changed': '2026-03-15',
      area: 'one/two', 'area-changed': 'one/two', edit: 'old new',
    } },
  },
  {
    name: 'choices', page: 'choices.html', picture: true,
    steps: ['click:30,30', 'click:60,60', 'click:70,100', 'click:110,100', 'click:100,145', 'pick:3',
      'until:menu=navy 1', 'click:100,145', 'pick:-1', 'click:120,200'],
    expect: { saw: { box: true, box2: false, radio: 'three', menu: 'navy 1', slide: 'middle' },
      said: [/choices .* red\\n-green\\n#Dark\\n blue\\n black/] },
  },
  {
    name: 'form-get', page: 'form.html?get', picture: false,
    steps: ['click:60,85', 'click:60,35', 'type:a b&c', 'key:Enter'],
    expect: { saw: { method: 'GET', query: '?hid=h%261&word=a+b%26c&on=on&by=button', body: '' },
      said: [/ say \{"text":"/] },
  },
  {
    name: 'form-post', page: 'form.html?post', picture: false,
    steps: ['click:60,35', 'type:a b&c', 'click:60,85'],
    expect: { saw: { method: 'POST', query: '', body: 'hid=h%261&word=a+b%26c&on=on&by=button' } },
  },
  {
    name: 'history', page: 'history.html', picture: true,
    steps: ['scroll:500', 'until:place=500', 'click:100,135', 'type:kept', 'until:word=kept', 'click:40,185',
      'until:next=first', 'back',
      'until:return=kept at 500', 'until:timer=goes on', 'forward', 'until:next=again', 'back'],
    expect: { saw: { kept: true, place: 500, return: 'kept at 500', timer: 'goes on', word: 'kept' } },
  },
  {
    name: 'links', page: 'links.html', picture: true,
    steps: ['click:40,30', 'until:hash=#part at 1000', 'back', 'until:hash=none at 0', 'click:40,130',
      'until:address=/pushed?n=7', 'back',
      'until:state=null', 'forward', 'until:state={"n":7}', 'click:40,80'],
    expect: { saw: { address: '/pushed?n=7', hash: 'none at 0', page: 'ready', state: '{"n":7}' },
      said: [/ open \{"url":"http:[^"]*\/history-next.html",/] },
  },
  {
    // What the server heard of where we come from, and what the page that came knows of it.
    name: 'referrer', page: 'referrer.html', picture: false, steps: [],
    expect: { saw: {
      redirect: '/referrer.html /referrer.html', silent: 'none none', noreferrer: 'none none', twice: '/ /',
      refresh: 'none none', frame1: 'none none', frame2: '/ /', icon: 'none',
    } },
  },
  {
    // The same for a tab that a page asked for, and which cookies come along.
    name: 'asked', page: 'asked.html', host: 'a.localhost', picture: false,
    steps: ['go:http://b.localhost:PORT/asked?name=first', 'until:first=',
      'go:http://x.a.localhost:PORT/asked?name=second', 'until:second=',
      'go:http://a.localhost:PORT/asked.html', 'until:page=ready',
      ...askedBy('other', 'click:40,30'), ...askedBy('near', 'click:40,60'), ...askedBy('own', 'click:40,90'),
      ...askedBy('script', 'click:40,120'), ...askedBy('later', 'click:40,150'),
      ...askedBy('middle', 'click:40,180:1'), ...askedBy('ctrl', 'click:40,210:0:2'),
      ...askedBy('silent', 'click:40,240'), ...askedBy('open', 'click:40,270'), ...askedBy('hop', 'click:40,300'),
      ...askedBy('form', 'click:40,330'), ...askedBy('frame', 'click:340,30'), ...askedBy('box', 'click:340,90'),
      'wait:260', 'click:40,30', 'follow', 'until:other=', 'reload', 'until:other=none',
      'go:http://b.localhost:PORT/asked?name=typed', 'until:typed='],
    expect: { said: [
      asked('first', 'none', 'none', 'nowhere'),
      asked('second', 'none', 'none', 'nowhere'),
      asked('other', 'cross-site', 'lax', 'http://a.localhost/'),
      asked('near', 'same-site', 'lax strict', 'http://a.localhost/'),
      asked('own', 'same-origin', 'lax strict', 'http://a.localhost/asked.html'),
      asked('script', 'cross-site', 'lax', 'http://a.localhost/'),
      asked('later', 'cross-site', 'lax', 'http://a.localhost/'),
      asked('middle', 'cross-site', 'lax', 'http://a.localhost/'),
      asked('ctrl', 'cross-site', 'lax', 'http://a.localhost/'),
      asked('silent', 'cross-site', 'lax', 'nowhere'),
      asked('open', 'cross-site', 'lax', 'http://a.localhost/asked.html'),
      asked('hop', 'cross-site', 'lax', 'nowhere'),
      asked('form', 'cross-site', 'lax', 'http://a.localhost/'),
      asked('frame', 'cross-site', 'lax', 'http://b.localhost/'),
      asked('box', 'cross-site', 'lax', 'nowhere'),
      asked('other', 'none', 'lax strict', 'nowhere'),
      asked('typed', 'none', 'lax strict', 'nowhere'),
    ] },
  },
  {
    name: 'find', page: 'find.html', picture: true,
    steps: ['find:needle', 'find:needle', 'find:needle', 'until:far=true'],
    expect: { saw: { far: true, page: 'ready' }, said: [/ found \{"seq":3,"at":1\}/, / found \{"seq":3,"at":2\}/,
      / found \{"seq":3,"at":3\}/] },
  },
  {
    name: 'asks', page: 'asks.html', picture: false, args: ['--asks'],
    steps: ['click:60,35', 'answer:yes', 'answer:yes', 'answer:no', 'answer:=lood', 'answer:no'],
    expect: {
      saw: { alert: 'undefined', confirm: true, confirm2: false, page: 'ready', prompt: 'lood', prompt2: 'null' },
      said: [/ ask .*"alert"/, / ask .*"confirm"/, / ask .*Go on again\?/, / ask .*"prompt"/, / ask .*And now\?/],
    },
  },
  {
    name: 'shadow', page: 'shadow.html', picture: true, steps: [],
    expect: { saw: {
      host: '48,80,192 221,221,221', slotted: '208,48,48', unslotted: '0,0,0,0', part: '224,192,32',
      adopted: '48,160,64', inserted: '3px',
      late: '48,160,64', deleted: '208,48,48', closed: 'null 48,80,192',
    }, colours: { '300,30': '#d03030', '300,60': '#30a040', '620,170': '#3050c0', '300,170': '#d03030' } },
  },
  {
    name: 'queries', page: 'queries.html', picture: true,
    steps: ['until:container=48,160,64 | has=221,221,221 48,80,192 | media=208,48,48', 'click:30,30',
      'until:has=48,160,64', 'size:500x400', 'until:media=48,160,64', 'dark:1'],
    expect: {
      saw: { has: '48,160,64 48,80,192', container: '208,48,48', media: '48,160,64', body: '34,34,34', dark: true },
      colours: { '100,40': '#30a040', '200,40': '#3050c0', '100,100': '#d03030', '100,220': '#30a040',
        '400,300': '#222222' },
    },
  },
  {
    name: 'motion', page: 'motion.html', picture: true, steps: [],
    expect: {
      saw: { animation: '1 matrix(1, 0, 0, 1, 300, 0) rgb(48, 160, 64)', transition: '320px true', frames: '30 true',
        animate: 'matrix(1, 0, 0, 1, 300, 0)' },
      colours: { '360,40': '#30a040', '360,100': '#e0c020', '360,160': '#3050c0', '360,220': '#3050c0',
        '40,40': '#ffffff' },
    },
  },
  {
    name: 'scrolling', page: 'scrolling.html', picture: true,
    steps: ['move:100,100', 'wheel:3:50', 'until:list=150', 'move:360,100', 'wheel:1:130', 'until:snap=200',
      'move:700,500', 'wheel:4'],
    expect: {
      saw: { list: '150 sticky 20 page 0', snap: 200, page: '400 sticky 10' },
      colours: { '100,25': '#3050c0' },
    },
  },
  {
    name: 'frames', page: 'frames.html', picture: true,
    steps: ['until:srcdoc=hi', 'click:400,40', 'type:abc'],
    expect: {
      saw: { site: 'hello true', srcdoc: 'hi about:srcdoc', reach: 'inner', count: 2, typed: 'abc' },
      colours: { '300,100': '#30a040', '620,100': '#e0c020' },
    },
  },
  {
    name: 'images', page: 'images.html', picture: true, steps: [],
    expect: {
      saw: {
        sizes: 'png 64x48, jpg 64x48, webp 64x48, avif 64x48, gif 64x48, svg 64x48, gif 40x30',
        missing: 'error', photo: '1200x900', decoded: 13,
      },
      colours: {
        '30,30': '#d03030', '70,30': '#30a040', '30,60': '#3050c0', '70,60': '#e0c020', '110,30': '#d03030',
        '150,60': '#e0c020',
        '190,30': '#d03030', '230,60': '#e0c020', '270,30': '#d03030', '310,60': '#e0c020', '350,30': '#d03030',
        '390,60': '#e0c020',
        '430,30': '#d03030', '470,60': '#e0c020', '520,35': '#30a040',
        '30,105': '#dddddd', '30,130': '#d03030', '150,105': '#d03030', '270,130': '#dddddd', '300,160': '#d03030',
        '390,105': '#d03030',
        '36,236': '#d03030', '88,236': '#30a040', '140,236': '#1f3fdf', '180,226': '#30a040', '200,226': '#3050c0',
        '610,130': '#3050c0',
        // The photo, shown at a tenth and at a third of its size.
        '73,349': '#dc6545', '97,358': '#f08e85', '365,335': '#187e70', '370,496': '#e77b54',
      },
    },
  },
  {
    name: 'canvas', page: 'canvas.html', picture: true, steps: [],
    expect: {
      saw: { image: '208,48,48,255 224,192,32,255', mirror: '208,48,48,255', bitmap: '64x48 208,48,48,255',
        url: '200x150', blob: '200x150' },
      colours: { '180,130': '#d03030', '500,50': '#d03030', '60,220': '#d03030' },
    },
  },
  {
    name: 'font', page: 'font.html', picture: true, steps: [],
    expect: {
      saw: { woff2: 240, ttf: 240, made: 240, check: 'true false', late: 1 },
      colours: { '40,45': '#30a040', '160,45': '#ffffff', '40,105': '#3050c0', '40,165': '#d03030' },
    },
  },
  {
    name: 'network', page: 'network.html', picture: false,
    steps: ['until:sent=c1=v1', 'reload'],
    expect: { saw: {
      fetch: '200 GET ?a=1 fetch', post: 'POST {"a":[1,"é"]}', missing: 404, abort: 'AbortError',
      xhr: '200 PUT ?b=2 xhr text', stream: 'one two three',
      stored: '2 xx', cookie: 'c1=v1; c2=v2', sent: 'c1=v1; c2=v2',
    } },
  },
  {
    name: 'throws', page: 'throws.html', picture: true, steps: [],
    expect: { saw: { before: 'ran', caught: 'Uncaught Error: late line 12', refused: 'no', next: 'ran' },
      colours: { '100,40': '#30a040' } },
  },
  {
    name: 'wheel', page: 'wheel.html', picture: true,
    steps: ['wheel:10', 'until:place=1000', 'wheel:5:-100'],
    expect: { saw: { page: 'ready', place: 500, heard: true }, said: [/ wheel 100: n=10 .* now y=1000/,
      / wheel -100: n=5 .* now y=500/] },
  },
  {
    name: 'flood', page: 'wheel.html', picture: true,
    steps: ['flood:100'],
    expect: { saw: { page: 'ready', place: 2400, heard: true }, said: [/ flood: [1-9]\d* pictures/] },
  },
  {
    // The rows were painted ahead: pictures come although the page has no time.
    name: 'busy', page: 'wheel.html?busy', picture: true,
    steps: ['flood:100'],
    expect: { saw: { page: 'ready', place: 2400, heard: true }, said: [/ flood: .* [1-9]\d* painted ahead/] },
  },
  {
    // What a page shows by itself gives way to its scripts, and is back a second after they are done. It writes as much
    // as it gets to in its seconds, so no two pictures of it have to be the same.
    name: 'strained', page: 'busy.html', picture: false, args: ['--early'], timed: true,
    steps: ['until:stage=busy', 'pictures:stage=calm', 'until:stage=smooth', 'pictures:stage=over'],
    expect: { saw: { stage: 'over' }, limits: [
      { of: / pictures: .* = ([\d.]+)\/s,/, most: 10 },
      { of: / pictures: .* ([\d.]+)\/s without/, least: 50 },
    ] },
  },
  {
    // But nobody who does something waits for longer than the task of 30 ms that is on its way.
    name: 'answers', page: 'busy.html?busy=9', picture: false, args: ['--early'], timed: true,
    steps: ['until:stage=busy', 'tap:30,20:12', 'wait:1200', 'turn:12'],
    expect: { saw: { stage: 'over' }, limits: [
      { of: / tap: n=12 .* p90 ([\d.]+)/, most: (cost) => 30 + 2 * cost },
      { of: / turn 100: n=12 .* p90 ([\d.]+)/, most: (cost) => 30 + 2 * cost },
    ] },
  },
  {
    // While a long task holds the page the first step of the wheel can only be answered with rows that were painted
    // ahead. A page of which each picture is new has to have them all the same. Without them a step waits up to 270 ms,
    // but may be lucky: that there were none is told by the page itself.
    name: 'first-step', page: 'busy.html?busy=19,250,20,1', picture: false, args: ['--early'], timed: true,
    // Down, and up again once the page has been scrolled up.
    steps: ['until:stage=busy', ...Array(3).fill(['wait:2130', 'turn:1']).flat(), 'scroll:700', 'scroll:600',
      ...Array(3).fill(['wait:2130', 'turn:1:-100']).flat()],
    expect: { saw: { stage: 'over' },
      limits: [100, 100, 100, -100, -100, -100]
        .map((dy) => ({ of: RegExp(` turn ${dy}: n=1 min ([\\d.]+)`), most: 200 })),
      never: [/^ahead: nothing, no rows ahead/m] },
  },
  {
    // What a press sets going runs freely, also beside something that turns all the time. That is held back again
    // later. Held back it would be 10 pictures a second at most.
    name: 'set-going', page: 'busy.html?busy=11&slides&spins=0', picture: false, args: ['--early'], timed: true,
    steps: ['until:stage=turns', 'wait:1500', 'tap:30,20', 'wait:1200', 'count:2400', 'wait:2000', 'count:2400'],
    expect: { saw: { stage: 'over' }, limits: [
      { of: / count: .* = ([\d.]+)\/s,/, least: 13 },
      { of: / count: .* = ([\d.]+)\/s,/, most: 10 },
    ] },
  },
  {
    // A pointer that passes now and then doesn't let the page's own spinner go.
    name: 'passing', page: 'busy.html?busy=8&spins=2500', picture: false, args: ['--early'], timed: true,
    steps: ['until:stage=busy', 'wait:1200', 'move:600,300', 'until:stage=turns', 'move:620,300', 'wait:900',
      'count:1200', 'move:640,300', 'wait:900', 'count:1200'],
    expect: { saw: { stage: 'over' }, limits: Array(2).fill({ of: / count: .* = ([\d.]+)\/s,/, most: 10 }) },
  },
  {
    // What a script shows a moment after text was pasted or someone went back is an answer too.
    name: 'later', page: 'busy.html?busy=9&later', picture: false, timed: true,
    args: ['--early', '--size', '1920x1200'],
    steps: ['until:stage=busy', 'wait:1200', 'tap:30,20:10:paste', 'wait:1200', 'tap:30,20:10:back'],
    expect: { saw: { stage: 'over' }, limits: [
      { of: / paste: n=10 .* p50 ([\d.]+)/, most: (cost) => 60 + 2 * cost },
      { of: / back: n=10 .* p50 ([\d.]+)/, most: (cost) => 60 + 2 * cost },
    ] },
  },
  {
    // Numbers are the page's own: how many times a second something ran, or true when that is as it should be.
    name: 'timers', page: 'timers.html', picture: false, timed: true,
    steps: ['until:messages: ', 'title', 'click:60,40'],
    expect: { saw: { nested: true, first: true, promised: true, interval: true, message: true },
      rate: { of: / title "messages: (\d+)"/, share: 1 / 2 } },
  },
  {
    name: 'idle', page: 'idle.html', picture: false, timed: true, steps: [],
    expect: { saw: { loop: true, frames: true, hundred: true, timeout: true } },
  },
  {
    // What waits for idle time goes on between the frames, not once in a while.
    name: 'queue-frames', page: 'queue.html?frames', picture: false, timed: true,
    steps: ['until:callbacks: ', 'title', 'click:60,40'],
    expect: { saw: { queue: true }, rate: { of: / title "callbacks: (\d+)"/, share: 2 / 3 } },
  },
  {
    name: 'queue-interval', page: 'queue.html?interval', picture: false, timed: true,
    steps: ['until:callbacks: ', 'title', 'click:60,40'],
    expect: { saw: { queue: true }, rate: { of: / title "callbacks: (\d+)"/, share: 2 / 3 } },
  },
  // What takes all the idle time there is takes none of what moves: 50 pictures a second.
  {
    name: 'idle-style', page: 'idle-motion.html', picture: false, args: ['--early'], timed: true,
    steps: ['until:from=here on', 'count:5000'],
    expect: { saw: { from: 'here on', idle: true }, limits: [{ of: / count: .* ([\d.]+)\/s without/, least: 50 }] },
  },
  {
    name: 'idle-script', page: 'idle-motion.html?script', picture: false, args: ['--early'], timed: true,
    steps: ['until:from=here on', 'count:5000'],
    expect: { saw: { from: 'here on', idle: true }, limits: [{ of: / count: .* ([\d.]+)\/s without/, least: 50 }] },
  },
  {
    name: 'kill', page: 'wheel.html', picture: false,
    steps: ['kill'],
    expect: { said: [/ killed: socket closed true, exit SIGKILL/] },
  },
  {
    name: 'close', page: 'wheel.html', picture: false,
    steps: ['close'],
    expect: { said: [/ page exited .* after the socket closed \(code 0\)/] },
  },
]

const opt = { bin: path.join(here, '../out/lood-page'), against: '', net: '' }
const names = []
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a === '--bin' || a === '--against' || a === '--net') opt[a.slice(2)] = path.resolve(process.argv[++i] ?? '')
  else if (a.startsWith('-')) stop(`unknown option ${a}`)
  else names.push(a)
}
for (const n of names) {
  if (checks.some((c) => c.name === n)) continue
  stop(`no check is called ${n}. There are: ${checks.map((c) => c.name).join(' ')}`)
}
for (const bin of [opt.bin, opt.against, opt.net]) {
  if (bin && !fs.statSync(bin, { throwIfNoEntry: false })?.isFile()) stop(`there is no program ${bin}`)
}
function stop(why) { console.error(why); process.exit(2) }

// ---- the web
const types = {
  html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', ttf: 'font/ttf', woff2: 'font/woff2',
  png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml',
}
const icons = new Map() // By the address of an icon: the referrer it was asked for with, or who waits to hear that.
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const answer = (code, type, body) => { res.writeHead(code, { 'Content-Type': type }); res.end(body) }
  if (url.pathname === '/never') return
  if (url.pathname === '/slowly') {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    for (const part of ['one ', 'two ', 'three']) { res.write(part); await new Promise((r) => setTimeout(r, 30)) }
    return res.end()
  }
  if (url.pathname === '/data' || url.pathname === '/echo') {
    let body = ''
    req.setEncoding('utf8')
    for await (const part of req) body += part
    const was = { method: req.method, query: url.search, body, word: req.headers['x-word'], cookie: req.headers.cookie }
    if (url.pathname === '/data') return answer(200, 'application/json', JSON.stringify(was))
    const text = JSON.stringify(was).replaceAll('<', '\\u003c')
    return answer(200, types.html, `<!doctype html><script src="/report.js"></script><script>
      const was = ${text}
      saw('method', was.method); saw('query', was.query); saw('body', was.body)</script>`)
  }
  const policy = url.searchParams.get('policy')
  if (policy) res.setHeader('Referrer-Policy', policy)
  if (url.pathname === '/hop') {
    res.writeHead(302, { Location: url.searchParams.get('target') })
    return res.end()
  }
  const referrer = req.headers.referer ?? ''
  if (url.pathname.startsWith('/asked')) {
    res.setHeader('Set-Cookie', ['strict=1; SameSite=Strict', 'lax=1; SameSite=Lax'])
  }
  if (url.pathname === '/asked') {
    const cookies = (req.headers.cookie ?? '').split('; ').map((c) => c.split('=')[0]).sort().join(' ')
    const was = [req.headers['sec-fetch-site'], cookies || 'none', referrer.replace(/:\d+/, '') || 'nowhere'].join(', ')
    return answer(200, types.html, `<!doctype html><link rel="icon" href="data:,"><script src="/report.js"></script>
      <p>${was}</p><script>
      const knows = document.referrer === ${JSON.stringify(referrer)} ? '' : ', but knows ' + document.referrer
      saw(new URLSearchParams(location.search).get('name'), ${JSON.stringify(was)} + knows)</script>`)
  }
  if (url.pathname === '/icon') {
    const asker = icons.get(url.search)
    icons.set(url.search, referrer)
    if (asker?.writeHead) { asker.writeHead(200, { 'Content-Type': 'text/plain' }); asker.end(referrer) }
    return answer(404, 'text/plain', 'no icon')
  }
  if (url.pathname === '/icon-heard') {
    if (icons.has(url.search)) return answer(200, 'text/plain', icons.get(url.search))
    return icons.set(url.search, res)
  }
  const file = path.join(pages, path.basename(url.pathname))
  if (!fs.existsSync(file) || !path.extname(file)) return answer(404, 'text/plain', 'not here')
  if (url.pathname === '/referrer.html') {
    return answer(200, types.html, fs.readFileSync(file, 'utf8').replace("'HEARD'", JSON.stringify(referrer)))
  }
  answer(200, types[path.extname(file).slice(1)], fs.readFileSync(file))
})

// ---- one check in one program
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lood-checks-'))
const probes = new Set()
let keep = false, runs = 0
// A probe and its page program are a group of processes of their own. The page has the same pipe for what it says, so
// one that hangs would keep us waiting even when its probe has gone.
function end(probe) {
  try { process.kill(-probe.pid, 'SIGKILL') } catch { /* It has ended by itself. */ }
}
// The one that a page goes to the web through. It listens before the page is started, as in the window.
async function network(tmp, dir) {
  const sock = path.join(tmp, 'n')
  const args = ['--socket', sock, '--profile', path.join(tmp, 'p'), '--cache', path.join(dir, 'cache/http')]
  const net = spawn(opt.net, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  net.said = ''
  net.stderr.setEncoding('utf8').on('data', (d) => { net.said += d })
  probes.add(net)
  net.gone = new Promise((r) => net.on('close', r))
  while (!fs.existsSync(sock) && net.exitCode === null) await new Promise((r) => setTimeout(r, 5))
  return net
}
process.on('exit', () => {
  for (const p of probes) end(p)
  if (!keep) fs.rmSync(scratch, { recursive: true, force: true })
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(130))

const wantsPicture = (check) => check.picture || !!check.expect.colours
const titleOf = (saw) => Object.keys(saw).sort().map((k) => `${k}=${saw[k]}`).join(' | ')

async function play(check, bin, side) {
  const dir = path.join(scratch, `${check.name}-${side}`)
  // The probe's socket is in there, and its path may have no more than 103 characters on a Mac, where the folder for
  // temporary files alone takes 49. So this one has a short name.
  const tmp = path.join(scratch, String(runs++))
  // Nothing of a first try may pass for this one's.
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir)
  fs.mkdirSync(tmp)
  const { saw } = check.expect
  const shot = wantsPicture(check) ? path.join(dir, 'picture.png') : ''
  const { port } = server.address()
  const steps = check.steps.map((s) => s.replace('PORT', port))
  if (saw) steps.push(`until:${titleOf(saw)}`)
  if (saw || shot) steps.push('settle', 'title')
  if (shot) steps.push('shot:picture.png')
  const url = `http://${check.host ?? '127.0.0.1'}:${port}/${check.page}`
  const options = ['--bin', bin, '--out', dir, '--timeout', '10000', ...(check.args ?? [])]
  const through = opt.net && side === 'bin' ? await network(tmp, dir) : null
  if (through) options.push('--net', path.join(tmp, 'n'))
  const probe = spawn(process.execPath, [path.join(here, 'page-probe.mjs'), ...options, url, ...steps], {
    // A cache of its own: nothing is there yet, and nothing of what the user has is touched.
    // `settle` ends with a picture painted from nothing. With LOOD_CHECK the page itself compares each picture that
    // was only patched on the way there with a whole one, and tells when they differ.
    env: { ...process.env, XDG_CACHE_HOME: path.join(dir, 'cache'), TMPDIR: tmp,
      ...(check.timed ? { LOOD_TRACE: '1' } : { LOOD_CHECK: '1' }) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  probes.add(probe)
  let said = '', faults = '', overdue = false
  probe.stdout.setEncoding('utf8').on('data', (d) => { said += d })
  probe.stderr.setEncoding('utf8').on('data', (d) => { faults += d })
  const late = setTimeout(() => { overdue = true; end(probe) }, 60000)
  const code = await new Promise((r) => probe.on('close', r))
  clearTimeout(late)
  probes.delete(probe)
  let alone = ''
  if (through) {
    const over = through.signalCode ?? through.exitCode
    if (over !== null) alone = `lood-net had ended before the page did: ${over}`
    else if (/nobody listens at/.test(faults)) alone = 'the page went to the web without lood-net'
    end(through)
    await through.gone
    probes.delete(through)
    faults += through.said
  }
  fs.rmSync(path.join(dir, 'cache'), { recursive: true, force: true })
  fs.rmSync(tmp, { recursive: true, force: true })
  fs.writeFileSync(path.join(dir, 'said.txt'), said + faults)
  const picture = shot && fs.existsSync(shot) ? readPng(shot) : null
  const rate = Number(check.expect.rate?.of.exec(said)?.[1] ?? 0)
  return { dir, picture, rate, ...judge(check, { said, faults, overdue, code, picture, alone }) }
}

// What is wrong, and whether all of it may be bad luck on a busy machine.
function judge(check, { said, faults, overdue, code, picture, alone }) {
  const { saw, said: lines = [], limits = [], never = [], colours = {} } = check.expect
  const wrong = [], off = []
  const patched = faults.match(/^check: .*(DIFFERENT| is not ).*$/gm)
  if (patched) wrong.push(`${patched.length} patched pictures aren't what painting everything gives: ${patched[0]}`)
  if (alone) wrong.push(alone)
  if (overdue) wrong.push('it took over a minute and was ended')
  else if (code !== 0) wrong.push(`the probe broke off with exit code ${code}`)
  const stuck = /^\S+ ((TIMEOUT|BAD|FAULT|unknown|page has exited).*)$/m.exec(said)
  if (stuck) wrong.push(`the probe says: ${stuck[1]}`)
  if (saw) {
    const title = JSON.parse(/ title (".*")\n(?![^]* title ")/.exec(said)?.[1] ?? '""')
    if (title !== titleOf(saw)) {
      const parts = title.split(' | ').filter(Boolean)
      const got = Object.fromEntries(parts.map((s) => [s.split('=', 1)[0], s.slice(s.indexOf('=') + 1)]))
      const show = (all, k) => k in all ? JSON.stringify(String(all[k])) : 'nothing'
      for (const k of new Set([...Object.keys(saw), ...Object.keys(got)])) {
        if (show(got, k) !== show(saw, k)) wrong.push(`${k}: ${show(got, k)} instead of ${show(saw, k)}`)
      }
    }
  }
  let from = 0
  for (const line of lines) {
    const at = said.slice(from).search(line)
    if (at < 0) { wrong.push(`not said${from ? ' after the line before' : ''}: ${line}`); break }
    from += at + 1
  }
  for (const line of never) if (line.test(faults)) off.push(`the page said: ${line.exec(faults)[0]}`)
  from = 0
  for (const { of, least = 0, most = Infinity } of limits) {
    const m = of.exec(said.slice(from))
    if (!m) { off.push(`not said${from ? ' after the number before' : ''}: ${of}`); break }
    from += m.index + 1
    const [low, high] = [least, most].map((v) => typeof v === 'function' ? v(costOf(faults)) : v)
    if (+m[1] < low) off.push(`${m[1]} is less than ${low}: ${m[0].trim()}`)
    if (+m[1] > high) off.push(`${m[1]} is more than ${high.toFixed(1)}: ${m[0].trim()}`)
  }
  if (wantsPicture(check) && !picture) wrong.push('there is no picture')
  else for (const [xy, colour] of Object.entries(colours)) {
    const [x, y] = xy.split(',').map(Number)
    const at = (y * picture.w + x) * 4
    const got = picture.px.subarray(at, at + 3)
    const want = [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16))
    if (want.every((v, i) => Math.abs(v - got[i]) <= 10)) continue
    wrong.push(`at ${xy}: #${got.toString('hex')} instead of ${colour}`)
  }
  return { wrong: [...wrong, ...off], unlucky: !wrong.length && off.length > 0 }
}

// What the page says each picture took it, all of it painted.
function costOf(faults) {
  const lines = faults.matchAll(/^picture \d+: layout (\d+) paint (\d+) send (\d+) us, whole/gm)
  const all = [...lines].map((m) => (+m[1] + +m[2] + +m[3]) / 1000).sort((a, b) => a - b)
  return all[all.length >> 1] ?? 0
}

// ---- pictures
// Only what the probe writes: 8 bits RGBA, one IDAT, no filters.
function readPng(file) {
  const b = fs.readFileSync(file)
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20)
  const raw = zlib.inflateSync(b.subarray(41, 41 + b.readUInt32BE(33)))
  const px = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) raw.copy(px, y * w * 4, y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1))
  return { w, h, px }
}

function difference(a, b) {
  if (!a || !b) return a || b ? 'only one of the two gave a picture' : 'neither gave a picture'
  if (a.w !== b.w || a.h !== b.h) return `${a.w}x${a.h} against ${b.w}x${b.h}`
  if (a.px.equals(b.px)) return ''
  let n = 0, most = 0, left = a.w, top = a.h, right = 0, bottom = 0
  for (let i = 0; i < a.px.length; i += 4) {
    const by = Math.max(...[i, i + 1, i + 2].map((k) => Math.abs(a.px[k] - b.px[k])))
    if (!by) continue
    const x = i / 4 % a.w, y = Math.floor(i / 4 / a.w)
    n++; most = Math.max(most, by)
    left = Math.min(left, x); right = Math.max(right, x + 1); top = Math.min(top, y); bottom = Math.max(bottom, y + 1)
  }
  return n ? `${n} pixels differ, by up to ${most} of 255, in the box ${left},${top} to ${right},${bottom}` : ''
}

// ---- all of them, several at a time, told in the order of the list
async function run(check) {
  const other = opt.against ? play(check, opt.against, 'against') : null
  const [one, two] = await Promise.all([play(check, opt.bin, 'bin'), other])
  const lines = [], fails = one.wrong.length > 0 && !check.known
  let word = fails ? 'FAILS' : one.wrong.length ? 'known' : 'ok'
  if (one.wrong.length && check.known) lines.push(check.known)
  if (!one.wrong.length && check.known) lines.push(`does what it should now, \`known\` can go: ${check.known}`)
  lines.push(...one.wrong)
  const differs = two && check.picture ? difference(one.picture, two.picture) : ''
  if (differs) {
    word = 'FAILS'
    lines.push(differs, `  ${one.dir}/picture.png`, `  ${two.dir}/picture.png`)
  }
  if (two && one.rate < two.rate * (check.expect.rate?.share ?? 0)) {
    word = 'FAILS'
    lines.push(`${one.rate} a second are too few beside the other program's ${two.rate}`)
  }
  // The other isn't the one being checked, but whoever compares the two wants to know.
  if (two) for (const w of two.wrong) lines.push(`(the other program: ${w})`)
  const failed = word === 'FAILS'
  if (!failed) for (const p of [one, two]) if (p) fs.rmSync(p.dir, { recursive: true, force: true })
  // Where to look isn't said here: a second try takes the same folder.
  const see = differs ? '' : `\n       see ${one.dir}/`
  const text = [`${word.padEnd(6)} ${check.name}`, ...lines.map((l) => `       ${l}`)].join('\n')
  // If nothing is wrong with the page itself, it was the rate that is too low, and that may be bad luck as well.
  return { failed, unlucky: !differs && (one.unlucky || !one.wrong.length), see, text }
}

server.listen(0, '127.0.0.1', async () => {
  const began = performance.now()
  const list = checks.filter((c) => !names.length || names.includes(c.name))
  const done = []
  let told = 0, failed = 0
  const some = async (which, n, tries = 1) => {
    let next = 0
    await Promise.all(Array.from({ length: n }, async () => {
      while (next < which.length) {
        const i = which[next++]
        done[i] = await run(list[i])
        // A page that crashed, or says something else than it should, did so whatever comes of another try.
        for (let t = 1; done[i].failed && done[i].unlucky && t < tries; t++) {
          const first = done[i]
          done[i] = await run(list[i])
          done[i].text += `\n       the first try: ${first.text}`
        }
        if (done[i].failed) { failed++; keep = true; done[i].text += done[i].see }
        while (done[told]) console.log(done[told++].text)
      }
    }))
  }
  await some([...list.keys()].filter((i) => !list[i].timed), opt.against ? 3 : 6)
  // Where others keep the machine busy a number may be off once. Two in a row are no bad luck.
  await some([...list.keys()].filter((i) => list[i].timed), 1, 2)
  console.log(`${list.length} checks, ${failed} failed, ${((performance.now() - began) / 1000).toFixed(0)} s`)
  process.exit(failed ? 1 : 0)
})
