<img src="shell/assets/lood.svg" width="88" alt="">

# lood

A graphical web browser written in [Blood](https://github.com/anomalyco/blood), on the
[Blood Browser](https://github.com/context-dot-dev/blood-browser) engine. Vertical tabs, spaces, a command bar,
split view, and a window that takes its colour from the page you are on.

It is young. It opens real pages, but don't sign in to anything that matters: neither the engine nor
its TLS has been audited.

## Run it

Linux with Wayland, Vulkan and [Nix](https://nixos.org).

```sh
nix develop
tools/build.sh          # first time: fetches the sources, then several minutes of compiling
out/lood                # or: out/lood https://example.com
```

`tools/build.sh window` builds only the window, which takes seconds. `--dev` skips optimisation.
`tools/install.sh` puts lood in your launcher (links in `~/.local`; `--remove` takes them away again).

### On a Mac

Apple silicon, macOS 15 or later. The engine takes more memory to compile than most Macs have, so the page program is
compiled on Linux and linked on the Mac, over SSH. The Mac needs Apple's command line tools and `rsync`.

```sh
nix develop
tools/mac/build.sh you@your-mac          # leaves ~/lood/lood.app on the Mac; `window` at the end builds only the window
```

The app is signed for that Mac only. To sign it with a Developer ID, and have Apple check it so that it opens on other
Macs, run `~/lood/sign.sh` in Terminal on the Mac.

### Afterwards

Tabs, pins and spaces are kept between runs. A second window opened beside the first starts empty and keeps nothing.
They are in `~/.local/state/lood/session.json` (on a Mac `~/Library/Application Support/lood/`). One that can't be read is put
aside as `session.json.bad`.

## Keys

On a Mac, `Ctrl` is `⌘`, spaces are `⌃1`–`6`, next tab is `⌃Tab`, and back and forward are `⌘[` and `⌘]`.

| | |
|---|---|
| `Ctrl T` / `Ctrl K` | command bar: address, search, open tabs, actions |
| `Ctrl L` | edit this page's address |
| `Ctrl F` | find in page; `Enter` and `Shift Enter` for the next and the one before, `Esc` to end |
| `Ctrl G` / `Ctrl Shift G`, `F3` / `Shift F3` | the same from anywhere in the page |
| `Ctrl W` / `Ctrl Shift T` | close tab / bring it back |
| `Ctrl Tab`, `Ctrl 1`–`9` | next tab, tab by number |
| `Ctrl \` | split view (or drag a tab onto the page) |
| `Ctrl D` | pin the tab |
| `Ctrl B` | hide the sidebar; touch the left edge to peek at it |
| `Alt 1`–`6`, `Ctrl Alt ←` `→` | spaces |
| `Alt ←` `→`, `Ctrl R` | back, forward, reload |
| `Ctrl +` `-` `0` | zoom |
| `Ctrl Shift C` | copy the address |
| `Ctrl Shift L` | light or dark |

Right click a tab, a page, or the name or dot of a space for what else can be done with it. Two clicks on the name of
a space write it anew. Some pages have a right-click menu of their own; with `Shift` lood's opens instead.

A page you pin keeps its address: when the pinned tab has wandered off, closing it takes it back there instead, and so
does "Back to …" in its menu.

## What it can't do yet

- Scripts are interpreted, not compiled, so pages that are mostly script (web apps, some shop fronts) are slow.
- No sound and no video. No WebGL.
- No downloads, and the buttons that open a file, date or colour picker do nothing.
- Every tab has its own cookies, gone when it closes: signing in on one tab doesn't sign in the next.
- No input methods for Chinese, Japanese and the like.
- Some sites take it for a robot and show a check it can't pass.

## How it is made

Two programs, one Unix socket between them ([docs/protocol.md](docs/protocol.md)).

- `shell/` is the window, drawn with Blood's own GPU `ui` package.
- `engine/page/` is one page. Every tab runs in a process of its own, so a page that crashes takes down its tab
  and nothing else.
- `tools/vendor.sh` fetches the engine at a pinned commit into `engine/vendor/`, and the `ui` package into
  `shell/vendor/`, and applies the patches beside them. The one for `ui` finds fonts for what lood's own has no letters for.

They are separate because they need two versions of Blood: the engine only builds with 0.0.21, and the `ui`
package needs 0.0.27.

| variable | |
|---|---|
| `LOOD_PAGE` | the page program, if it isn't beside `lood` |
| `LOOD_ASSETS` | the font folder |
| `LOOD_SESSION` | where tabs are kept between runs; empty keeps nothing |
| `LOOD_FONTS` | extra font folders for pages, separated by `:` |
