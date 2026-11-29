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
