# AI Video Factory — fixed

## 1) Hosting
Deploy this project as a Node.js web service (not a static-site-only deployment).
Build command: `npm install`
Start command: `npm start`
Node.js: 22 or newer.

## 2) Environment variables
Set the values from `.env.example` in your hosting provider's private environment settings:
- `GEMINI_API_KEY`: Google AI Studio API key.
- `GEMINI_MODEL`: defaults to `gemini-3.8-flash`.
- `GITHUB_TOKEN`: fine-grained token restricted to this repository.
- `GITHUB_OWNER`: repository owner.
- `GITHUB_REPO`: repository name.
- `GITHUB_BRANCH`: defaults to `main`.

Never put these values in `public/index.html`, browser JavaScript, or localStorage.
If an old token was previously entered into the browser or committed to a public repository, revoke it and create a new one.

## 3) GitHub token permissions
For the target repository, grant:
- Contents: Read and write
- Actions: Read and write

The server updates `scene.html` and dispatches `.github/workflows/render.yml`.
The workflow itself only needs read access to repository contents.

## 4) Run locally
Requires Node.js 22+.
```bash
npm install
cp .env.example .env
# Fill .env with real values; do not commit it.
npm start
```
Open `http://localhost:3000`.

## 5) Result
After generation, open the Actions run link. When the workflow succeeds, download the artifact named `rendered-video-<job_id>` from that run. Artifacts are retained for 7 days.

## Troubleshooting
- `API_KEY_INVALID` / 401: verify the Gemini API key and that it is enabled for Gemini API.
- 403 from GitHub: check token repository access and Contents/Actions permissions.
- 404 from GitHub: verify owner, repository, branch, and workflow filename.
- HyperFrames failure: open the Actions run and inspect the `Check renderer` and `Render video` logs.

## Live progress updates (added)
The browser now receives a job ID immediately and polls `/api/status/:jobId` every four seconds. The page displays the current stage while Gemini creates the scene, while the scene is uploaded, and while GitHub Actions prepares and renders the video. GitHub step status is read from the Actions API; the page intentionally does not invent a percentage during a long render step.

The workflow run is named `Video <job_id>` so the server can match the correct Actions run and report its real status. The in-memory job tracker resets if the web service restarts; in that case, start a new request. For a production multi-instance deployment, replace the in-memory Map with Redis or a database.


## 1.2.0 — Gemini connection diagnostics
- Gemini requests use the documented `https://generativelanguage.googleapis.com/v1beta/interactions` endpoint and send the API key only in the `x-goog-api-key` header.
- A request timeout and one retry for transient network failures are enabled.
- Render logs now include the safe network error code/hostname without printing the API key.
- The UI receives an actionable Arabic error instead of remaining indefinitely on the Gemini stage.

After replacing the files and deploying, check Render Logs for `[Gemini]`. Never paste the actual API key into logs or chat.
