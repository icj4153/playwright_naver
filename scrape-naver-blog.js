const { chromium } = require('playwright');
const dotenv = require('dotenv');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');
const os = require('os');

dotenv.config({ path: path.resolve(process.cwd(), '.env') });
const TESSERACT_PATH = process.env.TESSERACT_PATH || 'C:\\Program Files\\Tesseract-OCR\\tesseract.exe';

function findPhones(text) {
  if (!text) return [];
  const normalized = text.replace(/\./g, '-');
  const matches = normalized.match(/\b\d{2,4}[-]?\d{3,4}[-]?\d{4}\b/g) || [];
  const cleaned = matches.map((m) => m.replace(/--+/g, '-'));
  return Array.from(new Set(cleaned));
}

async function scrape({ keyword, startPage = 1, endPage = 4, delayMs = 1500 }) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    locale: 'ko-KR',
  });
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(45000);
  const all = [];

  for (let pageNo = startPage; pageNo <= endPage; pageNo++) {
    const url = `https://section.blog.naver.com/Search/Post.naver?pageNo=${pageNo}&rangeType=ALL&orderBy=sim&keyword=${encodeURIComponent(
      keyword
    )}`;

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch (err) {
      console.warn(`page ${pageNo}: navigation failed (${err.message})`);
      continue;
    }

    await page.waitForTimeout(delayMs);

    const rows = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('a.desc_inner'));
      const results = [];

      for (const link of items) {
        const box = link.closest('.desc') || link.parentElement;
        const wrapper =
          link.closest('.search_item') ||
          link.closest('.list_search') ||
          link.closest('.list_inner') ||
          link.closest('.item') ||
          link.closest('li') ||
          link.closest('article') ||
          link.closest('div');

        const snippetEl =
          box?.querySelector('.text') ||
          wrapper?.querySelector('.text') ||
          link.closest('div')?.querySelector('.text');
        const authorEl =
          wrapper?.querySelector('.author .name_author') ||
          wrapper?.querySelector('.author') ||
          link.closest('.desc')?.parentElement?.querySelector('.author');
        const dateEl = wrapper?.querySelector('.date') || wrapper?.querySelector('.datetime');

        const row = {
          title: link.textContent.trim(),
          url: link.href,
          snippet: snippetEl?.textContent?.trim() || '',
          author: authorEl?.textContent?.trim() || '',
          date: dateEl?.textContent?.trim() || '',
        };

        results.push(row);
      }

      const deduped = [];
      const seen = new Set();
      for (const row of results) {
        if (!row.url || seen.has(row.url)) continue;
        seen.add(row.url);
        deduped.push(row);
      }

      return deduped;
    });

    console.log(`page ${pageNo}: ${rows.length} posts`);
    all.push(...rows);
  }

  await browser.close();
  return all;
}

function downloadImage(url, dest) {
  return new Promise((resolve, reject) => {
    const fileStream = fs.createWriteStream(dest);
    https
      .get(url, (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        res.pipe(fileStream);
        fileStream.on('finish', () => fileStream.close(resolve));
      })
      .on('error', reject);
  });
}

function ocrImage(filePath) {
  return new Promise((resolve, reject) => {
    execFile(
      TESSERACT_PATH,
      [filePath, 'stdout', '-l', 'eng+kor', '--psm', '6', '-c', 'tessedit_char_whitelist=0123456789-'],
      { encoding: 'utf8' },
      (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout.replace(/\s+/g, ' ').trim());
      }
    );
  });
}

async function extractPhonesWithGemini(text) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !text) return { phones: [], source: 'none' };
  try {
    const prompt = `다음 텍스트에서 전화번호로 보이는 문자열(휴대폰/유선, 숫자와 하이픈)만 JSON 배열로 답하세요. 한국 번호만, 공백·문자 제거 후. 없으면 []만.\n텍스트: """${text}"""\n응답 예: ["010-1234-5678"]`;
    const modelName = 'models/gemini-2.5-flash'; // from ListModels
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/${modelName}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
        }),
      }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`);
    const data = await res.json();
    const resp =
      data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n').trim() || '';
    const match = resp.match(/\[.*\]/s);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        const list = Array.isArray(parsed) ? parsed : [];
        const cleaned = list.map((m) => String(m).replace(/\s+/g, '').replace(/--+/g, '-'));
        return { phones: Array.from(new Set(cleaned)), source: 'gemini' };
      } catch (_) {
        // fall through to regex
      }
    }
    // fallback: regex 추출
    const fromRegex = findPhones(resp);
    return { phones: fromRegex, source: 'gemini' };
  } catch (err) {
    console.warn('Gemini extraction failed:', err.message);
    return { phones: [], source: 'gemini-error' };
  }
}

async function extractContactsFromPost(postUrl, { limitImages = 15 } = {}) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ locale: 'ko-KR' });
  await page.goto(postUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);

  const frame = page.frames().find((f) => f.url().includes('PostView'));
  if (!frame) {
    await browser.close();
    return { contacts: [], tested: [], source: 'none' };
  }

  // 1) 본문 텍스트: Gemini → 정규식 보조
  const bodyText = await frame.$eval('body', (el) => el.innerText || '');
  const gemText = await extractPhonesWithGemini(bodyText);
  if (gemText.phones.length) {
    await browser.close();
    return { contacts: gemText.phones, tested: [], source: 'gemini-text' };
  }
  const textContacts = findPhones(bodyText);
  if (textContacts.length) {
    await browser.close();
    return { contacts: textContacts, tested: [], source: 'text' };
  }

  // 2) 이미지 OCR
  const imgUrls = await frame.$$eval('img', (imgs) => imgs.map((i) => i.src));
  const candidates = imgUrls
    .filter((u) => u.includes('postfiles'))
    .slice(0, limitImages)
    .map((u) => u.replace(/type=[^&]+/, 'type=w2'));

  const contacts = new Set();
  const tested = [];
  const ocrTexts = [];

  for (const [idx, url] of candidates.entries()) {
    const tmpFile = path.join(os.tmpdir(), `naver_ocr_${Date.now()}_${idx}.jpg`);
    try {
      await downloadImage(url, tmpFile);
      const text = await ocrImage(tmpFile);
      tested.push({ url, text });
      ocrTexts.push(text);
      findPhones(text).forEach((m) => contacts.add(m));
    } catch (err) {
      // ignore per-image errors
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  }

  // 2-1) OCR 텍스트를 Gemini로 재판단
  if (ocrTexts.length && !contacts.size) {
    const gemFromOcr = await extractPhonesWithGemini(ocrTexts.join('\n'));
    gemFromOcr.phones.forEach((p) => contacts.add(p));
    if (contacts.size) {
      await browser.close();
      return { contacts: Array.from(contacts), tested, source: 'gemini-ocr' };
    }
  }

  await browser.close();
  return { contacts: Array.from(contacts), tested, source: contacts.size ? 'ocr' : 'none' };
}

(async () => {
  const data = await scrape({ keyword: '감귤 직거래', startPage: 1, endPage: 1 });

  // 각 결과에 대해 연락처 추출
  const enriched = [];
  for (const item of data) {
    console.log(`\nExtracting contacts for: ${item.url}`);
    const { contacts, source } = await extractContactsFromPost(item.url);
    enriched.push({
      name: item.title,
      url: item.url,
      contact: contacts,
      contact_source: source,
    });
  }

  fs.writeFileSync('results.json', JSON.stringify(enriched, null, 2), 'utf8');
  console.log(`Saved ${enriched.length} items with contacts to results.json`);
})();
