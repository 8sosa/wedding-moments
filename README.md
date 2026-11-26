# Wedding Moments

Guests scan a QR code / open a link and add photos and videos (videos max 30 seconds). The couple gets one
folder (zip, grouped by guest), an auto-made collage and a vertical 9:16 highlight video.

- `/` create a wedding -> guest link + QR, and a private dashboard link
- `/g/<code>` guest upload page
- `/a/<token>` couple's dashboard (gallery, make collage/video, download zip)

## Deploy on Vercel

1. Push this repo to GitHub, then **Add New > Project** in Vercel and import it (no framework preset, no build command).
2. **Storage > Create > Blob**: choose **Public** access and tick *Add a read-write token env var*
   (this creates `BLOB_READ_WRITE_TOKEN`). Guests' files go straight from their phone to Blob.
3. **Storage / Marketplace > Neon (Postgres)**: connect it to the project (creates `DATABASE_URL`).
   Tables are created automatically on first request.
4. Optional env var `PUBLIC_URL` (e.g. `https://moments.yourdomain.com`) so links/QR use your own domain.
5. Redeploy. Open the site, create the wedding, test with your phone.

Limits worth knowing:
- Collage/video run in a function (max 300s on every plan). Default is 12 clips at 720x1280 to stay well inside that;
  raise `HIGHLIGHT_WIDTH` (e.g. 1080) or the dashboard "max items" only after testing with real footage.
- Generated and uploaded files are public-but-unguessable Blob URLs (random names), not password protected.
- Videos play in the dashboard as uploaded. Some iPhone HEVC `.mov` files will not play in Chrome/Android
  but still download and still go into the highlight video (ffmpeg converts them).

## Run locally (no accounts needed)

    npm install
    npm start        # http://localhost:3000

With no `BLOB_READ_WRITE_TOKEN` / `DATABASE_URL` it stores files in `./data/blob` and uses an embedded Postgres
(PGlite) in `./data/pg`. Same code paths as production except the storage/database drivers.

## Notes
- The 30s cap is checked in the browser and again on the server (`MAX_VIDEO_SECONDS` in server.js); an over-long
  video is deleted from storage and the guest sees a clear message.
- If you change `src/blob-client.js` run `npm run build:client` and commit `public/vendor/blob-client.js`.
- Bundled font: Gelasio (SIL OFL), used for the title cards (serverless machines have no system fonts).
