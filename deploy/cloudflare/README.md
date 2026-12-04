# QS-VC on Cloudflare Workers

The root `wrangler.jsonc` deploys a Worker script plus the React frontend. It is
not an assets-only deployment. `/api/health` executes server-side code. Public
`/api/auth`, `/api/meetings`, `/api/recordings`, `/api/sfu` and `/ws` requests are
forwarded to the existing backend. Other API paths return JSON 404 responses.

## Deploy

1. Deploy the existing conferencing services behind one HTTPS backend origin
   with the API and WebSocket routes defined in `nginx/nginx.conf`. Media and TURN
   services still require their own reachable ports and server configuration.
2. In Cloudflare's Git-connected Worker settings, keep the repository root
   as the root directory. Under **Settings → Build → Build variables and secrets**,
   set the build variable `SKIP_DEPENDENCY_INSTALL` to `1`. Set the **Build command**
   to:

   ```sh
   npm ci --workspace=@qsvc/web --include=dev && npm run build:web
   ```

   Keep the **Deploy command** as `npx wrangler deploy`. The explicit build
   command is needed because Workers Builds does not honor Wrangler's custom
   build command. The default root install also runs the native mediasoup
   server's postinstall, which the frontend does not use. A workspace install
   still installs `mediasoup-client` and Vite's build dependencies. For a manual
   deploy from an already installed checkout, Wrangler can run its configured
   build command. Deploy the Worker and its assets together.

3. After deploying this script, add runtime variable `BACKEND_ORIGIN` under
   Settings → Variables and Secrets. Its value must be the backend HTTPS origin,
   for example `https://backend.example.com`, with no path. It must not point
   back to this Worker or another hostname routed to the same Worker.
4. Leave frontend `VITE_*_URL` overrides unset when building to use the existing
   same-origin auth, meeting-launcher and signaling paths. Existing explicit
   frontend overrides still take precedence and need a rebuild to change.
5. Allow the public frontend origin in backend CORS/WebSocket origin checks.
   Check `/api/health`, account access, meeting creation and a real meeting.

Database passwords, JWT secrets and translation credentials belong on the
existing backend services. Adding them to this Worker does not configure those
services. This gateway does not implement or migrate those services, database,
SFU or TURN, and its health endpoint does not prove backend connectivity.

The recording UI uses same-origin API requests by default. Existing explicit `VITE_RECORDING_URL` overrides must be removed or pointed at the public frontend origin before building. Admin pages retain pre-existing localhost fallbacks; set their `VITE_*_URL` values if needed. Real AWS playback remains unverified until deployment.

Local handler checks: `node --test deploy/cloudflare/worker.test.mjs`.
