# Window and page

`lood` is two programs.

- **`lood`** (`shell/`, Blood 0.0.27) is the window: tabs, spaces, command bar, motion.
- **`lood-page`** (`engine/page/`, Blood 0.0.21) is one page: the Blood Browser engine, and no
  window. Every tab has a process of its own, so a page that crashes costs its tab and no more.

The window listens on a Unix stream socket, starts
`lood-page --socket PATH --width W --height H --scale S --dark 0|1`, and accepts one
connection. Its first command is `go`: an address among the arguments could be read by anyone on the machine. (The
page does take one there, for tests.) The page exits when the socket closes.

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

`op url text key code: str`, `vk buttons mods seq: u32`, `button count: i32`,
`x y dx dy w h scale value: f32`, `at: i32`, `on hush: bool`

| op | fields | |
|---|---|---|
| `go` | url | a full URL |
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

`op url title text kind error cursor: str`, `loading can_back can_forward secure on: bool`,
`progress x y w h: f32`, `seq tint bg: u32`, `at: i32`

| op | fields | |
|---|---|---|
| `state` | url title loading progress can_back can_forward secure error tint bg | sent when any of them changed. `tint` is `0xRRGGBB`: the page's `theme-color`, else the colour of its top edge. `bg` is its background. `progress` 0 to 1. `error` is a sentence, empty when all is well. A title has 1024 bytes at most. A url over 2 MB comes without its query and fragment, and long ones come less often |
| `hover` | cursor url text | `default` `pointer` `text`; url of the link under the pointer, or empty; `text` is the `title` of what is under it, which the window shows as a small label when the pointer rests |
| `caret` | on x y h tint | text cursor, for the window to draw and blink, in the colour `tint` |
| `open` | url on | the page wants a new tab; `on` = in the background |
| `copied` | text | |
| `found` | at seq | the match on show, counted from 1, or 0 for none, of `seq` in all. After every `find`, and when a change of the page changed the marks |
| `edit` | on at seq kind | `on`: the keyboard is in something that takes text. `at`: 1 when what is selected can be copied, 2 when it can be cut as well, else 0. Sent when it changed, and for the press `seq`; then `kind` is `own` when the page shows a menu of its own |
| `close` | | the page closed itself, which it can only while the tab has nothing to go back or forward to; or it has nothing against being closed |
| `stay` | `text` | the page has something unsaved and was not left. The same `go`, `back` or link within 10 s leaves it. With `text` it is about something else, in those words: a reload that sends a form again. `kind` is `close` when it answers a `close` |
| `ask` | seq kind text title url at on | a script asks, see below. `kind` is `alert`, `confirm` or `prompt`, `text` the message, `title` what a prompt's field starts with, `url` the document that asks, `at` 1 when that is in a frame of the page, and `on` that it asked only just before. An empty `kind`: question `seq` is over and needs no answer |
| `choices` | seq on at text x y w h | the menu of a drop-down field, see below. `on` false: it is over |
| `say` | text x y w h | a form was not sent: what is wrong with the field at x y w h, which has the keyboard now. The window shows it beside the field for a few seconds, or until something is typed or pressed |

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
