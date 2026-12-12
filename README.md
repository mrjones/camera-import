# Camera Photos

A single static web page that copies photos from a camera (or SD card) into
Google Photos, and offers to clear old, already-saved photos off the camera
when it gets full. Works in Chrome on macOS and ChromeOS. There is no server:
the browser talks to Google Photos directly.

## How the kids use it

1. Plug in the camera and open the page in Chrome.
2. **Sign in with Google** (their own account).
3. **Get photos from my camera**. The first time, pick the camera (or its
   `DCIM` folder) and allow Chrome to edit files. After that the page remembers it.
4. New photos upload to a Google Photos album called "My Camera". Photos that
   are already there are skipped, whichever computer was used last time.
5. If the camera holds more than the limit (4 GB by default), the page offers
   to remove the oldest photos that Google has confirmed it stored.

`?demo` on the end of the address runs everything against a pretend camera
with no sign-in and no uploads.

## One-time setup (a grown-up, about 10 minutes)

### 1. Host the page

Any https static host works. For GitHub Pages: push this folder to a public
repo, then Settings → Pages → deploy from the `main` branch. The address will
be `https://<user>.github.io/<repo>/`.

### 2. Create the Google sign-in ID

In <https://console.cloud.google.com/>:

1. Create a project (any name).
2. APIs & Services → Library → enable **Photos Library API**.
3. APIs & Services → OAuth consent screen: user type **External**. Add the
   scopes `photoslibrary.appendonly`, `photoslibrary.readonly.appcreateddata`
   and `userinfo.profile`.
   - Leave it in **Testing** and add each child's Google address under
     **Test users** (simplest; Google asks them to re-approve every 7 days), or
   - **Publish** it without verification (they approve once, past an
     "unverified app" warning; limit of 100 users).
4. APIs & Services → Credentials → Create credentials → **OAuth client ID** →
   **Web application**. Under **Authorized JavaScript origins** add
   `https://<user>.github.io` (no path) and `http://localhost:8765` for local testing.
5. Paste the client ID into `config.js` and publish again.

If the children's accounts are supervised with Family Link, Google may ask a
parent to approve the app the first time they sign in.

## Things to know

- The camera has to appear as a drive (USB storage mode or an SD card reader).
- Uploads are stored at original quality and count against the account's storage.
- A browser cannot see how full a drive is, so "getting full" means "holds
  more than N GB of photos". Change N under "For grown-ups" on the page.
- Google only lets an app see photos that same app uploaded. The page marks
  each upload's description with `Camera import: name|size|time` and uses that
  to know what is already saved. Editing that description in Google Photos
  makes the photo upload again next time.
- A web page cannot start by itself when a camera is plugged in. Bookmark it
  or install it to the shelf/Dock (Chrome menu → Cast, save and share → Install page as app).

## Local testing

```bash
python3 -m http.server 8765 --bind 127.0.0.1
```

Then open <http://localhost:8765/?demo>.
