# Wedding Moments

Guests scan a QR code / open a link, add photos and videos (videos max 30 seconds), and the couple gets
one folder (zip, grouped by guest), an auto-made collage and a vertical highlight video (1080x1920).

## Run
    npm install
    npm start            # http://localhost:3000   (needs ffmpeg + ffprobe installed)

Open `/` to create a wedding. You get:
- **Guest link + QR** (`/g/<code>`) to share with guests
- **Private dashboard** (`/a/<token>`) to view uploads, make the collage/video, download the zip

## Settings (env vars)
- `PORT` (default 3000)
- `PUBLIC_URL` e.g. `https://moments.yourdomain.com` so generated links/QR use your real domain
- `DATA_DIR` where uploads and the database live (use a persistent disk)

## Hosting
Needs a real server with ffmpeg and a persistent disk (a small VPS, Railway, Render or Fly with a volume).
It will NOT work on Netlify/Vercel serverless (no ffmpeg, no persistent files, upload size limits).
Put it behind HTTPS (guests' phones need it for uploads).

## Notes
- The 30s cap is enforced in the browser (friendly message) and again on the server (`MAX_VIDEO_SECONDS` in server.js).
- Anyone with the guest link can upload; anyone with the dashboard link can see everything. Keep the dashboard link private.
