# Window, page and network

`lood` is three programs.

- **`lood`** (`shell/`, Blood 0.0.27) is the window: tabs, spaces, command bar, motion.
- **`lood-page`** (`engine/page/`, Blood 0.0.21) is one page: the Blood Browser engine, and no
  window. Every tab has a process of its own, so a page that crashes costs its tab and no more.
- **`lood-net`** (`engine/keeper/`, Blood 0.0.21) keeps what signs people in, and asks the network for all pages. There
  is one for each folder it keeps that in, and [a section of its own](#lood-net) at the end.

The window listens on a Unix stream socket, starts
`lood-page --socket PATH --width W --height H --scale S --dark 0|1 [--net PATH]`, and accepts one
connection. `--net` is where `lood-net` listens; without it the page has a network of its own, which forgets everything
at the end. Its first command is `go`: an address among the arguments could be read by anyone on the machine. (The
page does take one there, for tests.) The page exits when the socket closes, once
`lood-net` has what its scripts stored last. A page that is still there after half a second is ended.

## Frames on the wire

Both ways: `[u32 LE length of body][u8 kind][body]`.

| kind | way | body |
|---|---|---|
| 1 | both | one JSON object, all fields always present |
| 2 | page to window | picture of the viewport: `u32 w, u32 h` (device px), `f32 scroll_x, scroll_y, page_w, page_h` (CSS px), `u32 seq`, `f32 scale`, then `w*h*4` bytes RGBA, opaque |
| 3 | page to window | favicon: `u32 w, u32 h`, then RGBA with straight alpha |
| 4 | page to window | thumbnail of the viewport, 480 px wide at most, box filtered: like 3, opaque |

All numbers are little endian. The page keeps **one picture in flight**: it paints the next only
after the window's `shown` for the last. It paints only when something changed. While its scripts take most of the time,
what a page shows by itself comes at most ten times a second; what someone does is shown at once.

While a script keeps the page busy, turns of the wheel are answered by a thread of its own, with rows that were painted
ahead. Those pictures have the highest bit of `seq` set. The window treats them like any other.

JSON is flat, one struct each way, told apart by `op`: two compiler versions read it, so it uses
no enums. Coordinates are CSS px relative to the viewport. `mods`: 1 shift, 2 ctrl, 4 alt, 8 super.
`buttons`: 1 left, 2 right, 4 middle. `button`: 0 left, 1 middle, 2 right.

## Window to page: `Cmd`

`op url from site policy text key code: str`, `vk buttons mods seq: u32`, `button count: i32`,
`x y dx dy w h scale value: f32`, `at: i32`, `on hush: bool`

| op | fields | |
|---|---|---|
| `go` | url from site policy | a full URL. With a `site` a page in another tab asked for it, see below |
| `reload` `stop` `back` `forward` | | |
| `size` | w h scale | CSS px and device px per CSS px. Zoom is the window's affair: it sends a larger scale and a smaller w, h |
| `move` | x y buttons mods | |
| `leave` | | pointer left the page |
| `down` `up` | x y button buttons count mods seq | `buttons` as held after the step. A `seq` other than 0 is answered with `edit`, see below |
| `wheel` | x y dx dy mods | CSS px, positive is down and right |
| `key` | key code vk text mods | a press: down, then up. Unhandled Space, arrows, Page Up/Down, Home and End scroll the page |
| `text` | text | committed text |
| `copy` `cut` | | answered with `copied` |
| `paste` | text | |
| `shown` | seq | the picture is on screen |
| `visible` | on | a hidden page paints nothing and sends no pictures |
| `dark` | on | prefers-color-scheme |
| `find` | text, on = backwards | marks every place of the text and goes to the first one in sight; the same text again goes on to the next, or back. A longer or shorter text stays at the place on show as long as it fits there. Empty: the marks go. Answered with `found` |
| `close` | | the tab is to be closed: answered with `close`, or with `stay` of the kind `close` when the page has something unsaved |
| `scroll` | y | scroll position, for the scrollbar |
| `answer` | seq, on = yes, text, hush | to question `seq`. `text` is what a `prompt` gives back. `hush`: whatever this page asks from now on is answered No at once |
| `pick` | seq at | row `at` of list `seq` was chosen, or the menu closed without a choice (-1). Both end the list |

## Page to window: `Note`

`op url from site policy title text kind error cursor: str`, `loading can_back can_forward secure on: bool`,
`progress x y w h: f32`, `seq tint bg: u32`, `at: i32`

| op | fields | |
|---|---|---|
| `state` | url site title loading progress can_back can_forward secure error tint bg | sent when any of them changed. `site` is what the address belongs to: the part of its name that someone registered, `example.co.uk` of `https://shop.example.co.uk/`, or empty when it isn't `http` or `https`. `tint` is `0xRRGGBB`: the page's `theme-color`, else the colour of its top edge. `bg` is its background. `progress` 0 to 1. `error` is a sentence, empty when all is well. A title has 1024 bytes at most. A url over 2 MB comes without its query and fragment, and long ones come less often |
| `hover` | cursor url from site policy text | `default` `pointer` `text`; url of the link under the pointer, or empty, and what an `open` of it would say; `text` is the `title` of what is under it, which the window shows as a small label when the pointer rests |
| `caret` | on x y h tint | text cursor, for the window to draw and blink, in the colour `tint` |
| `open` | url from site policy on | the page wants a new tab, see below; `on` = in the background |
| `copied` | text | |
| `found` | at seq | the match on show, counted from 1, or 0 for none, of `seq` in all. After every `find`, and when a change of the page changed the marks |
| `edit` | on at seq kind | `on`: the keyboard is in something that takes text. `at`: 1 when what is selected can be copied, 2 when it can be cut as well, else 0. Sent when it changed, and for the press `seq`; then `kind` is `own` when the page shows a menu of its own |
| `close` | | the page closed itself, which it can only while the tab has nothing to go back or forward to; or it has nothing against being closed |
| `stay` | `text` | the page has something unsaved and was not left. The same `go`, `back` or link within 10 s leaves it. With `text` it is about something else, in those words: a reload that sends a form again. `kind` is `close` when it answers a `close` |
| `ask` | seq kind text title url at on | a script asks, see below. `kind` is `alert`, `confirm` or `prompt`, `text` the message, `title` what a prompt's field starts with, `url` the document that asks, `at` 1 when that is in a frame of the page, and `on` that it asked only just before. An empty `kind`: question `seq` is over and needs no answer |
| `choices` | seq on at text x y w h | the menu of a drop-down field, see below. `on` false: it is over |
| `say` | text x y w h | a form was not sent: what is wrong with the field at x y w h, which has the keyboard now. The window shows it beside the field for a few seconds, or until something is typed or pressed |

## Who asked for a tab

A server is told where a request comes from, and has cookies that only its own pages may use (`SameSite=Strict`). A tab
that a page asked for is asked for by that page, also in a process of its own. `open` therefore says of the document
that asks, which may be one in a frame:

- `site`: its origin, always. `null` when that is like no other, as in a sandbox; `file://` for a page from the disk.
- `from`: its address as far as its rules for the referrer let it be told, which may be not at all.
- `policy`: those rules, since a redirect is a new occasion to apply them.

The window hands the three on with the first `go` of the new tab, and with no other. Whatever a person types, picks,
loads again or wakes has none of them and comes from nowhere. An `open` without a `site` counts as `null`.

## Questions

`alert`, `confirm` and `prompt` hold the script until the window's `answer`, and with it the whole page: it paints
nothing and obeys nothing meanwhile. There is one question at a time. Other commands wait their turn, in order, except
that `go`, `reload`, `stop`, `back`, `forward` and a closed socket answer it No first. The window then takes the question
away by itself, and the page confirms with an empty `kind`. A page on its way out is not heard at all, so nothing is
asked during `beforeunload`, `pagehide` or `unload`. The time someone takes to answer doesn't count toward the time a
script may take.

The note is written by a thread of its own, since the page's is inside the script. Until it is out the page thread
waits, so that the two never write at once.

## The menu of a page

The window keeps a press of the right button to itself until the button is up, since a line may be drawn with it: an L,
down and then right, closes the tab. Of such a line the page hears nothing but where the pointer is afterwards (`move`).

A click goes to the page first, as `down` and `up` with a `seq`. The page tells of the link under the pointer (`hover`)
and then answers with `edit`, and the window opens its menu by that, or doesn't when the page has called off
`contextmenu`. A page that is silent for 200 ms gets the menu as things were last known. With Shift the menu comes at
once, before the button is up, and the page hears nothing.

## Closing a tab

A page nobody has clicked or typed in is closed without a word. Any other gets `close` and has 400 ms to say `stay`;
after that, or when the tab is closed again within 10 s of a `stay`, it goes.

## Drop-down fields

A press on a `<select>`, Space, Enter, F4 or Alt with an arrow in one, and `showPicker()` send its list. One for several
options or with a `size` shows them in the page and never does. `text` has one row to a line, and the first letter of
each says what it is:

| | |
|---|---|
| space | can be chosen |
| `-` | can't: it is disabled, or its group is |
| `#` | the heading of a group |
| `=` | a line between rows |

`at` is the row that is chosen now, -1 for none; `x y w h` is the field. The same `seq` again is news of an open list. A
field that moves (its page scrolls), or goes, ends it, and so does another list. The page fires `input` and `change`
only for a `pick` of something else than was chosen.

## lood-net

    lood-net --socket PATH [--profile DIR] [--cache DIR] [--linger MS]

It has the cookies, the list of sites that want `https`, what sites keep in `localStorage`, the cache and the
connections. In DIR it keeps what has to last, and without `--profile` nothing does. The cache has at most 512 MB in
20,000 files. It takes the lock `DIR/lock`, and ends with 3 and without a word when another one has that. Only when that
one doesn't listen any more, because it is leaving, it waits for the lock, for 3 s at most. Where nothing can be written
it takes a lock that it can only read: everybody stays signed in from what is there, what changes is in memory only, and a
`forget` is answered with `{"ok":false}`. But the socket needs a place that can be written. It ends when there has been
no connection for 10 s (30 s after its start if there never was one; `--linger` sets the 10 s, for tests) and on SIGTERM,
after everything is on disk.

The window starts it and never ends it: the next window, or a second one, finds it at the same place, if both have the
same `XDG_RUNTIME_DIR`. One that has another can't keep sign-ins as long as the first `lood-net` runs, and says so.
`LOOD_NET` names another program than the one beside `lood`. When that file isn't there, pages get no `--net` and each
has a network of its own. The window names the file on stderr, and unless `LOOD_SESSION` is empty it also shows, once,
that sign-ins can't be kept.

| | |
|---|---|
| DIR | `profiles/main` beside the session; none with an empty `LOOD_SESSION` |
| PATH | `$XDG_RUNTIME_DIR/lood/net-HASH.sock`, HASH being the first 16 digits of the SHA-256 of DIR; without a runtime folder, as on a Mac, `DIR/net.sock`. Where that would be longer than 98 bytes, and without DIR, `net-PID.sock` with the number of the window's process in the folder for the pages' sockets |
| cache | `$XDG_CACHE_HOME/lood/http` |

The window tries to connect, and where nobody answers it starts one. It tries again after 100 ms, 200 ms and so on up to
5 s. After five that fell within a minute, or 15 s without an answer, it says that sign-ins can't be kept, once, and
goes on trying. Pages that start meanwhile get no `--net`.

Signing out is a `forget`, and the pages concerned end before it is sent. They aren't asked whether they have something
unsaved. One that went on could put its cookies back, and has things that only end with it: `sessionStorage`, the pages
for the way back, and cookies of its own if it went on without `lood-net`. Once the answer is there they start anew at
their addresses. When there is none for 5 s they come back all the same, the window says that it didn't work, and what
`lood-net` hasn't heard by then it won't hear later. A tab that has been on the site and is elsewhere keeps its page,
and starts anew when it comes back there. What pages of the site have under way ends, wherever it goes, but not a page
that one of them has opened in a tab of its own elsewhere.

They don't start all at once. Many sites give whoever comes without a cookie a session of its own and put its number
into the form for signing in. Of several pages that come together only the last one's session is kept, and on the
others nobody could sign in. So the page on show starts first, and the others of that site when it has drawn something,
has loaded or has failed, or after 3 s.

Without the program nothing can be forgotten either. When DIR still has cookies, or anything in `storage/`, the window
says that signing out didn't work, and why: once the program is back, so are the sign-ins.

Signing out is for all windows. When `lood-net` has done a `forget` it tells every other window by a frame of kind 66.
Each of them ends its pages of that site, as if someone had signed out there, and sends a `forget` of its own with
`"again":true`, since its pages may have put something back in between. `lood-net` does that one like any other but
tells nobody, or two windows would go on answering each other. Without `again` it is false, and a window that doesn't
know kind 66 passes over it. One whose line is broken at that moment doesn't hear of it, and its pages go on.

No window starts pages before all have ended theirs. Sooner the first ones could come back signed in by a page of
another window that was still there, or lose to that one's `forget` the session they had just got. So `lood-net` does
each `forget` at once, but keeps the answers: the first window has its answer when all the others have sent theirs, or
after 2 s if one of them hangs. The others follow when a page has come in the meantime, be it that it failed, and no
page waits for its document any more, or after another 2 s. So all of them get the session of the first. What a window
that hung sends after that is done all the same, and takes what the first has got since.

Frames of a site in tabs of other sites go on after "Sign out of SITE". They could only end with the tab they are in,
and what someone is doing there would be lost, on a site nobody has signed out of. What `lood-net` had for them is gone
as well, so they ask without cookies from then on. But they still have what their scripts hold, and `sessionStorage`. If
that is enough to sign in with, they can, until the tab is closed. After "Sign out everywhere" every page starts anew,
and nothing of the kind is left.

In DIR, all for its owner only:

| | |
|---|---|
| `lock` | held by the one that runs |
| `cookies` | one JSON object to a line: a cookie, or that it is gone. The last line for a cookie counts, and one that can't be read is skipped. Written before the page hears of the cookie |
| `hsts` | the sites that want `https`, in the same way |
| `storage/` | what sites keep in `localStorage`, a file for each origin. In the pages of another site an origin has a file of its own for just that site |
| `key` | 32 random bytes to make tickets with, see below |

Frames, both ways: `[u32 LE length of body][u8 kind][u64 LE request][body]`, 1 GB at most. The first one says who calls,
and within 5 s: kind 0, `{"v":1,"role":"page"}` or `{"v":1,"role":"window"}`. With another `v` the connection is closed.
A page adds its tickets, in `documents` and `frames`.

| kind | way | body |
|---|---|---|
| 0 | to `lood-net` | the greeting |
| 1 to 7 | page to `lood-net` | requests, `document.cookie`, uploads and WebSockets, named in `engine/link/frames.blood` |
| 16 to 25 | back | what came of them, in pieces |
| 64 | window to `lood-net` | `{"op":"forget","site":"example.com","again":false}`: cookies, storage and cache of that site go, and what others stored in its pages; with an empty `site` those of all and the list of sites that want `https`. `again`: because of a 66 |
| 65 | back | `{"ok":true}` with the same `request`, once that is on disk and it is this window's turn, or `{"ok":false}` |
| 66 | to the other windows | `{"site":"example.com"}` with `request` 0: a window has signed out of that site, or of all when it is empty |
| 70 | page to `lood-net` | `localStorage`: a page asks for what an origin has, or tells what a script has written, see `engine/link/copies.blood` |
| 71 | back | all that the origin has, what other pages have written, that what this one wrote is kept, or that there is nothing for this page. That last one isn't for good: the page's next document may ask again |

A page sends its requests and gets the answers, as `engine/link/` writes them. It can't ask for all cookies, for
settings or for files, and what it says of itself is believed only as far as `lood-net` has seen it: a site whose
documents it was never given is a stranger there. That keeps mistakes and simple attacks small. It is no wall between
the sites of one process. With each document and frame comes a ticket, which the page shows to the next `lood-net` when
this one has died, so as not to be a stranger to its own sites then.

A page looks for `lood-net` for 5 s when it starts, and then goes on with a network of its own. When the line breaks later
it tries every 100 ms to get another. What it asks meanwhile waits for up to 10 s. A GET or HEAD that had no answer yet is
asked again, and so is a look at `document.cookie`, unless `lood-net` has died three times with it. Everything else that
was under way fails, setting a cookie too: it may have been done. A look at `document.cookie` that couldn't be asked yet
waits for as long as there is no `lood-net`.

A script waits up to 5 s for `document.cookie` and for its first look at `localStorage`, and up to 2 s where it sets a
cookie or the page was started without `--net`. Then it gets nothing. It may run that much longer, up to 5 s for one task,
and waits only once in a task for who doesn't answer. After 15 s without an answer the page doesn't wait any more until
there is one.

When more than 256 MB wait for a server on a WebSocket, it ends with 1006.

What is kept can be read by its owner only. It is not encrypted.
