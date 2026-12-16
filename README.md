# 家庭健康 Family Health

爸妈的药物、预约和检查报告。An Android web app (PWA) for a family's medicines, doctor appointments and test results.

- App: plain HTML/CSS/JS, no build step. Hosted on GitHub Pages.
- Data: a private Google Sheet behind an Apps Script API (`gas/`), protected by a family PIN.
- The app only records what doctors prescribe. It never suggests medicines.

Local test: `node dev/server.js` → http://localhost:5190/?mock (test PIN 123456, fake data).
