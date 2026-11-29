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
      <p id="status" style="margin-top:20px; color:#4ade80;"></p>
      <script>
        async function createVideo() {
          const prompt = document.getElementById('prompt').value;
          const status = document.getElementById('status');
          status.innerText = '⏳ جاري كتابة الكود بواسطة Gemini وإرساله لمصنع الرندر...';
          
          const res = await fetch('/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt })
          });
          const data = await res.json();
          if (data.success) {
            status.innerHTML = '✅ تم إرسال المهمة بنجاح!<br><br>تابع التقدم وحمّل الفيديو من تبويب Actions في GitHub:<br><a href="' + data.actionsUrl + '" target="_blank" style="color:#60a5fa;">اضغط هنا لفتح صفحة التحميل</a>';
          } else {
            status.innerText = '❌ حدث خطأ: ' + data.error;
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

    const geminiUrl = `https://googleapis.com{process.env.GEMINI_API_KEY}`;
    const geminiRes = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [{
            text: `اكتب كود HTML و CSS كامل لصفحة بمقاس 1080x1920 تحتوي على أنيميشن CSS Keyframes احترافي يعبر عن: "${prompt}". استخدم خط 'Cairo' من Google Fonts، وأرجع كود HTML الصافي فقط بدون أي شرح أو علامات markdown.`
          }]
        }]
      })
    });

    const geminiData = await geminiRes.json();
    let htmlCode = geminiData.candidates.content.parts.text;
    htmlCode = htmlCode.replace(/```html|```/g, '').trim();

    const htmlBase64 = Buffer.from(htmlCode).toString('base64');

    const owner = 'fds421885-debug'; // ⚠️ ضع اسم حسابك في GitHub هنا
    const repo = 'ai-video-factory';

    const ghRes = await fetch(`https://github.com{owner}/${repo}/actions/workflows/render.yml/dispatches`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.GITHUB_TOKEN}`,
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        ref: 'main',
        inputs: {
          job_id: jobId,
          html_base64: htmlBase64,
          width: '1080',
          height: '1920',
          fps: '30'
        }
      })
    });

    if (!ghRes.ok) {
      const errText = await ghRes.text();
      throw new Error(`GitHub Error: ${errText}`);
    }

    res.json({
      success: true,
      jobId,
      actionsUrl: `https://github.com{owner}/${repo}/actions`
    });

  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server running on port', PORT));
