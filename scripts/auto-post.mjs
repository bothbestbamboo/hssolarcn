import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { chromium } from 'playwright';

const SITE_DOMAIN = 'www.hssolar.cn';
const SITE_BRAND_SUFFIX = '宏晟光伏: 太阳能板与光伏板的生产厂家';
const AUTO_GIT_PUSH = true;
const GEMINI_PROFILE_DIR = 'D:\\gemini-auto-polish\\gemini-profile';
const GEMINI_URL = 'https://gemini.google.com/app';

const ROOT_DIR = process.cwd();
const NEWS_DIR = path.join(ROOT_DIR, 'src', 'content', 'news');
const IMAGES_DIR = path.join(ROOT_DIR, 'public', 'Uploads', 'images', '2026');
const TITLES_FILE = path.join(ROOT_DIR, 'scripts', 'titles.json');
const PROMPTS_FILE = path.join(ROOT_DIR, 'scripts', 'image-prompts.md');

fs.mkdirSync(NEWS_DIR, { recursive: true });
fs.mkdirSync(IMAGES_DIR, { recursive: true });
fs.mkdirSync(path.dirname(TITLES_FILE), { recursive: true });

function isTaskPending(item) {
  if (!item) return false;
  if (item.published === true) return false;
  if (item.published === false) return true;
  return !item.title || !item.title.trim() || !item.slug || !item.slug.trim();
}

function getBeijingDateTime() {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const bj = new Date(utc + 8 * 3600000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${bj.getFullYear()}-${pad(bj.getMonth() + 1)}-${pad(bj.getDate())} ${pad(bj.getHours())}:${pad(bj.getMinutes())}:${pad(bj.getSeconds())}`;
}

function normalizeMarkdownTildes(text) {
  return String(text || '').replace(/(?<![~\/])~(?!~)/g, '～');
}

function repairCorruptedSymbols(text) {
  if (!text) return '';
  return normalizeMarkdownTildes(
    String(text)
      .replace(/(\d+(?:\.\d+)?)\uFFFD+([CF]\b)/g, '$1°$2')
      .replace(/\uFFFD+(\d+(?:\.\d+)?\s*(?:°[CF]|mm|cm|%|W|V|A))/gi, '±$1')
      .replace(/(\d+(?:\.\d+)?)\uFFFD+(\d+(?:\.\d+)?)/g, '$1～$2')
      .replace(/\uFFFD+/g, '')
  );
}

function sanitizeChineseBody(md) {
  return repairCorruptedSymbols(md)
    .replace(/\s*\[\d+(?:[,\s，]+\d+)*\]/g, '')
    .replace(/\s*【\d+】/g, '')
    .replace(/^#\s+.*$/m, '')
    .replace(/^####+\s+(.+)$/gm, '**$1**')
    .trim();
}

function getNextArticleNumber() {
  let maxId = 78;
  for (const file of fs.readdirSync(NEWS_DIR)) {
    const match = file.match(/^news-(\d+)\.md$/i);
    if (match) maxId = Math.max(maxId, parseInt(match[1], 10));
  }
  return maxId + 1;
}

function stripJpegExif(buffer) {
  if (buffer.length < 2 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return buffer;
  const chunks = [buffer.subarray(0, 2)];
  let offset = 2;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      chunks.push(buffer.subarray(offset));
      break;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xda || marker === 0xd9) {
      chunks.push(buffer.subarray(offset));
      break;
    }
    const segmentLength = buffer.readUInt16BE(offset + 2);
    const nextOffset = offset + 2 + segmentLength;
    if (marker !== 0xe1) chunks.push(buffer.subarray(offset, nextOffset));
    offset = nextOffset;
  }
  return Buffer.concat(chunks);
}

function preparePlaceholderCover(slug) {
  for (const name of [`${slug}.JPG`, `${slug}.jpg`, `${slug}.png`]) {
    const full = path.join(IMAGES_DIR, name);
    if (fs.existsSync(full) && fs.statSync(full).size >= 5000) {
      return { imageFileName: name, imageSource: '复用已存在图片' };
    }
  }
  const placeholderName = fs.readdirSync(IMAGES_DIR).find((f) => /^placeholder\.jpe?g$/i.test(f));
  if (!placeholderName) throw new Error(`未在 ${IMAGES_DIR} 找到 placeholder.jpg，终止发布。`);

  const fileName = `${slug}.jpg`;
  const targetPath = path.join(IMAGES_DIR, fileName);
  fs.writeFileSync(targetPath, stripJpegExif(fs.readFileSync(path.join(IMAGES_DIR, placeholderName))));
  const now = new Date();
  fs.utimesSync(targetPath, now, now);
  console.log(`[占位封面] ${placeholderName} -> ${fileName}`);
  return { imageFileName: fileName, imageSource: '本地占位图（待生图替换）' };
}

async function ensureDedicatedChrome() {
  const endpoint = 'http://127.0.0.1:9222';
  try {
    const res = await fetch(`${endpoint}/json/version`);
    if (res.ok) return endpoint;
  } catch (_) {}

  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  fs.mkdirSync(GEMINI_PROFILE_DIR, { recursive: true });
  const child = spawn(
    chromePath,
    [
      '--remote-debugging-port=9222',
      `--user-data-dir=${GEMINI_PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      GEMINI_URL,
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();

  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const res = await fetch(`${endpoint}/json/version`);
      if (res.ok) return endpoint;
    } catch (_) {}
  }
  throw new Error('启动独立 Chrome 调试端口 9222 失败。');
}

function readClipboardText() {
  try {
    return execSync(
      'powershell -NoProfile -Command "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw"',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
  } catch (_) {
    return '';
  }
}

async function requestGeminiWeb(prompt, requiredMarker = '"content"') {
  const endpoint = await ensureDedicatedChrome();
  const browser = await chromium.connectOverCDP(endpoint);
  let page = null;

  try {
    const context = browser.contexts()[0];
    page = await context.newPage();
    await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(5000);

    if (page.url().includes('accounts.google.com')) {
      console.log('请在独立 Chrome 窗口中完成 Google 登录（最多等待 180 秒）...');
      await page.waitForURL((url) => !url.toString().includes('accounts.google.com'), { timeout: 180000 });
      await page.waitForTimeout(4000);
    }

    const selectors = ['div[contenteditable="true"]', '[role="textbox"]', 'rich-textarea div[contenteditable="true"]', 'textarea'];
    let inputBox = null;
    for (let round = 0; round < 8 && !inputBox; round++) {
      for (const sel of selectors) {
        const loc = page.locator(sel).last();
        if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
          inputBox = loc;
          break;
        }
      }
      if (!inputBox) await page.waitForTimeout(2000);
    }
    if (!inputBox) throw new Error('未找到网页版 Gemini 输入框。');

    await inputBox.click();
    await inputBox.fill(prompt).catch(async () => {
      await page.keyboard.insertText(prompt);
    });
    await page.waitForTimeout(600);

    const sendBtn = page.locator('button[aria-label*="Send"], button[aria-label*="发送"], button[aria-label*="Submit"]').last();
    if ((await sendBtn.count()) > 0 && (await sendBtn.isEnabled().catch(() => false))) {
      await sendBtn.click();
    } else {
      await page.keyboard.press('Enter');
    }

    console.log('[网页版 Gemini] 提示词已发送，等待生成（约 30~120 秒）...');
    await page.waitForTimeout(15000);

    const startTime = Date.now();
    let lastCodeText = '';
    let stableRounds = 0;

    while (Date.now() - startTime < 240000) {
      await page.waitForTimeout(3000);
      let currentCodeText = '';
      const codeCount = await page.locator('pre code, code').count();
      if (codeCount > 0) {
        currentCodeText = (await page.locator('pre code, code').nth(codeCount - 1).innerText().catch(() => '')).trim();
      }
      if (!currentCodeText) {
        const bodyText = (await page.locator('body').innerText().catch(() => '')).trim();
        if (bodyText.includes(requiredMarker)) currentCodeText = bodyText;
      }
      if (currentCodeText.length > 300 && currentCodeText === lastCodeText) {
        stableRounds += 1;
        if (stableRounds >= 3) break;
      } else {
        lastCodeText = currentCodeText;
        stableRounds = 0;
      }
    }

    const copyBtn = page.locator('button[aria-label*="Copy"], button[aria-label*="复制"]').last();
    if ((await copyBtn.count()) > 0 && (await copyBtn.isVisible().catch(() => false))) {
      await copyBtn.click().catch(() => {});
      await page.waitForTimeout(500);
      const clipText = readClipboardText();
      if (clipText && clipText.includes(requiredMarker)) return clipText;
    }
    if (lastCodeText && lastCodeText.includes(requiredMarker)) return lastCodeText;
    throw new Error('未能从网页版 Gemini 提取到有效 JSON。');
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

function extractJsonObject(rawText) {
  let cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  return JSON.parse(cleaned);
}

function buildPrompt(rawTitle, existingTitles) {
  const topicInstruction =
    rawTitle && rawTitle.trim() !== ''
      ? `本次指定的参考标题是：《${rawTitle.trim()}》。请围绕该主题展开，并对标题进行GEO优化，确保核心关键词位于最靠前的位置。`
      : `当前待发布选题为空。请结合宏晟光伏（官网：${SITE_DOMAIN}）自主拟定一个高搜索需求的中文光伏专业选题，避开历史标题：[${existingTitles.slice(-25).join('、')}]，核心关键词前置。`;

  return `
你是一位深耕中国光伏制造与电站工程领域的资深行业专家兼GEO内容主编，服务于 ${SITE_DOMAIN}（${SITE_BRAND_SUFFIX}）。

${topicInstruction}

请严格按以下要求创作一篇约 1800 字的中文深度博文：
1. GEO 优化：采用“结论前置、事实清晰、参数表格化”写法。开头第一段直接给出明确结论，正文包含 1~2 个规范的 Markdown 参数对比表格。
2. 先内部构思提纲再写作，绝对不要在正文中输出提纲。
3. 纯净排版：严禁出现 [1]、[2]、[来源]、脚注等任何引用标记；数值区间一律使用中文全角波浪号“～”（如 22.5%～23.2%），严禁使用英文半角 ~。
4. 语言禁令：正文中禁止出现“首先”、“其次”、“最后”、“总之”、“综上所述”；正文不要重复输出 H1 主标题，只用 ## 和简短 ### 组织小节，不用 ####；去 AI 腔，高信息密度，多用光伏专业术语（转换效率、衰减率、温度系数、BOS成本、LCOE、N型TOPCon、双面率等）。
5. 摘要与 SEO：optimizedTitle 核心关键词前置（不带网站后缀）；summary 110～150 字；keywords 1～3 个中文核心词，英文逗号分隔。
6. 封面图提示词（16:9）：同时输出中文画面描述 coverPrompt 和 60～100 词纯英文摄影级提示词 coverPromptEn（强调 "no text, no words, no letters, no watermark"）。

CRITICAL OUTPUT RULE：
只能输出一个合法的 JSON 代码块（\`\`\`json ... \`\`\`），不要有任何额外说明文字：
{
  "optimizedTitle": "核心关键词前置的优化后标题",
  "summary": "110～150字文章核心摘要",
  "keywords": "核心关键词1, 核心关键词2",
  "coverPrompt": "16:9比例的中文封面图画面描述",
  "coverPromptEn": "Wide-angle 16:9 commercial industrial photography of ..., photorealistic, no text, no watermark",
  "content": "约1800字Markdown纯正文（不含Frontmatter和H1，含参数表格，无引用标记，无禁用词）"
}
`.trim();
}

function pushToGitHub(slug) {
  try {
    console.log('[Git] 正在提交并推送到 GitHub...');
    execSync('git add .', { stdio: 'inherit' });
    const status = execSync('git status --porcelain', { encoding: 'utf8' }).trim();
    if (status) execSync(`git commit -m "chore(blog): auto publish ${slug}"`, { stdio: 'inherit' });
    execSync('git pull --rebase', { stdio: 'inherit' });
    execSync('git push', { stdio: 'inherit' });
    console.log('[Git] 推送成功！');
  } catch (err) {
    console.error('[Git] 自动推送失败，可稍后手动推送：', err.message);
  }
}

async function main() {
  let titlesList = fs.existsSync(TITLES_FILE) ? JSON.parse(fs.readFileSync(TITLES_FILE, 'utf-8')) : [];
  let targetIndex = titlesList.findIndex(isTaskPending);
  if (targetIndex === -1) {
    titlesList.push({ title: '', slug: '', published: false });
    targetIndex = titlesList.length - 1;
  }

  const currentTask = titlesList[targetIndex];
  const seedTitle = (currentTask.title || currentTask.topicHint || currentTask.topic || '').trim();
  const nextId = getNextArticleNumber();
  const slug = `news-${nextId}`;
  const mdFileName = `${slug}.md`;
  const mdFilePath = path.join(NEWS_DIR, mdFileName);
  const existingTitles = titlesList.filter((i) => !isTaskPending(i) && i.title).map((i) => i.title.trim());

  console.log(`[准备生成] ${SITE_DOMAIN} | ${mdFileName} | 标题: ${seedTitle || '自动选题'}`);
  const prompt = buildPrompt(seedTitle, existingTitles);

  let articleData = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      console.log(`[网页版 Gemini] 第 ${attempt}/2 次尝试...`);
      const rawText = await requestGeminiWeb(prompt, '"content"');
      const obj = extractJsonObject(rawText);
      if (!obj.content || obj.content.trim().length < 400) throw new Error('正文过短或缺少 content');
      if (String(obj.optimizedTitle || '').includes('核心关键词前置的优化后标题')) throw new Error('检测到模板占位词');
      articleData = obj;
      break;
    } catch (err) {
      console.warn(`[网页版 Gemini] 第 ${attempt} 次失败: ${err.message}`);
    }
  }
  if (!articleData) throw new Error('网页版 Gemini 生成失败，终止发布。');

  const { imageFileName, imageSource } = preparePlaceholderCover(slug);
  const imageFrontmatterPath = `/Uploads/images/2026/${imageFileName}`;

  const rawTitle = repairCorruptedSymbols(
    (articleData.optimizedTitle || articleData.title || seedTitle || `光伏组件技术与应用解析（${nextId}）`).trim()
  );
  const finalSummary = repairCorruptedSymbols((articleData.summary || rawTitle).replace(/\r?\n+/g, ' ').trim());
  const finalKeywords = repairCorruptedSymbols((articleData.keywords || '光伏组件').replace(/\r?\n+/g, ' ').trim());
  const cleanBody = sanitizeChineseBody(articleData.content);
  const publishDate = getBeijingDateTime();
  const usedModel = 'gemini-web-account';

  const markdownContent = [
    '---',
    `id: ${nextId}`,
    'type: "news"',
    `title: ${JSON.stringify(rawTitle)}`,
    `date: "${publishDate}"`,
    `image: "${imageFrontmatterPath}"`,
    `summary: ${JSON.stringify(finalSummary)}`,
    `seoTitle: ${JSON.stringify(`${rawTitle} - ${SITE_BRAND_SUFFIX}`)}`,
    `description: ${JSON.stringify(finalSummary)}`,
    `keywords: ${JSON.stringify(finalKeywords)}`,
    '---',
    '',
    cleanBody,
    '',
  ].join('\n');

  fs.writeFileSync(mdFilePath, markdownContent, 'utf-8');
  console.log(`[博文已保存] src/content/news/${mdFileName}`);

  titlesList[targetIndex] = {
    title: rawTitle,
    slug,
    published: true,
    model: usedModel,
  };
  fs.writeFileSync(TITLES_FILE, JSON.stringify(titlesList, null, 2) + '\n', 'utf-8');

  const promptEntry = [
    '',
    `### ${slug} | ${rawTitle}`,
    `- **生成时间**：${publishDate}（文本模型：\`${usedModel}\`）`,
    `- **配图来源**：\`${imageSource}\``,
    `- **对应博文**：\`src/content/news/${mdFileName}\``,
    `- **图片路径**：\`public/Uploads/images/2026/${imageFileName}\``,
    '- **中文画面描述**：',
    `  > ${repairCorruptedSymbols(articleData.coverPrompt || '').trim()}`,
    '- **英文生图提示词（16:9）**：',
    `  > ${repairCorruptedSymbols(articleData.coverPromptEn || '').trim()}`,
    '',
    '---',
    '',
  ].join('\n');

  fs.appendFileSync(PROMPTS_FILE, promptEntry, 'utf-8');

  if (AUTO_GIT_PUSH) pushToGitHub(slug);
}

main().catch((err) => {
  console.error('自动发文任务执行失败:', err);
  process.exit(1);
});
