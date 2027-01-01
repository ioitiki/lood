// The window's end of the socket to a `lood-page`, for the programs here that play the window: docs/protocol.md.

// Every field of a command, as the page expects them all.
export const blank = { op: '', url: '', from: '', site: '', policy: '', text: '', key: '', code: '', vk: 0, buttons: 0, mods: 0, seq: 0, button: 0,
  count: 0, x: 0, y: 0, dx: 0, dy: 0, w: 0, h: 0, scale: 1, value: 0, at: 0, on: false, hush: false }

export function packed(cmd) {
  const body = Buffer.from(JSON.stringify({ ...blank, ...cmd }))
  const head = Buffer.alloc(5)
  head.writeUInt32LE(body.length, 0)
  head[4] = 1
  return Buffer.concat([head, body])
}

// Cuts a stream of bytes into frames that begin with the length of their body. `head` is how long what stands before
// the body is, and `got` is called with all of a frame.
export function frames(head, got) {
  let chunks = [], have = 0
  return (d) => {
    chunks.push(d)
    have += d.length
    while (have >= head) {
      if (chunks[0].length < head) chunks = [Buffer.concat(chunks)]
      const need = head + chunks[0].readUInt32LE(0)
      if (have < need) break
      const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
      chunks = all.length > need ? [all.subarray(need)] : []
      have -= need
      got(all.subarray(0, need))
    }
  }
}
