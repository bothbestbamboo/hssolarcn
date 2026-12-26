import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const SITE_DOMAIN = 'www.hssolar.cn';
const SITE_BRAND_SUFFIX = '宏晟光伏: 太阳能板与光伏板的生产厂家';
const AUTO_GIT_PUSH = true;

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

function cleanSingleLine(val) {
  return String(val || '')
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/\s*```$/g, '')
    .replace(/^["'“”`]+|["'“”`]+$/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function requestGeminiWeb(prompt, requiredMarker = '[[BODY]]') {
  const { requestGeminiWeb: sharedRequest } = await import('file:///D:/gemini-auto-polish/gemini-web-client.mjs');
  return await sharedRequest(prompt, requiredMarker, process.cwd());
}

function extractJsonObjectFallback(rawText) {
  let cleaned = String(rawText || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  return JSON.parse(cleaned);
}

function parseArticleResponse(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^\s*```(?:markdown|md|text|txt)?\s*\r?\n/i, '')
    .replace(/\r?\n```\s*$/g, '')
    .trim();

  // 主格式 [[KEY]]，同时兼容被 Markdown 吞字后的 =KEY= / ===KEY=== / @@KEY@@
  const headerRegex =
    /^[ \t]*(?:#+\s*)?(?:\*\*|__)?(?:\[\[|={1,3}|@@)\s*(TITLE|OPTIMIZED_TITLE|SUMMARY|KEYWORDS|COVER_PROMPT|COVER_PROMPT_EN|BODY|CONTENT|END)\s*(?:\]\]|={1,3}|@@)(?:\*\*|__)?[ \t]*(.*)$/gim;

  const matches = [...cleaned.matchAll(headerRegex)];
  if (matches.length > 0) {
    const sections = {};
    for (let i = 0; i < matches.length; i++) {
      const key = matches[i][1].toUpperCase();
      if (key === 'END') break;
      const inlineVal = (matches[i][2] || '').trim();
      const contentStart = matches[i].index + matches[i][0].length;
      const contentEnd = i + 1 < matches.length ? matches[i + 1].index : cleaned.length;
      const blockVal = cleaned.slice(contentStart, contentEnd).trim();
      sections[key] = [inlineVal, blockVal].filter(Boolean).join('\n').trim();
    }

    const titleText = cleanSingleLine(sections.TITLE || sections.OPTIMIZED_TITLE || '');
    const bodyText = (sections.BODY || sections.CONTENT || '')
      .replace(/\r?\n```\s*$/g, '')
      .trim();

    if (titleText && bodyText) {
      return {
        optimizedTitle: titleText,
        summary: cleanSingleLine(sections.SUMMARY || ''),
        keywords: cleanSingleLine(sections.KEYWORDS || ''),
        coverPrompt: cleanSingleLine(sections.COVER_PROMPT || ''),
        coverPromptEn: cleanSingleLine(sections.COVER_PROMPT_EN || ''),
        content: bodyText,
      };
    }
  }

  // 兜底兼容：若模型偶发仍输出 JSON，自动解析
  const obj = extractJsonObjectFallback(cleaned);
  return {
    optimizedTitle: cleanSingleLine(obj.optimizedTitle || obj.title || ''),
    summary: cleanSingleLine(obj.summary || obj.description || ''),
    keywords: cleanSingleLine(obj.keywords || ''),
    coverPrompt: cleanSingleLine(obj.coverPrompt || ''),
    coverPromptEn: cleanSingleLine(obj.coverPromptEn || ''),
    content: String(obj.content || obj.body || '').trim(),
  };
}

function buildPrompt(rawTitle, existingTitles) {
  const topicInstruction =
    rawTitle && rawTitle.trim() !== ''
      ? `本次指定的参考标题是：《${rawTitle.trim()}》。请围绕该主题展开写作，并对标题做 GEO 优化，使核心关键词位于最靠前的位置。`
      : `当前待发布选题为空。请结合宏晟光伏（官网：${SITE_DOMAIN}）自主拟定一个高搜索需求的中文光伏专业选题，避开历史标题：[${existingTitles.slice(-25).join('、')}]，核心关键词前置。`;

  return `
你是一位深耕中国光伏制造与电站工程领域的资深行业编辑兼 GEO 内容顾问，正在为 ${SITE_DOMAIN}（${SITE_BRAND_SUFFIX}）撰写一篇约 1800 字的中文技术博文。

${topicInstruction}

写作规范：
1. GEO 结构：采用“结论前置、事实清晰、参数表格化”的写法。开头第一段直接给出明确结论，正文包含 1～2 个规范的 Markdown 参数对比表格。
2. 跳过大纲展示：在内部构思好框架后直接进入正文写作，不输出提纲。
3. 排版细节：不添加 [1]、[2]、[来源] 或脚注等引用标记；数值区间统一使用中文全角波浪号“～”（如 22.5%～23.2%），不使用英文半角 ~。
4. 标题与语风：正文不重复输出 H1 主标题，仅使用 ## 和简短 ### 组织层级，不用 ####；行文专业务实、高信息密度，结合光伏行业术语（转换效率、衰减率、温度系数、BOS成本、LCOE、N型TOPCon、双面率等），避免“首先、其次、最后、总之、综上所述”等套话。
5. 元数据要求：标题不带网站后缀且核心关键词前置；摘要 110～150 字；关键词 1～3 个中文核心词，用英文逗号分隔。
6. 封面图提示词（16:9）：提供单行中文画面描述和 60～100 词纯英文摄影级提示词（画面纯净，末尾带 "no text, no words, no letters, no watermark"）。

输出格式：
请直接按下方分段标记以纯文本输出，不要使用 JSON 格式：

[[TITLE]]
核心关键词前置的优化后标题
[[SUMMARY]]
110～150字文章核心摘要
[[KEYWORDS]]
核心关键词1, 核心关键词2
[[COVER_PROMPT]]
16:9比例的单行中文封面图画面描述
[[COVER_PROMPT_EN]]
Wide-angle 16:9 commercial industrial solar photography, photorealistic, high resolution, no text, no words, no letters, no watermark
[[BODY]]
约1800字Markdown纯正文（不含Frontmatter和H1，含1～2个Markdown参数对比表格）
[[END]]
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
      const rawText = await requestGeminiWeb(prompt, '[[BODY]]');
      const obj = parseArticleResponse(rawText);
      if (!obj.content || obj.content.trim().length < 400) throw new Error('正文过短或缺少正文内容');
      if (
        String(obj.optimizedTitle || '').includes('核心关键词前置的优化后标题') ||
        String(obj.content || '').includes('约1800字Markdown纯正文')
      ) {
        throw new Error('检测到模板占位词');
      }
      articleData = obj;
      break;
    } catch (err) {
      console.warn(`[网页版 Gemini] 第 ${attempt} 次失败: ${err.message}`);
      if (err.code === 'PREFLIGHT_FAILED' || err.code === 'QUOTA_LIMIT') {
        throw err;
      }
    }
  }
  if (!articleData) throw new Error('网页版 Gemini 生成失败，终止发布。');

  const { imageFileName, imageSource } = preparePlaceholderCover(slug);
  const imageFrontmatterPath = `/Uploads/images/2026/${imageFileName}`;

  const rawTitle = repairCorruptedSymbols(
    (articleData.optimizedTitle || seedTitle || `光伏组件技术与应用解析（${nextId}）`).trim()
  );
  const finalSummary = repairCorruptedSymbols((articleData.summary || rawTitle).replace(/\r?\n+/g, ' ').trim());
  const finalKeywords = repairCorruptedSymbols((articleData.keywords || '光伏组件').replace(/\r?\n+/g, ' ').trim());
  const cleanBody = sanitizeChineseBody(articleData.content);
  const coverPromptZh = repairCorruptedSymbols(
    cleanSingleLine(articleData.coverPrompt || `16:9 现代光伏电站与高效太阳能组件实景摄影，晴朗自然光，无文字无水印`)
  );
  const coverPromptEn = repairCorruptedSymbols(
    cleanSingleLine(
      articleData.coverPromptEn ||
        'Wide-angle 16:9 commercial industrial photography of high-efficiency monocrystalline solar photovoltaic panels installed on a modern factory rooftop under crisp daylight, clean engineering aesthetic, photorealistic, sharp focus, no text, no words, no letters, no watermark'
    )
  );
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
    `seoTitle: ${JSON.stringify(`${rawTitle} -${SITE_BRAND_SUFFIX}`)}`,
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
    `  > ${coverPromptZh}`,
    '- **英文生图提示词（16:9）**：',
    `  > ${coverPromptEn}`,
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
