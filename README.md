# UAM Cape Creator

Tiny single-page tool that turns a PNG / GIF / APNG into a UAM-ready cape.

## How

1. Open `index.html` in any modern browser.
2. **Upload** an image. PNG → static cape. GIF / APNG → animated cape.
3. Pick a **background color** (transparent pixels of the source get filled with this color).
4. Either **Download** the resulting cape, or **Upload to Imgur** and copy the link to the clipboard.
5. In UAM: *Change Cape → Pick PNG/APNG…* (or paste the Imgur link in *Apply URL*).

## Output

- Native **352×272** (PNG for static, APNG for animated). Working buffer is the same resolution — no internal 22×17 downscale, so source detail is preserved.
- UAM normalizes the rest — auto-mirrors front to back, paints the cape body region of the in-game 1024×512 texture.
- Animated capes are capped at 60 frames inside UAM.

## Positioning

The cape sheet has six faces; only the FRONT face is visible from behind the player. Uploaded images are clipped to that region (16,16)-(176,272) on the 352×272 sheet, so anything you move outside it is cropped — they won't bleed onto the sides or back.

- **Drag** with left mouse to move.
- **Scroll wheel** to zoom; the point under your cursor stays anchored.
- The bg color fills both the cape body around the front face and any empty area inside the front face if you scale the source down.

## Browser support

GIF decoding uses a self-contained parser (`gif.js`) — works on every modern browser. APNG decoding uses the WebCodecs `ImageDecoder` API (Chrome/Edge 94+, Firefox 132+, Safari 17.4+); convert to GIF or PNG if your browser is older.

## Imgur

Anonymous uploads need a free Client-ID:

1. Visit <https://api.imgur.com/oauth2/addclient>.
2. Pick *Anonymous usage without user authorization*. Skip the OAuth callback.
3. Copy the *Client ID* it gives you, paste into the *Imgur settings* panel, click *Save*.

The Client-ID is stored in `localStorage` so you only need to do this once.

## Files

- `index.html`
- `style.css` — modern dark theme
- `apng.js`   — CRC32 + chunk + zlib (`CompressionStream`) + APNG assembly
- `app.js`    — file decode (WebCodecs `ImageDecoder` for animated, `<img>` for static), bg compositing, export, Imgur upload
