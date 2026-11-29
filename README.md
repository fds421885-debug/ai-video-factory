# استوديو الفيديو (Remotion)

- الواجهة: محادثة + معاينة حيّة (نفس قوالب الرندر النهائي) + رفع صور/صوت/فيديو.
- الذكاء الاصطناعي (Gemini أو أي AI عبر «وضع البرومبت») يصف الفيديو بـ JSON، والخادم يتحقق منه، والقوالب في `shared/scenes.js` ترسمه.
- الرندر على GitHub Actions باستخدام Remotion (`remotion/`) ثم التحميل مباشرة من الواجهة.

## Render (الخادم)
Build: `npm install` — Start: `npm start` — Node 22.
المتغيرات: `GEMINI_API_KEY`, `GEMINI_MODEL` (اختياري، الافتراضي gemini-3.6-flash), `GITHUB_TOKEN` (Contents + Actions: read/write), `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH=main`.

## فحص
`/api/diagnose` يفحص Gemini وGitHub. `/health` يفحص الخادم فقط.

## ملفات المستودع
`server.js`, `package.json`, `public/index.html`, `shared/scenes.js`, `remotion/*`, `.github/workflows/render.yml`.
