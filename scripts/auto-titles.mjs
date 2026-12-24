import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ===== 核心配置（按需调整）=====
const LOW_WATERMARK = 15;              // 待发布少于 15 条时触发补货
const TARGET_ADD_COUNT = 5;            // 每次目标补充 5 条
const CANDIDATE_COUNT = 12;            // 每轮让 Gemini 生成候选数
const MAX_GENERATION_ROUNDS = 2;       // 最多补跑几轮
const MAX_PROMPT_EXISTING_TITLES = 120;// 发给 Gemini 的历史标题上限（本地查重仍覆盖 100% 全量）
const ENABLE_SEMANTIC_REVIEW = true;   // 开启二次语义查重复核
const AUTO_GIT_SYNC = true;            // 正式运行时自动 pull / commit / push
const START_AFTER_ID = 78;
const GEMINI_CLIENT_URL = 'file:///D:/gemini-auto-polish/gemini-web-client.mjs';
// ===============================

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const NEWS_DIR = path.join(ROOT_DIR, 'src', 'content', 'news');
const TITLES_FILE = path.join(ROOT_DIR, 'scripts', 'titles.json');
const TITLES_BACKUP_FILE = path.join(ROOT_DIR, 'scripts', 'titles.bak.json');
const EXISTING_TITLES_FILE = path.join(ROOT_DIR, 'scripts', 'existing-titles.json');
const DEFAULT_PROMPT_FILE = path.join(ROOT_DIR, 'scripts', 'default-prompt.md');
const DIRECTIONS_FILE = path.join(ROOT_DIR, 'scripts', 'directions.json');
const PREVIEW_FILE = path.join(ROOT_DIR, 'scripts', 'titles-preview.json');

const FORCE_RUN = process.argv.includes('--force');
const DRY_RUN = process.argv.includes('--dry-run');

// 中文光伏高频套话（计算 Bigram 前先剔除，减少误杀）
const GENERIC_PHRASES = [
  '宏晟光伏', '太阳能', '光伏',
  '选型指南', '选购指南', '选型全攻略', '选购攻略', '全面解析', '深度解析',
  '深度指南', '完整指南', '完整介绍', '全解析', '全攻略', '检查清单', '排查指南',
  '避坑指南', '筛选指南', '考察要点', '保养清单', '维护指南', '验收检查清单',
  '对比决策', '适用场景', '怎么选', '值得选吗', '值得装吗', '靠谱吗', '怎么找',
  '常见错误', '常见问题', '盘点', '详解', '指南', '攻略', '解析', '清单', '要点',
];

const STOP_TOKENS = new Set([
  'the', 'and', 'for', 'vs', 'in', 'of', 'to', 'on', 'with',
  '选型', '选购', '安装', '维护', '保养', '常见', '怎么', '如何', '什么', '哪些',
  '对比', '差异', '区别', '原因', '要求', '场景', '项目', '配置', '方案', '原理',
  '参数', '标准', '规范', '方法', '适用', '应用', '使用', '日常', '核心', '全面',
  '完整', '深度', '可以', '值得', '靠谱', '介绍', '系统',
]);

// 国内主流光伏/逆变器/储能/支架品牌库（自动检测已覆盖品牌）
const KNOWN_BRANDS = [
  '天合光能', '隆基', '晶科', '晶澳', '通威', '阿特斯', '东方日升', '正泰',
  '爱旭', '协鑫', '一道新能', '阳光电源', '华为', '固德威', '锦浪', '德业',
  '古瑞瓦特', '首航', '上能电气', '科华', '艾罗', '宁德时代', '比亚迪', '派能',
  '亿纬锂能', '海博思创', '思格', '麦田能源', '科士达', '清源科技', '迈贝特',
  '安泰新能源', '格瑞士', '仁卓',
];

// 禁用半角 ~、引用编号及中文广告违禁极限词
const BANNED_TITLE_REGEX = /(第一品牌|行业第一|全网第一|全球第一|世界第一|最好|最强|最佳|零衰减|永不起火|永久防水|绝对安全|NO\.?\s*1|#1|100%|终极指南|保证|包过)/i;

function stripBom(str) {
  return String(str || '').replace(/^\uFEFF/, '');
}

function getBeijingTimestamp() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}:${map.second}`;
}

function isTaskPending(item) {
  if (!item) return false;
  if (item.published === true) return false;
  if (item.published === false) return true;
  return !item.title || !item.title.trim() || !item.slug || !item.slug.trim();
}

function unquoteYaml(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1).replace(/\\"/g, '"').trim();
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'").trim();
  }
  return s;
}

function extractTitleFromMarkdown(content) {
  const clean = stripBom(content);
  const fmMatch = clean.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const titleLine = fmMatch[1].match(/^title:\s*(.+)$/m);
    if (titleLine) return unquoteYaml(titleLine[1]);
  }
  const h1Match = clean.match(/^#\s+(.+)$/m);
  return h1Match ? h1Match[1].trim() : '';
}

function normalizeForExact(str) {
  return String(str || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
}

// 中文字符 Bigram + 英文/数字规格词（如 topcon / hjt / mppt / spd / bipv / 48v / tuv / ul）混合分词
function tokenize(str) {
  let text = String(str || '').normalize('NFKC').toLowerCase();
  for (const phrase of GENERIC_PHRASES) {
    text = text.replaceAll(phrase.toLowerCase(), ' ');
  }

  const tokens = new Set();

  const asciiMatches = text.match(/[a-z0-9]+/g) || [];
  for (const w of asciiMatches) {
    if (w.length < 2 || STOP_TOKENS.has(w)) continue;
    if (/^20\d{2}$/.test(w)) continue;
    tokens.add(w);
  }

  const zhOnly = text
    .replace(/[^\u4e00-\u9fa5]+/g, ' ')
    .replace(/[的与和及或是在了对把被给让着了吗呢啊吧呀]/g, ' ');

  for (const seg of zhOnly.split(/\s+/)) {
    if (seg.length < 2) continue;
    for (let i = 0; i <= seg.length - 2; i++) {
      const bg = seg.slice(i, i + 2);
      if (!STOP_TOKENS.has(bg)) tokens.add(bg);
    }
  }

  return tokens;
}

function calcSimilarity(tokensA, tokensB) {
  if (tokensA.size === 0 || tokensB.size === 0) {
    return { shared: 0, jaccard: 0, overlap: 0 };
  }
  let shared = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) shared++;
  }
  const union = tokensA.size + tokensB.size - shared;
  const jaccard = union > 0 ? shared / union : 0;
  const overlap = shared / Math.min(tokensA.size, tokensB.size);
  return { shared, jaccard, overlap };
}

function scanExistingTitles(titlesList) {
  const byKey = new Map();
  let maxId = START_AFTER_ID;

  if (fs.existsSync(NEWS_DIR)) {
    const files = fs
      .readdirSync(NEWS_DIR)
      .filter((f) => /\.(md|mdx)$/i.test(f) && !/^index\.(md|mdx)$/i.test(f));
    for (const file of files) {
      const slug = file.replace(/\.(md|mdx)$/i, '');
      const m = slug.match(/^news-(\d+)$/i);
      if (m) maxId = Math.max(maxId, parseInt(m[1], 10));

      const title = extractTitleFromMarkdown(fs.readFileSync(path.join(NEWS_DIR, file), 'utf8'));
      if (title) {
        byKey.set(slug, { slug, finalTitle: title, plannedTitle: '', published: true });
      }
    }
  }

  let pendingCount = 0;
  const pendingTitles = [];
  titlesList.forEach((row, idx) => {
    const pending = isTaskPending(row);
    const rowSlug = String(row.slug || '').trim();
    const sm = rowSlug.match(/^news-(\d+)$/i);
    if (sm) maxId = Math.max(maxId, parseInt(sm[1], 10));

    const rowTitle = String(row.title || row.topicHint || row.topic || '').trim();
    if (pending) {
      pendingCount++;
      if (rowTitle) pendingTitles.push(rowTitle);
    }

    const existing = rowSlug ? byKey.get(rowSlug) : null;
    if (existing) {
      if (rowTitle && rowTitle !== existing.finalTitle) existing.plannedTitle = rowTitle;
      existing.published = !pending;
    } else {
      const key = rowSlug || `pending-${idx + 1}`;
      byKey.set(key, {
        slug: rowSlug,
        finalTitle: rowTitle,
        plannedTitle: '',
        published: !pending,
      });
    }
  });

  const dedupSet = new Set();
  for (const entry of byKey.values()) {
    if (entry.finalTitle) dedupSet.add(entry.finalTitle);
    if (entry.plannedTitle) dedupSet.add(entry.plannedTitle);
  }

  return {
    entries: Array.from(byKey.values()),
    dedupTitles: Array.from(dedupSet),
    pendingTitles,
    pendingCount,
    nextSlug: `news-${maxId + 1}`,
  };
}

function selectTitlesForPrompt(rollingTitles, priorityTitles, maxCount) {
  if (rollingTitles.length <= maxCount) return rollingTitles;

  const picked = [];
  const seen = new Set();
  const add = (t) => {
    if (!t || seen.has(t) || picked.length >= maxCount) return;
    seen.add(t);
    picked.push(t);
  };

  for (const t of priorityTitles) add(t);
  for (let i = rollingTitles.length - 1; i >= 0 && picked.length < maxCount; i--) {
    add(rollingTitles[i]);
  }
  return picked;
}

function saveExistingSnapshot(scanResult) {
  const output = {
    updatedAt: new Date().toISOString(),
    stats: {
      totalRecords: scanResult.entries.length,
      uniqueTitlesForDedup: scanResult.dedupTitles.length,
      unpublishedInQueue: scanResult.pendingCount,
      lowWatermark: LOW_WATERMARK,
      needReplenish: scanResult.pendingCount < LOW_WATERMARK,
      nextSlug: scanResult.nextSlug,
    },
    entries: scanResult.entries,
    dedupTitles: scanResult.dedupTitles,
  };
  writeJsonAtomic(EXISTING_TITLES_FILE, output);
}

function detectCoveredBrands(dedupTitles) {
  const covered = [];
  for (const brand of KNOWN_BRANDS) {
    if (dedupTitles.some((t) => t.includes(brand))) {
      covered.push(brand);
    }
  }
  return covered;
}

function loadDirections() {
  if (!fs.existsSync(DIRECTIONS_FILE)) return [];
  try {
    const data = JSON.parse(stripBom(fs.readFileSync(DIRECTIONS_FILE, 'utf8')));
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn(`[警告] 读取 directions.json 失败，将走默认兜底提示词: ${err.message}`);
    return [];
  }
}

function buildGenerationPrompt({ template, promptTitles, coveredBrands, activeDirection, candidateCount, targetCount }) {
  const extraDirection = activeDirection
    ? `优先围绕以下新选题方向规划（如该方向不足以撑起全部候选，可少量结合 A–E 分类拉开差异）：\n- 方向内容：${activeDirection.direction}`
    : '无额外指定方向，请按下方 A–E 分类交错均衡规划差异化新选题。';

  return template
    .replaceAll('{{CANDIDATE_COUNT}}', String(candidateCount))
    .replaceAll('{{TARGET_COUNT}}', String(targetCount))
    .replaceAll('{{EXTRA_DIRECTION}}', extraDirection)
    .replaceAll('{{COVERED_BRANDS}}', coveredBrands.length > 0 ? coveredBrands.join('、') : '暂无')
    .replaceAll('{{EXISTING_TITLES}}', promptTitles.join('\n'));
}

function cleanField(str) {
  return String(str || '')
    .replace(/^\*\*|\*\*$/g, '')
    .replace(/^`|`$/g, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractJsonArrayFallback(rawText) {
  let cleaned = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    const parsed = JSON.parse(cleaned.slice(firstBracket, lastBracket + 1));
    if (Array.isArray(parsed)) return parsed;
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const obj = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    const arrVal = Object.values(obj).find((v) => Array.isArray(v));
    if (arrVal) return arrVal;
  }

  throw new Error('未在模型回复中解析到有效标题行（IDEA: 类别 | 中文标题 | 差异说明）');
}

function parseCandidateLines(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const items = [];
  const seen = new Set();

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || !line.includes('|')) continue;
    if (/^\|?[\s:-]+\|[\s|:-]+$/.test(line)) continue;

    line = line
      .replace(/^[-*•]+\s*/, '')
      .replace(/^\d+[.)、]\s*/, '')
      .replace(/^\*\*|\*\*$/g, '')
      .replace(/^\|+|\|+$/g, '')
      .trim();

    line = line.replace(/^\*{0,2}IDEA\*{0,2}\s*[:：]\s*/i, '').trim();

    const parts = line.split('|').map((p) => cleanField(p));
    if (parts.length < 2) continue;

    let category = '';
    let title = '';
    let diffNote = '';

    if (/^(?:Category\s*)?([A-E])类?$/i.test(parts[0])) {
      category = parts[0].match(/([A-E])/i)[1].toUpperCase();
      title = parts[1] || '';
      diffNote = parts.slice(2).join(' | ').trim();
    } else if (parts.length >= 3 && /^(?:Category\s*)?([A-E])类?$/i.test(parts[1])) {
      category = parts[1].match(/([A-E])/i)[1].toUpperCase();
      title = parts[2] || '';
      diffNote = parts.slice(3).join(' | ').trim();
    } else {
      continue;
    }

    if (!title) continue;
    if (
      title.includes('中文标题占位示例') ||
      title.includes('Example Title Placeholder') ||
      /^(<中文标题>|中文标题|标题)$/.test(title)
    ) {
      continue;
    }

    const normKey = normalizeForExact(title);
    if (!normKey || seen.has(normKey)) continue;
    seen.add(normKey);

    items.push({ title, category, diffNote });
  }

  if (items.length > 0) return items;
  return extractJsonArrayFallback(rawText);
}

function parseReviewLines(rawText) {
  const resultMap = new Map();
  const lines = String(rawText || '').split(/\r?\n/);

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || !line.includes('|')) continue;
    if (/^\|?[\s:-]+\|[\s|:-]+$/.test(line)) continue;

    line = line
      .replace(/^[-*•]+\s*/, '')
      .replace(/^\*\*|\*\*$/g, '')
      .replace(/^\|+|\|+$/g, '')
      .trim();

    line = line.replace(/^\*{0,2}REVIEW\*{0,2}\s*[:：]\s*/i, '').trim();

    const parts = line.split('|').map((p) => cleanField(p));
    if (parts.length < 2) continue;

    const idxMatch = parts[0].match(/(\d+)/);
    if (!idxMatch) continue;
    const index = Number(idxMatch[1]);

    const decision = parts[1].toUpperCase();
    if (!/(KEEP|DROP|TRUE|FALSE|保留|剔除)/.test(decision)) continue;

    const keep = /(KEEP|TRUE|保留)/.test(decision) && !/(DROP|FALSE|剔除)/.test(decision);
    const reason = parts.slice(2).join(' | ').trim();
    if (/^(brief reason here|简短中文理由)$/i.test(reason)) continue;

    resultMap.set(index, { index, keep, reason });
  }

  if (resultMap.size > 0) return resultMap;

  const cleaned = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    if (Array.isArray(parsed.results)) {
      for (const r of parsed.results) {
        if (typeof r.index === 'number') {
          resultMap.set(r.index, {
            index: r.index,
            keep: r.keep !== false,
            reason: r.reason || '',
          });
        }
      }
    }
  }

  return resultMap;
}

function filterByHardRules(candidates, referenceTitles) {
  const refNorms = new Set(referenceTitles.map((t) => normalizeForExact(t)));
  const refTokenList = referenceTitles.map((t) => ({ title: t, tokens: tokenize(t) }));
  const accepted = [];
  const rejected = [];

  for (const item of candidates) {
    const title = String(item?.title || '').replace(/\s+/g, ' ').trim();
    if (!title) {
      rejected.push({ title: '(空)', reason: '标题为空' });
      continue;
    }
    if (!/[\u4e00-\u9fa5]/.test(title)) {
      rejected.push({ title, reason: '未包含中文字符' });
      continue;
    }
    if (title.length < 14 || title.length > 44) {
      rejected.push({ title, reason: `长度越界（${title.length} 字符，要求 14～44）` });
      continue;
    }
    if (title.includes('~')) {
      rejected.push({ title, reason: '包含半角波浪号 ~（请用全角 ～）' });
      continue;
    }
    if (/\[\d+(?:,\s*\d+)*\]/.test(title)) {
      rejected.push({ title, reason: '包含引用编号' });
      continue;
    }
    if (BANNED_TITLE_REGEX.test(title)) {
      rejected.push({ title, reason: '包含违禁极限词或夸大词' });
      continue;
    }

    const norm = normalizeForExact(title);
    if (refNorms.has(norm)) {
      rejected.push({ title, reason: '与现有标题精确重复' });
      continue;
    }

    const candTokens = tokenize(title);
    let hitTitle = '';
    let hitReason = '';
    for (const ref of refTokenList) {
      const sim = calcSimilarity(candTokens, ref.tokens);
      const minSize = Math.min(candTokens.size, ref.tokens.size);
      if (sim.jaccard >= 0.50 || (minSize >= 4 && sim.overlap >= 0.72)) {
        hitTitle = ref.title;
        hitReason = `字面重合过高 (Jaccard=${sim.jaccard.toFixed(2)}, Overlap=${sim.overlap.toFixed(2)})`;
        break;
      }
    }
    if (hitTitle) {
      rejected.push({ title, reason: `${hitReason} -> "${hitTitle}"` });
      continue;
    }

    refNorms.add(norm);
    refTokenList.push({ title, tokens: candTokens });
    accepted.push({ ...item, title });
  }

  return { accepted, rejected };
}

function findTopSimilarTitles(targetTitle, poolTitles, topK = 5) {
  const targetTokens = tokenize(targetTitle);
  return poolTitles
    .map((t) => {
      const sim = calcSimilarity(targetTokens, tokenize(t));
      return { title: t, score: sim.overlap * 0.6 + sim.jaccard * 0.4 };
    })
    .filter((x) => x.score > 0.14)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((x) => x.title);
}

async function runSemanticReview(candidates, referenceTitles, requestGeminiWeb) {
  if (!ENABLE_SEMANTIC_REVIEW || candidates.length === 0) return candidates;

  const listBlock = candidates
    .map((c, idx) => {
      const similar = findTopSimilarTitles(c.title, referenceTitles, 5);
      const simText = similar.length > 0 ? similar.join(' ； ') : '（无相近）';
      return `${idx}. 候选 [${c.category || '?'}]: ${c.title}\n   相近已有标题: ${simText}`;
    })
    .join('\n');

  const reviewPrompt = `
请逐条复核以下中文光伏与储能博客候选标题，判断每条是否与各自对应的“相近已有标题”或本批其他候选存在搜索意图高度重叠、换皮重复的问题。

判断标准：
- 如果同属光伏组件/逆变器/储能/支架大类，但具体器件、技术路线、安装环境、运维问题、延伸产品或厂商类型明显不同，标 KEEP。
- 如果是同一主题换个说法重复写，或存在明显夸大用词，标 DROP。
- 如果本批两条候选撞题，仅保留更好的一条（KEEP），另一条标 DROP。

待复核清单：
${listBlock}

仅输出纯文本行（不要输出 JSON、表格、开场白或总结），每条编号一行，严格使用以下格式：
REVIEW: <编号> | <KEEP 或 DROP> | <简短理由>

格式示例（请勿照抄）：
REVIEW: 0 | KEEP | 简短中文理由
`.trim();

  try {
    console.log(`[语义复核] 正在对 ${candidates.length} 条通过硬筛选的候选做重复度复核...`);
    const raw = await requestGeminiWeb(reviewPrompt, 'REVIEW:', ROOT_DIR);
    const resultMap = parseReviewLines(raw);

    const kept = [];
    candidates.forEach((c, idx) => {
      const verdict = resultMap.get(idx);
      if (verdict && verdict.keep === false) {
        console.log(`  [语义剔除] ${c.title} | 理由: ${verdict.reason || '意图重复'}`);
      } else {
        kept.push({ ...c, reviewReason: verdict?.reason || '通过复核' });
      }
    });
    return kept;
  } catch (err) {
    console.warn(`[警告] 语义复核调用或解析失败，回退保留硬筛选结果: ${err.message}`);
    return candidates;
  }
}

function writeJsonAtomic(filePath, dataObj) {
  const jsonStr = `${JSON.stringify(dataObj, null, 2)}\n`;
  JSON.parse(jsonStr);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, jsonStr, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };

function gitPullSafe() {
  if (!AUTO_GIT_SYNC || DRY_RUN) return;
  try {
    console.log('[Git] 拉取仓库最新状态...');
    execSync('git pull --rebase --autostash', { cwd: ROOT_DIR, stdio: 'inherit', timeout: 60000, env: GIT_ENV });
  } catch (err) {
    console.warn(`[Git] pull 失败（继续使用本地文件执行）: ${err.message}`);
  }
}

function gitCommitAndPush(files, addedCount) {
  if (!AUTO_GIT_SYNC || DRY_RUN) return;
  try {
    const existingFiles = files.filter((f) => fs.existsSync(f)).map((f) => path.relative(ROOT_DIR, f));
    if (existingFiles.length === 0) return;

    const addArgs = existingFiles.map((f) => `"${f}"`).join(' ');
    execSync(`git add -- ${addArgs}`, { cwd: ROOT_DIR, stdio: 'inherit', env: GIT_ENV });

    const staged = execSync('git diff --cached --name-only', { cwd: ROOT_DIR, encoding: 'utf8', env: GIT_ENV }).trim();
    if (!staged) {
      console.log('[Git] 无变更需要提交。');
      return;
    }

    execSync(`git commit -m "chore(titles): auto append ${addedCount} planned titles"`, {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: GIT_ENV,
    });
    execSync('git pull --rebase --autostash', { cwd: ROOT_DIR, stdio: 'inherit', timeout: 60000, env: GIT_ENV });
    execSync('git push', { cwd: ROOT_DIR, stdio: 'inherit', timeout: 60000, env: GIT_ENV });
    console.log('[Git] 推送成功！');
  } catch (err) {
    console.error(`[Git] 自动提交/推送失败，可稍后手动处理: ${err.message}`);
  }
}

async function main() {
  console.log(`=== 自动补标题任务启动 [hssolar.cn] (${getBeijingTimestamp()}) ===`);
  console.log(`模式: ${DRY_RUN ? '试运行(DRY_RUN，不修改 titles.json)' : '正式写入'} | 强制补货: ${FORCE_RUN ? '是' : '否'}`);

  gitPullSafe();

  if (!fs.existsSync(TITLES_FILE)) {
    throw new Error(`未找到 titles.json: ${TITLES_FILE}`);
  }
  if (!fs.existsSync(DEFAULT_PROMPT_FILE)) {
    throw new Error(`未找到 default-prompt.md: ${DEFAULT_PROMPT_FILE}`);
  }

  const titlesList = JSON.parse(stripBom(fs.readFileSync(TITLES_FILE, 'utf8')));
  const initialScan = scanExistingTitles(titlesList);

  console.log(`历史+待发去重标题池: ${initialScan.dedupTitles.length} 条 | 当前待发布: ${initialScan.pendingCount} 条 | 补货阈值: < ${LOW_WATERMARK}`);

  if (!FORCE_RUN && initialScan.pendingCount >= LOW_WATERMARK) {
    console.log(`当前库存充足（${initialScan.pendingCount} >= ${LOW_WATERMARK}），无需调用 Gemini，正常退出。`);
    if (!DRY_RUN) saveExistingSnapshot(initialScan);
    return;
  }

  const { requestGeminiWeb } = await import(GEMINI_CLIENT_URL);
  const template = stripBom(fs.readFileSync(DEFAULT_PROMPT_FILE, 'utf8'));
  const directions = loadDirections();
  const activeDirectionIdx = directions.findIndex((d) => d && d.status === 'pending' && d.direction);
  const activeDirection = activeDirectionIdx !== -1 ? directions[activeDirectionIdx] : null;
  const coveredBrands = detectCoveredBrands(initialScan.dedupTitles);

  console.log(`选题来源: ${activeDirection ? `新方向池 [${activeDirection.id || '未编号'}]` : 'default-prompt.md 默认兜底'}`);
  if (coveredBrands.length > 0) console.log(`已自动识别覆盖品牌/厂商: ${coveredBrands.join('、')}`);

  const selected = [];
  const rollingReferenceTitles = [...initialScan.dedupTitles];
  const priorityTitles = [...initialScan.pendingTitles];

  for (let round = 1; round <= MAX_GENERATION_ROUNDS && selected.length < TARGET_ADD_COUNT; round++) {
    const need = TARGET_ADD_COUNT - selected.length;
    const askCount = Math.max(CANDIDATE_COUNT, need * 2);
    const promptTitles = selectTitlesForPrompt(
      rollingReferenceTitles,
      priorityTitles,
      MAX_PROMPT_EXISTING_TITLES
    );
    console.log(
      `\n[生成第 ${round}/${MAX_GENERATION_ROUNDS} 轮] 目标还差 ${need} 条，向 Gemini 请求 ${askCount} 条候选（附带 ${promptTitles.length}/${rollingReferenceTitles.length} 条去重参考）...`
    );

    const prompt = buildGenerationPrompt({
      template,
      promptTitles,
      coveredBrands,
      activeDirection,
      candidateCount: askCount,
      targetCount: need,
    });

    let candidates = [];
    try {
      const raw = await requestGeminiWeb(prompt, 'IDEA:', ROOT_DIR);
      candidates = parseCandidateLines(raw);
      console.log(`收到候选 ${candidates.length} 条。`);
    } catch (err) {
      console.warn(`[警告] 第 ${round} 轮调用或解析失败: ${err.message}`);
      continue;
    }

    const { accepted, rejected } = filterByHardRules(candidates, rollingReferenceTitles);
    for (const r of rejected) {
      console.log(`  [硬过滤剔除] ${r.title} | ${r.reason}`);
    }
    console.log(`硬规则通过: ${accepted.length} 条（剔除 ${rejected.length} 条）`);

    const reviewed = await runSemanticReview(accepted, rollingReferenceTitles, requestGeminiWeb);
    for (const item of reviewed) {
      if (selected.length >= TARGET_ADD_COUNT) break;
      selected.push(item);
      rollingReferenceTitles.push(item.title);
      priorityTitles.push(item.title);
      console.log(`  [入选 ${selected.length}/${TARGET_ADD_COUNT}] [${item.category || '?'}] ${item.title}`);
    }
  }

  if (selected.length === 0) {
    throw new Error('经过多轮生成与查重筛选，未获得任何可用标题，本次不修改 titles.json。');
  }

  if (selected.length < TARGET_ADD_COUNT) {
    console.warn(`[提示] 本次仅筛选出 ${selected.length}/${TARGET_ADD_COUNT} 条达标标题。`);
  }

  // 严格对齐 hssolar.cn/scripts/titles.json 待发布字段格式
  const newEntries = selected.map((item) => ({
    title: item.title,
    slug: '',
    published: false,
  }));

  if (DRY_RUN) {
    const preview = {
      generatedAt: getBeijingTimestamp(),
      directionUsed: activeDirection ? activeDirection.direction : 'default-prompt.md',
      selectedDetails: selected,
      wouldAppendToTitlesJson: newEntries,
    };
    writeJsonAtomic(PREVIEW_FILE, preview);
    console.log(`\n[试运行完成] 未修改 titles.json，预览结果已保存至: ${PREVIEW_FILE}`);
    return;
  }

  fs.copyFileSync(TITLES_FILE, TITLES_BACKUP_FILE);

  const updatedTitlesList = [...titlesList, ...newEntries];
  if (updatedTitlesList.length !== titlesList.length + newEntries.length) {
    throw new Error('条数校验异常，放弃写入！');
  }
  writeJsonAtomic(TITLES_FILE, updatedTitlesList);
  console.log(`\n[写入成功] 已向 titles.json 追加 ${newEntries.length} 条待发布标题。`);

  const filesToCommit = [TITLES_FILE, EXISTING_TITLES_FILE];
  if (activeDirection && activeDirectionIdx !== -1) {
    directions[activeDirectionIdx] = {
      ...activeDirection,
      status: 'used',
      usedAt: getBeijingTimestamp(),
    };
    writeJsonAtomic(DIRECTIONS_FILE, directions);
    filesToCommit.push(DIRECTIONS_FILE);
    console.log(`[方向更新] 已标记方向 "${activeDirection.id || activeDirectionIdx}" 为 used。`);
  }

  const finalScan = scanExistingTitles(updatedTitlesList);
  saveExistingSnapshot(finalScan);

  gitCommitAndPush(filesToCommit, newEntries.length);
  console.log('=== 补标题任务完成 ===');
}

main().catch((err) => {
  console.error('自动补标题任务终止：', err);
  process.exit(1);
});
