const express = require('express');
const app = express();
app.use(express.json());

app.get('/', (req, res) => {
  res.send(`
    <html dir="rtl" lang="ar">
    <body style="font-family: sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; background: #121212; color: white;">
      <h2>🎬 مصنع الفيديو بالذكاء الاصطناعي</h2>
      <textarea id="prompt" rows="4" style="width:100%; padding:10px; border-radius:8px;" placeholder="اكتب فكرة الفيديو هنا..."></textarea>
      <br><br>
      <button onclick="createVideo()" style="padding:12px 24px; background:#2563eb; color:white; border:none; border-radius:8px; cursor:pointer; font-size:16px;">إنشاء الفيديو الآن</button>
      <p id="status" style="margin-top:20px; color:#4ade80; line-height:1.6;"></p>
      <script>
        async function createVideo() {
          const prompt = document.getElementById('prompt').value;
          const status = document.getElementById('status');
          status.innerText = '⏳ جاري كتابة الكود بواسطة Gemini وإرساله لمصنع الرندر...';
          
          try {
            const res = await fetch('/generate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ prompt })
            });
            const data = await res.json();
            if (data.success) {
              status.innerHTML = '✅ تم إرسال المهمة بنجاح!<br><br>تابع التقدم وحمّل الفيديو من هنا:<br><a href="' + data.actionsUrl + '" target="_blank" style="color:#60a5fa; font-weight:bold;">اضغط لفتح صفحة التحميل في GitHub</a>';
            } else {
              status.innerText = '❌ حدث خطأ: ' + data.error;
            }
          } catch (e) {
            status.innerText = '❌ خطأ في الاتصال: ' + e.message;
          }
        }
      </script>
    </body>
    </html>
  `);
});

app.post('/generate', async (req, res) => {
  try {
    const { prompt } = req.body;
    const jobId = Date.now().toString();
    const owner = 'fds421885-debug';
    const repo = 'ai-video-factory';
    const geminiKey = process.env.GEMINI_API_KEY;
    const githubToken = process.env.GITHUB_TOKEN;

    if (!geminiKey || !githubToken) {
      throw new Error('تأكد من إضافة GEMINI_API_KEY و GITHUB_TOKEN في إعدادات Render');
    }

    // 1. طلب الكود من Gemini باستخدام ربط النصوص الآمن (+)
    const geminiUrl = 'https://googleapis.com' + geminiKey;
    
    const geminiRes = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [{
            text: 'اكتب كود HTML و CSS كامل لصفحة بمقاس 1080x1920 تحتوي على أنيميشن CSS Keyframes احترافي يعبر عن: "' + prompt + '". استخدم خط Cairo من Google Fonts، وأرجع كود HTML الصافي فقط بدون أي شرح أو علامات markdown.'
          }]
        }]
      })
    });

    const geminiData = await geminiRes.json();
    if (!geminiRes.ok) {
      throw new Error('خطأ من Gemini: ' + (geminiData.error ? geminiData.error.message : JSON.stringify(geminiData)));
    }

    let htmlCode = geminiData.candidates[0].content.parts[0].text;
    htmlCode = htmlCode.replace(/```html|```/g, '').trim();
    const htmlBase64 = Buffer.from(htmlCode).toString('base64');

    // 2. رفع ملف scene.html مباشرة إلى المستودع
    const fileUrl = 'https://github.com' + owner + '/' + repo + '/contents/scene.html';
    let sha = undefined;
    const checkFile = await fetch(fileUrl, {
      headers: { 'Authorization': 'Bearer ' + githubToken }
    });
    if (checkFile.ok) {
      const fileData = await checkFile.json();
      sha = fileData.sha;
    }

    const uploadRes = await fetch(fileUrl, {
      method: 'PUT',
      headers: {
        'Authorization': 'Bearer ' + githubToken,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: 'Update scene ' + jobId,
        content: htmlBase64,
        sha: sha
      })
    });

    if (!uploadRes.ok) {
      const upErr = await uploadRes.json();
      throw new Error('خطأ في رفع الملف لـ GitHub: ' + upErr.message);
    }

    // 3. تشغيل مصنع الرندر في GitHub Actions
    const dispatchUrl = 'https://github.com' + owner + '/' + repo + '/actions/workflows/render.yml/dispatches';
    const ghRes = await fetch(dispatchUrl, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + githubToken,
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        ref: 'main',
        inputs: {
          job_id: jobId,
          width: '1080',
          height: '1920',
          fps: '30'
        }
      })
    });

    if (!ghRes.ok) {
      const errText = await ghRes.text();
      throw new Error('خطأ في تشغيل الرندر: ' + errText);
    }

    res.json({
      success: true,
      jobId: jobId,
      actionsUrl: 'https://github.com/' + owner + '/' + repo + '/actions'
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server running on port', PORT));
