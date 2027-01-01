// The sites of tools/window-checks.sh, which starts it. Every name ending in `.localhost` is a site of its own, and one
// signs in to it as to most: with a form, a cookie that scripts can't see, and a redirect. The form is only good for
// who has got it: a visitor gets a number in a cookie and in the form, and they have to be the same.
//
//   node tools/window-site.mjs PORTFILE LOG
//
// PORTFILE   gets the port once it listens
// LOG        gets a line for each answer, `post GET /mail 200 as Ada`, one for what a page tells, `post says typed`,
//            and one for a visitor who had no number yet, `post has a visitor`
import http from 'node:http'
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'

const [portfile, file] = process.argv.slice(2)
const log = line => fs.appendFileSync(file, line + '\n')
const people = new Map() // by the host and what is in the cookie

const look = `<meta name=viewport content="width=device-width"><link rel=icon href="data:,"><style>
body { margin: 0; font: 17px/1.5 sans-serif; background: #f6f4ef; color: #222 }
header { background: #2b4c3f; color: #fff; padding: 18px 60px; font-weight: 600 }
main { padding: 30px 60px }
input, button { display: block; margin: 12px 0; width: 300px; padding: 8px; font: inherit }
</style><script>const say = word => fetch('/say?' + word)</script>`
// Keys go to the field that has the keyboard, so the page tells when one has it.
const form = (to, visit) => `<form method=post action="/login?to=${encodeURIComponent(to)}">Please sign in.
<input type=hidden name=visit value=${visit}>
<input name=name placeholder=Name><input name=password type=password placeholder=Password>
<button>Sign in</button></form>
<script>const name = document.forms[0].elements.name; name.onfocus = () => say('ready'); name.focus()</script>`
// More than a pipe or a socket takes at once, written when the page is about to go.
const last = `<p>This page writes something down when it is closed.</p><script>
onbeforeunload = () => { localStorage.end = 'x'.repeat(2400000) + 'THE END' }
onkeydown = () => say('typed')
addEventListener('load', () => say('ready'))</script>`

const server = http.createServer((q, r) => {
  const url = new URL(q.url, 'http://site'), host = q.headers.host.split(':')[0], name = host.split('.')[0]
  const cookie = key => new RegExp(`(?:^|; )${key}=(\\w+)`).exec(q.headers.cookie ?? '')?.[1]
  const who = people.get(`${host} ${cookie('session')}`), visit = cookie('visit')
  const answer = (status, head, title, body = '') => {
    log(`${name} ${q.method} ${url.pathname} ${status} ${who ? `as ${who}` : 'as nobody'}`)
    r.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...head })
    r.end(`<!doctype html><title>${title}</title>${look}<header>${host}</header><main>${body}</main>`)
  }
  const to = url.searchParams.get('to') ?? '/'
  if (url.pathname === '/say') { log(`${name} says ${url.search.slice(1)}`); r.writeHead(204); r.end(); return }
  if (url.pathname === '/favicon.ico') { r.writeHead(404); r.end(); return }
  if (url.pathname === '/last') return answer(200, {}, 'Last', last)
  if (url.pathname === '/login' && q.method === 'POST') {
    let body = ''
    q.on('data', d => { body += d }).on('end', () => {
      const f = new URLSearchParams(body)
      if (f.get('password') !== 'open sesame') return answer(403, {}, 'No', 'That is not the password.')
      if (f.get('visit') !== visit) return answer(403, {}, 'No', 'This form belongs to someone else.')
      const id = randomBytes(16).toString('hex')
      people.set(`${host} ${id}`, f.get('name'))
      answer(303, { location: to, 'set-cookie': `session=${id}; Path=/; HttpOnly; SameSite=Lax` }, 'Yes')
    })
    return
  }
  if (url.pathname === '/login') {
    const show = (id, head) => answer(200, head, `Sign in to ${name}`, form(to, id))
    if (visit) return show(visit, {})
    log(`${name} has a visitor`)
    // Long enough for a second tab to come without a number as well, if it doesn't wait.
    const id = randomBytes(16).toString('hex')
    setTimeout(show, 400, id, { 'set-cookie': `visit=${id}; Path=/; HttpOnly; SameSite=Lax` })
    return
  }
  if (!who) return answer(302, { location: `/login?to=${encodeURIComponent(url.pathname)}` }, 'Sign in')
  const what = url.pathname.slice(1)
  answer(200, {}, `${what} of ${who}`, `<h1>Hello ${who}</h1><p>This is your ${what}.</p>`)
})
server.listen(0, '127.0.0.1', () => fs.writeFileSync(portfile, String(server.address().port)))
