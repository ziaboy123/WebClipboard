# Web Clipboard

A web page that works as a shared clipboard for the devices on a home network. Paste something on one, copy it on another.

![The clipboard page with a link, a PDF, a kept note and an image](docs/screenshot.jpg)

- Paste anywhere on the page to save text, links, screenshots or files. Dragging files in works too.
- Every open device updates straight away.
- Items are deleted after 24 hours unless marked **Keep**.
- Light and dark, phone and desktop.

## How it works

One Node server with no dependencies, plus plain HTML, CSS and JavaScript. Items are stored in a JSON index with uploads beside it, and open pages listen for changes over server-sent events.

Browsers only allow the modern clipboard API on HTTPS pages. On a plain LAN address the page uses paste events and the older copy command instead. Images are downloaded, or copied from the browser's own menu.

## Security

**There is no sign-in.** Anyone who can reach the port can read and delete everything, and traffic is not encrypted. Run it on a trusted network behind a firewall, and never expose it to the internet.

What it does protect against:

- Other websites open in the same browser: cross-site writes and DNS rebinding are refused. Use an IP address, or list your own hostname in `ALLOWED_HOSTS`.
- Uploads running as pages: only PNG, JPEG, GIF and WebP are displayed, everything else is download-only.
- `web-clipboard.service` runs it as its own user that can write only to its data folder.

## Running it

Needs Node 22 or newer.

```bash
npm start
npm test
```

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3010` | Port to listen on |
| `HOST` | `127.0.0.1` | Set to `0.0.0.0` to reach it from other devices |
| `DATA_DIR` | `data` | Where items are stored |
| `ALLOWED_HOSTS` | none | Comma-separated hostnames to accept besides IP addresses |

Limits: 5 GB per file, 10 GB and 300 items in total. Uploads are also refused if they would leave less than 5 GB free on the disk.
