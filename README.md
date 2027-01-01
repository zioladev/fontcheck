# fontcheck 
### Part of the small utilities series. Not agentic, just useful.

Paste a URL. See which webfonts the page actually downloaded, what each one cost in bytes, and which of them drew no text when we loaded it.

**Live:** https://fontcheck-mnu3.onrender.com

A page can ask for five font files and draw its text with one. fontcheck loads the page in a real browser and tells you which is which.

## What it shows

- Total webfont payload, in KB, with one plain line on how much of it wasn't used on this page when we loaded it
- Every font file, counted once per URL: family, weights and styles, format (woff2, woff, ttf, otf), size on the wire, host, and its `cache-control` header
- A verdict for each file: **used**, **not used on this page when we loaded it**, or **couldn't tell**, with the reason
- Fonts the CSS declares but the browser never downloaded, fonts embedded in the CSS as data, and font requests that failed

## How it works

One Node process serves the page and a single API endpoint. Each check starts a fresh headless Chromium (through Playwright) with an empty cache and loads the page at 1280×800.

- **Downloaded:** every response the browser treats as a font is recorded once per URL. The size is the response body as it came over the network, HTTP headers not included. For an uncompressed file (nearly every woff2) that's the exact body received. For a compressed one it's the server's `Content-Length`, which counts the compressed bytes. If neither is available, the figure is Chromium's estimate and is marked with ≈.
- **Used:** when the page settles, fontcheck asks Chromium, through the DevTools protocol, which fonts it drew each piece of text with (including `::before` and `::after` content, so icon fonts count). Each downloaded file is matched to that list by the family and PostScript names stored inside the font file itself.
- **When names aren't enough:** some subset files have their names blanked, or several files share one name. Then fontcheck reads the family, weight and style each piece of text asked for and picks the `@font-face` the way CSS font matching does.
- **Couldn't tell:** when neither route gives a confident match (two files that differ only by character range, say), the file is marked that way instead of guessed.

Declared, downloaded and used are kept apart. A font in your CSS that the browser never fetched costs nothing and is listed separately.

## Sample page

`/sample` is a small page that asks Google Fonts for three families on purpose: one draws the text, one is downloaded by a script and never drawn, and one is declared but never downloaded. It's the first preset, so there's always a known answer to compare against.

## Safety

fontcheck only opens public `http` and `https` addresses. Chromium is forced through a small proxy inside the service that resolves every hostname itself and refuses private, loopback, link-local, reserved and cloud-metadata addresses. That applies to the URL you paste, to every redirect, and to every request the page makes, and the proxy connects to the exact address it checked. Service workers, WebRTC and downloads are off.

Three fixed test pages show the guard at work: `/sample/guard` asks for files on private and metadata addresses, and `/sample/redirect-ip` and `/sample/redirect-dns` redirect to the cloud-metadata address by IP and by hostname.

Each check has a 50-second limit and a 20 MB download cap. Checks run one at a time, with a short queue, and one per visitor.

## API

`GET /api/check?url=<url>` returns JSON:

```json
{
  "ok": true,
  "finalUrl": "https://example.com/",
  "totals": { "files": 2, "bytes": 48120, "usedBytes": 25988, "notUsedBytes": 22132, "unknownBytes": 0 },
  "fonts": [
    {
      "family": "Inter",
      "weights": ["400", "700"],
      "format": "woff2",
      "bytes": 25988,
      "verdict": "used",
      "reason": "Chromium drew text with this file."
    }
  ],
  "declaredNotDownloaded": [],
  "notes": []
}
```

`verdict` is `used`, `not-used` or `unknown`. Errors return `ok: false` with a plain-English `error`.

## Run it yourself

```bash
npm ci
npx playwright install --with-deps --only-shell chromium
npm start
# → http://localhost:3000
```

Or build the Dockerfile. `npm test` runs the address-guard, proxy and font-file tests.

## Limits, stated plainly

- It's one load, in one window size, with no clicks or scrolling. A font for a hover state, a menu, a dialog, another page or a phone layout can show as not used here and still be needed.
- Pictures and video aren't downloaded, since they don't change which fonts load.
- Text inside cross-origin frames Chromium keeps separate, and text drawn on a canvas, isn't seen.
- Chromium only. Other browsers may choose different formats or files.
- Sites that block automated browsers may show a challenge page instead of themselves.
- The free server sleeps when idle, so the first check after a quiet spell is slow.
