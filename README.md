<p align="center">
  <img src="docs/media/banner.svg" width="100%" alt="lood. Insanely fast. Stupidly smooth.">
</p>

<p align="center">
  <a href="https://blood-lang.org"><img alt="Written in Blood" src="https://img.shields.io/badge/written_in-Blood-FD1E05?style=flat-square&labelColor=2a0f0c"></a>
  <a href="https://github.com/context-dot-dev/blood-browser"><img alt="Engine: Blood Browser" src="https://img.shields.io/badge/engine-Blood_Browser-FD1E05?style=flat-square&labelColor=2a0f0c"></a>
  <a href="#on-linux"><img alt="Linux, Wayland" src="https://img.shields.io/badge/Linux-Wayland-6f9ae0?style=flat-square&labelColor=2a0f0c"></a>
  <a href="#on-a-mac"><img alt="macOS, Apple silicon" src="https://img.shields.io/badge/macOS-Apple_silicon-6f9ae0?style=flat-square&labelColor=2a0f0c"></a>
  <a href="#what-it-cant-do-yet"><img alt="Status: early" src="https://img.shields.io/badge/status-early-d9a441?style=flat-square&labelColor=2a0f0c"></a>
</p>

lood is a graphical web browser written in [Blood](https://github.com/anomalyco/blood), on the
[Blood Browser](https://github.com/context-dot-dev/blood-browser) engine. No Chromium, no WebKit. It has vertical tabs,
spaces, a command bar and split view, and it is built around motion: things glide, fade or spring to where they belong.

<p align="center">
  <img src="docs/media/lood.webp" width="100%" alt="lood opens a new tab from the command bar, puts two pages side by side by dragging a tab, and moves through three spaces. The window changes color with every page.">
</p>

> [!WARNING]
> lood is young. It opens real pages and keeps you signed in, but don't sign in to anything that matters yet: neither
> the engine nor its TLS has been audited, and every program you run can read what lood keeps.

## A closer look

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/media/color.webp" width="100%" alt="Going from tab to tab, the window turns orange, gray violet, blue and red.">
      <p><b>It wears the page.</b> The whole window takes its color from the site you are on, and glides to the next one
      when you switch.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/media/split.webp" width="100%" alt="A tab is dragged onto the page and the two stand side by side.">
      <p><b>Two pages at once.</b> Drag a tab onto the page and let go. Pull the line between
      them to give one more room.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/media/spaces.webp" width="100%" alt="The sidebar slides from one space to the next, each with its own color and tabs.">
      <p><b>Spaces.</b> Home, work, reading: each has its own tabs and its own color.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/media/bar.webp" width="100%" alt="Three letters in the command bar find a tab that is already open.">
      <p><b>One bar for everything.</b> Addresses, searches, open tabs and actions, a few letters away.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/media/find.webp" width="100%" alt="Find in page marks every match and goes from one to the next.">
      <p><b>Find in page.</b> It counts the matches, marks them all, and scrolls gently to each.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/media/light.webp" width="100%" alt="The window and the page turn light, then dark again.">
      <p><b>Light and dark.</b> The page goes along, if it knows how.</p>
    </td>
  </tr>
</table>

And the small things:

- **Pins** stay at the top as tiles. Close one that has wandered off, and it goes back to
  its own page.
- **The sidebar** folds into a pill above the page, icons and all, when you want the room. Touch the left edge to peek at it.
- **All tabs** at once: press <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>A</kbd> or click the number of tabs, and pick a page by its
  picture.
- **Scrolling** keeps moving even while a page is busy with its own scripts.
- **A page that crashes** takes down its tab and nothing else.
- **Everything is still there** the next time: tabs, pins and spaces.
- **Sign in once**, and you are signed in on every tab, the next time too, until the site ends it or you sign out: on
  the site, or with "Sign out of ..." and "Sign out everywhere" in the command bar. Cookies and `localStorage` are kept
  in your home folder, closed to other users but not encrypted.

## Run it

### On Linux

You need an x86-64 machine with Wayland and Vulkan, some 16 GB of free memory for the first build, and
[Nix](https://nixos.org) with [flakes](https://wiki.nixos.org/wiki/Flakes) turned on. Nix brings the rest.

```sh
git clone https://github.com/ioitiki/lood && cd lood
nix develop
tools/build.sh          # takes several minutes the first time
out/lood                # or: out/lood https://example.com
```

`tools/install.sh` puts lood in your launcher: links in `~/.local`, and `--remove` takes them away again. To keep Nix from
cleaning up the libraries lood uses, enter the shell once with `nix develop --profile .cache/nix`.

So far lood has only been run on NixOS. On another distribution, programs built with Nix don't find the graphics driver by
themselves; [nixGL](https://github.com/nix-community/nixGL) is made for that: `nixVulkanIntel out/lood` for Intel and AMD,
`nixVulkanNvidia out/lood` for Nvidia.

### On a Mac

You need Apple silicon and macOS 15 or later, and a Linux machine as above. The engine takes some 16 GB of memory to
compile, so the two programs made from it are compiled on Linux and linked on the Mac, over SSH. The Mac needs Apple's
command line tools and Remote Login turned on, and `ssh you@your-mac` has to work without asking for a password.

```sh
nix develop                              # on the Linux machine, in the same folder as above
tools/mac/build.sh you@your-mac          # leaves ~/lood/lood.app on the Mac
```

The app is signed for that Mac only. To sign it with a Developer ID, and have Apple check it so that it opens on other
Macs, run `~/lood/sign.sh` in Terminal on the Mac. `LOOD_AT=trial tools/mac/build.sh you@your-mac` puts it all in
`~/trial` instead, and leaves the app you have alone. Both have the same tabs and sign-ins, and both use the `lood-net`
of the one you opened first: close that one and wait ten seconds before you open the other.

## Keys

On a Mac, <kbd>Ctrl</kbd> is <kbd>⌘</kbd>, spaces are <kbd>⌃1</kbd>–<kbd>6</kbd>, next tab is <kbd>⌃Tab</kbd>, and back
and forward are <kbd>⌘[</kbd> and <kbd>⌘]</kbd>.

| Keys | What they do |
|---|---|
| <kbd>Ctrl</kbd> <kbd>T</kbd> or <kbd>Ctrl</kbd> <kbd>K</kbd> | command bar: address, search, open tabs, actions |
| <kbd>Ctrl</kbd> <kbd>L</kbd> | edit this page's address |
| <kbd>Ctrl</kbd> <kbd>W</kbd> / <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>T</kbd> | close the tab / bring it back |
| <kbd>Ctrl</kbd> <kbd>Tab</kbd>, <kbd>Ctrl</kbd> <kbd>1</kbd>–<kbd>9</kbd> | next tab, tab by number |
| <kbd>Ctrl</kbd> <kbd>\\</kbd> | split view |
| <kbd>Ctrl</kbd> <kbd>D</kbd> | pin the tab |
| <kbd>Ctrl</kbd> <kbd>B</kbd> | fold the sidebar into a pill, and back |
| <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>A</kbd> | all tabs as pictures |
| <kbd>Alt</kbd> <kbd>1</kbd>–<kbd>6</kbd>, <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>←</kbd> <kbd>→</kbd> | spaces |
| <kbd>Ctrl</kbd> <kbd>F</kbd> | find in page |

<details>
<summary><b>All the others, and the mouse</b></summary>
<br>

| Keys | What they do |
|---|---|
| <kbd>Enter</kbd> / <kbd>Shift</kbd> <kbd>Enter</kbd> / <kbd>Esc</kbd> | while finding: the next match, the one before, done |
| <kbd>Ctrl</kbd> <kbd>G</kbd> / <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>G</kbd>, <kbd>F3</kbd> / <kbd>Shift</kbd> <kbd>F3</kbd> | the same from anywhere in the page |
| <kbd>Alt</kbd> <kbd>←</kbd> <kbd>→</kbd>, <kbd>Ctrl</kbd> <kbd>R</kbd> | back, forward, reload |
| <kbd>Ctrl</kbd> <kbd>+</kbd> <kbd>-</kbd> <kbd>0</kbd> | zoom in, out, back to 100% |
| <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>C</kbd> | copy the address |
| <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>L</kbd> | light or dark |
| <kbd>←</kbd> <kbd>→</kbd> <kbd>↑</kbd> <kbd>↓</kbd>, <kbd>Enter</kbd>, <kbd>Ctrl</kbd> <kbd>W</kbd>, <kbd>Esc</kbd> | among all tabs: move, open, close the marked one, go back |

Hold the right button on a page, draw an L, down and then right, and let go: the tab closes. That is why a page's
right-click menu opens only when the button comes up. <kbd>Esc</kbd> calls a line off.

Right click a tab, a page, or the name or dot of a space for what else can be done with it. Double click the name of a
space to change it. Some pages have a right-click menu of their own; with <kbd>Shift</kbd> lood's opens instead.

</details>

## What it can't do yet

- **Some heavy pages are slow.** Scripts are interpreted, not compiled. Of ten well-known sites we measured on an M1 Pro,
  all showed their first content within about 1.5 seconds, and eight had settled within 6. A newspaper's front page took 9,
  a shop's 21.
- **No sound, no video, no WebGL.**
- **No downloads**, and the buttons that open a file, date or color picker do nothing.
- **Some "Sign in with ..." buttons don't work.** They open a small window that has to answer the page that opened it,
  and in lood it can't yet.
- **What big web apps keep in IndexedDB** is gone when their tab closes.
- **No input methods** for Chinese, Japanese and the like.
- **Some sites take it for a robot** and show a check it can't pass.

## How it is made

<p align="center">
  <img src="docs/media/how.svg" width="100%" alt="The window, lood, talks to one lood-page process for each tab over a Unix socket. Clicks, keys and the wheel go to the page; pictures, title and icon come back. All pages send their requests to one lood-net, which has the sign-ins, the cache and the connections for every tab, and talks to the web.">
</p>

Three programs, which talk over Unix sockets: `lood` is the window, each tab has a `lood-page` of its own, and one
`lood-net` asks the web for all of them and keeps what signs you in. When `lood-net` dies, the window starts another one
and the pages go on. The window also needs another version of Blood than the other two: the engine only builds with
0.0.21, and the `ui` package needs 0.0.27.

| Where | What |
|---|---|
| [`shell/`](shell) | the window: tabs, spaces, command bar, color and motion |
| [`engine/page/`](engine/page) | one page, in a process of its own |
| [`engine/keeper/`](engine/keeper) | `lood-net`: the network and the sign-ins of all pages |
| [`engine/link/`](engine/link) | what the pages and `lood-net` say to each other |
| [`engine/patches/`](engine/patches), [`shell/patches/`](shell/patches) | what lood changes in the engine and in `ui` |
| [`docs/protocol.md`](docs/protocol.md) | what the window says to the other two, and they to it |
| [`tools/`](tools) | building, installing, and trying a page without a window or all of it on a display of its own |

### Working on it

`tools/build.sh window` builds only the window, which takes seconds, and `tools/build.sh net` only `lood-net`, which takes
about a minute. `--dev` skips optimization. `lood-net` stays for ten seconds after the last window has closed, so wait
that long before you try a new one.

The small "i" at the lower left tells which build the window is from: the number of commits in it, with a "+" when
something wasn't committed, and the last one's day and name. A click copies that. What you changed in the `vendor` folders
only counts once it is saved as patches, as below.

The engine isn't in this repository. `tools/vendor.sh` fetches it at a pinned commit into `engine/vendor/` and applies the
patches, and `tools/build.sh` does that by itself the first time. Change what you like in `engine/vendor/`, then run
`tools/patches.sh`: it writes your changes back into `engine/patches/`, which is what git keeps.
After a pull that moves the engine or `ui` to another version, the tools ask you to run `tools/vendor.sh` again. It makes
both folders anew, so save what you changed in there before you pull.

`tools/engine-tests.sh` runs the engine's tests on what is in `engine/vendor/`: the quick packages in about
three minutes, or the ones you name. `keeper` and `link` among them are `lood-net`'s own. What fails because of our
patches is listed in `engine/tests.known`.

`node tools/page-checks.mjs` opens the pages in `tools/checks/` in the page program you built and sees that forms, history,
styles, images, timers and the rest still do what they should, in about three minutes. With `--against PATH` it also
compares the pictures with those of another build, and with `--net out/lood-net` the pages go to the web through that.
Some checks count pictures a second; on a machine that is busy with other things, name one that fails and run it again by
itself.

`node tools/net-checks.mjs` tries `lood-net` with real pages, and with made-up ones that ask for too much: that sign-ins
last, also when it is killed, that signing out forgets them, and that no page takes from the others what is there for
all. It needs the page program too, and takes about a minute.

`tools/window-checks.sh` uses the whole of lood with the keyboard, on a display that nobody sees: it signs in, opens a
second tab, closes the window and comes back, loses `lood-net`, signs out of one site, in again, and out of all in two
windows, and sees each time who the sites take it for. Your own lood and its tabs aren't touched. It takes about 50
seconds, and needs `sway`, `wtype` and `grim`:

```sh
nix shell nixpkgs#sway nixpkgs#wtype nixpkgs#grim --command tools/window-checks.sh
```

<details>
<summary><b>Variables and files</b></summary>
<br>

| Variable | What it sets |
|---|---|
| `LOOD_PAGE` | the page program, if it isn't beside `lood` |
| `LOOD_NET` | the same for `lood-net` |
| `LOOD_ASSETS` | the font folder |
| `LOOD_SESSION` | the file tabs and history are kept in. Sign-ins are in the folder `profiles/` beside it, so to have others, name a file in another folder. Empty keeps none of them, but pages still go into the cache |
| `LOOD_FONTS` | extra font folders for pages, separated by `:` |

Tabs, pins, spaces and the last 500 pages you opened are in `~/.local/state/lood/session.json`, on a Mac in
`~/Library/Application Support/lood/`, with the icons of the sites beside it. A file that can't be read is put aside as
`session.json.bad`.

What signs you in is in the folder `profiles/main/` beside that file: cookies, what sites keep in `localStorage`, and
which sites want `https`. Other users can't open it, but every program you run can. What pages load is cached in
`~/.cache/lood/http/`; you can delete that folder at any time.

A second window opened beside the first starts like the very first one did, and doesn't keep its tabs. You are signed in
there too, and when you sign out in one, the other one follows.

</details>

## Thanks

lood stands on [Blood](https://github.com/anomalyco/blood) and its `ui` package, and on the
[Blood Browser](https://github.com/context-dot-dev/blood-browser) engine, all under the MIT license. The letters in the
window are [Figtree](https://github.com/erikdkennedy/figtree). Their notices are in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

The pages in the pictures belong to their makers: the [National Park Service](https://www.nps.gov/bibe/),
[ESA/Hubble](https://esahubble.org) and [ESA/Webb](https://esawebb.org) (images under CC BY 4.0),
[NixOS](https://nixos.org), [React](https://react.dev), [Vite](https://vite.dev), [Blood](https://blood-lang.org) and
[Context.dev](https://bloodbrowser.context.dev).

## License

[MIT](LICENSE). The engine, Blood and Figtree keep their own licenses, and the pages in the pictures aren't covered by it.
