'use strict';
/**
 * 诗句生成：优先用 AI（OpenAI 兼容接口），失败/没配 Key 时用内置题库集句兜底。
 * 目标是「永远有一首诗」，不让当天的提交开天窗。
 */
const { rngFor, request } = require('./util');

/** 最近一次调用 AI 失败的原因，给面板显示，免得只能翻日志 */
let lastAiError = '';

const SEASONS = [
  { key: '冬', months: [12, 1, 2] },
  { key: '春', months: [3, 4, 5] },
  { key: '夏', months: [6, 7, 8] },
  { key: '秋', months: [9, 10, 11] }
];

const THEMES = ['山居', '夜雨', '秋思', '旅次', '闲居', '早春', '雪意', '乡愁', '江行', '茶烟', '灯下', '晚风'];

/** 古籍名句库（均为公有领域的唐宋诗词），tags 用于按季节/意象集句 */
const CORPUS = [
  ['空山新雨后，天气晚来秋', '王维·山居秋暝', ['秋', '雨', '山']],
  ['明月松间照，清泉石上流', '王维·山居秋暝', ['秋', '月', '山']],
  ['停车坐爱枫林晚，霜叶红于二月花', '杜牧·山行', ['秋', '山']],
  ['银烛秋光冷画屏，轻罗小扇扑流萤', '杜牧·秋夕', ['秋', '夜', '月']],
  ['湖光秋月两相和，潭面无风镜未磨', '刘禹锡·望洞庭', ['秋', '月', '水']],
  ['自古逢秋悲寂寥，我言秋日胜春朝', '刘禹锡·秋词', ['秋']],
  ['一年好景君须记，最是橙黄橘绿时', '苏轼·赠刘景文', ['秋']],
  ['落霞与孤鹜齐飞，秋水共长天一色', '王勃·滕王阁序', ['秋', '水']],
  ['竹外桃花三两枝，春江水暖鸭先知', '苏轼·惠崇春江晚景', ['春', '水']],
  ['天街小雨润如酥，草色遥看近却无', '韩愈·早春呈水部张十八员外', ['春', '雨']],
  ['等闲识得东风面，万紫千红总是春', '朱熹·春日', ['春']],
  ['沾衣欲湿杏花雨，吹面不寒杨柳风', '志南·绝句', ['春', '雨']],
  ['人间四月芳菲尽，山寺桃花始盛开', '白居易·大林寺桃花', ['春', '山']],
  ['不知细叶谁裁出，二月春风似剪刀', '贺知章·咏柳', ['春']],
  ['落红不是无情物，化作春泥更护花', '龚自珍·己亥杂诗', ['春']],
  ['春眠不觉晓，处处闻啼鸟', '孟浩然·春晓', ['春']],
  ['好雨知时节，当春乃发生', '杜甫·春夜喜雨', ['春', '雨']],
  ['接天莲叶无穷碧，映日荷花别样红', '杨万里·晓出净慈寺送林子方', ['夏']],
  ['小荷才露尖尖角，早有蜻蜓立上头', '杨万里·小池', ['夏']],
  ['稻花香里说丰年，听取蛙声一片', '辛弃疾·西江月', ['夏', '夜']],
  ['绿树阴浓夏日长，楼台倒影入池塘', '高骈·山亭夏日', ['夏']],
  ['水晶帘动微风起，满架蔷薇一院香', '高骈·山亭夏日', ['夏']],
  ['黄梅时节家家雨，青草池塘处处蛙', '赵师秀·约客', ['夏', '雨']],
  ['日长睡起无情思，闲看儿童捉柳花', '杨万里·闲居初夏午睡起', ['夏', '闲']],
  ['忽如一夜春风来，千树万树梨花开', '岑参·白雪歌送武判官归京', ['冬', '雪']],
  ['孤舟蓑笠翁，独钓寒江雪', '柳宗元·江雪', ['冬', '雪', '水']],
  ['遥知不是雪，为有暗香来', '王安石·梅花', ['冬', '雪']],
  ['晚来天欲雪，能饮一杯无', '白居易·问刘十九', ['冬', '雪', '闲']],
  ['墙角数枝梅，凌寒独自开', '王安石·梅花', ['冬']],
  ['绿蚁新醅酒，红泥小火炉', '白居易·问刘十九', ['冬', '闲']],
  ['月落乌啼霜满天，江枫渔火对愁眠', '张继·枫桥夜泊', ['夜', '水', '愁']],
  ['姑苏城外寒山寺，夜半钟声到客船', '张继·枫桥夜泊', ['夜', '旅']],
  ['举头望明月，低头思故乡', '李白·静夜思', ['夜', '月', '乡']],
  ['露从今夜白，月是故乡明', '杜甫·月夜忆舍弟', ['夜', '月', '乡']],
  ['春风又绿江南岸，明月何时照我还', '王安石·泊船瓜洲', ['春', '月', '乡']],
  ['独在异乡为异客，每逢佳节倍思亲', '王维·九月九日忆山东兄弟', ['乡', '愁']],
  ['两岸猿声啼不住，轻舟已过万重山', '李白·早发白帝城', ['水', '旅']],
  ['孤帆远影碧空尽，唯见长江天际流', '李白·黄鹤楼送孟浩然之广陵', ['水', '旅']],
  ['山重水复疑无路，柳暗花明又一村', '陆游·游山西村', ['山', '水']],
  ['会当凌绝顶，一览众山小', '杜甫·望岳', ['山']],
  ['不畏浮云遮望眼，自缘身在最高层', '王安石·登飞来峰', ['山']],
  ['横看成岭侧成峰，远近高低各不同', '苏轼·题西林壁', ['山']],
  ['不识庐山真面目，只缘身在此山中', '苏轼·题西林壁', ['山']],
  ['采菊东篱下，悠然见南山', '陶渊明·饮酒', ['闲', '山']],
  ['结庐在人境，而无车马喧', '陶渊明·饮酒', ['闲']],
  ['问君何能尔，心远地自偏', '陶渊明·饮酒', ['闲']],
  ['行到水穷处，坐看云起时', '王维·终南别业', ['闲', '山']],
  ['倚杖柴门外，临风听暮蝉', '王维·辋川闲居赠裴秀才迪', ['闲', '秋']],
  ['大漠孤烟直，长河落日圆', '王维·使至塞上', ['旅']],
  ['海内存知己，天涯若比邻', '王勃·送杜少府之任蜀州', ['旅']],
  ['莫愁前路无知己，天下谁人不识君', '高适·别董大', ['旅']],
  ['夜阑卧听风吹雨，铁马冰河入梦来', '陆游·十一月四日风雨大作', ['夜', '雨']],
  ['何当共剪西窗烛，却话巴山夜雨时', '李商隐·夜雨寄北', ['夜', '雨']],
  ['小楼一夜听春雨，深巷明朝卖杏花', '陆游·临安春雨初霁', ['春', '雨', '夜']],
  ['随风潜入夜，润物细无声', '杜甫·春夜喜雨', ['春', '雨', '夜']],
  ['野径云俱黑，江船火独明', '杜甫·春夜喜雨', ['夜', '雨']],
  ['竹杖芒鞋轻胜马，谁怕？一蓑烟雨任平生', '苏轼·定风波', ['雨', '闲']],
  ['回首向来萧瑟处，归去，也无风雨也无晴', '苏轼·定风波', ['雨', '闲']],
  ['山光悦鸟性，潭影空人心', '常建·题破山寺后禅院', ['山', '闲']],
  ['曲径通幽处，禅房花木深', '常建·题破山寺后禅院', ['山', '闲']],
  ['千山鸟飞绝，万径人踪灭', '柳宗元·江雪', ['冬', '山']],
  ['野旷天低树，江清月近人', '孟浩然·宿建德江', ['水', '月', '旅']],
  ['移舟泊烟渚，日暮客愁新', '孟浩然·宿建德江', ['水', '旅', '愁']],
  ['春江潮水连海平，海上明月共潮生', '张若虚·春江花月夜', ['春', '水', '月']],
  ['江天一色无纤尘，皎皎空中孤月轮', '张若虚·春江花月夜', ['月', '水']],
  ['落花人独立，微雨燕双飞', '晏几道·临江仙', ['春', '雨']],
  ['无可奈何花落去，似曾相识燕归来', '晏殊·浣溪沙', ['春']],
  ['衣带渐宽终不悔，为伊消得人憔悴', '柳永·蝶恋花', ['愁']],
  ['众里寻他千百度，蓦然回首，那人却在灯火阑珊处', '辛弃疾·青玉案', ['夜', '闲']],
  ['醉里挑灯看剑，梦回吹角连营', '辛弃疾·破阵子', ['夜']],
  ['莫道不消魂，帘卷西风，人比黄花瘦', '李清照·醉花阴', ['秋', '愁']],
  ['知否知否，应是绿肥红瘦', '李清照·如梦令', ['春', '雨']],
  ['梧桐更兼细雨，到黄昏、点点滴滴', '李清照·声声慢', ['秋', '雨']],
  ['小舟从此逝，江海寄余生', '苏轼·临江仙', ['水', '闲']],
  ['故人具鸡黍，邀我至田家', '孟浩然·过故人庄', ['闲']],
  ['开轩面场圃，把酒话桑麻', '孟浩然·过故人庄', ['闲']],
  ['待到重阳日，还来就菊花', '孟浩然·过故人庄', ['秋', '闲']],
  ['不知乘月几人归，落月摇情满江树', '张若虚·春江花月夜', ['月', '水']],
  ['人闲桂花落，夜静春山空', '王维·鸟鸣涧', ['春', '山', '夜']],
  ['月出惊山鸟，时鸣春涧中', '王维·鸟鸣涧', ['春', '山', '夜']],
  ['空山不见人，但闻人语响', '王维·鹿柴', ['山', '闲']],
  ['返景入深林，复照青苔上', '王维·鹿柴', ['山']],
  ['柴门闻犬吠，风雪夜归人', '刘长卿·逢雪宿芙蓉山主人', ['冬', '雪', '夜']],
  ['日暮苍山远，天寒白屋贫', '刘长卿·逢雪宿芙蓉山主人', ['冬', '山']],
  ['千磨万击还坚劲，任尔东西南北风', '郑燮·竹石', ['闲']],
  ['咬定青山不放松，立根原在破岩中', '郑燮·竹石', ['山']],
  ['停车坐爱枫林晚，霜叶红于二月花', '杜牧·山行', ['秋']],
  ['银烛秋光冷画屏，轻罗小扇扑流萤', '杜牧·秋夕', ['秋', '夜']]
];

const TITLE_SUFFIX = ['偶得', '小记', '夜课', '闲笔', '山窗', '灯下', '晨起', '晚归'];

function seasonOf(date) {
  const m = date.getMonth() + 1;
  for (const s of SEASONS) if (s.months.includes(m)) return s.key;
  return '秋';
}

function pickTitle(rng, season) {
  return `${season}${TITLE_SUFFIX[Math.floor(rng() * TITLE_SUFFIX.length)]}`;
}

/** 本地集句：从名句库里挑 4 句，尽量同季节、不重作者 */
function localCompose(dateStr) {
  const date = new Date(dateStr + 'T00:00:00');
  const rng = rngFor(`${dateStr}|poem|local`);
  const season = seasonOf(date);
  const pool = CORPUS.slice();
  const scored = pool.map((e) => {
    let s = rng() * 1.0;
    if (e[2].includes(season)) s += 1.6;
    if (e[2].includes('夜')) s += 0.4;
    return { e, s };
  });
  scored.sort((a, b) => b.s - a.s);
  const chosen = [];
  const usedSrc = new Set();
  const usedSeasonBonus = {};
  for (const it of scored) {
    if (chosen.length >= 4) break;
    if (usedSrc.has(it.e[1])) continue;
    const key = it.e[2].includes(season) ? 'season' : 'other';
    if ((usedSeasonBonus[key] || 0) >= (key === 'season' ? 3 : 2)) continue;
    usedSeasonBonus[key] = (usedSeasonBonus[key] || 0) + 1;
    usedSrc.add(it.e[1]);
    chosen.push(it.e);
  }
  const order = [0, 2, 1, 3].filter((i) => chosen[i]);
  const lines = order.map((i) => chosen[i][0]);
  const sources = [...new Set(order.map((i) => chosen[i][1]))];
  return {
    title: pickTitle(rng, season),
    lines,
    season,
    source: 'local',
    credit: sources.join('、')
  };
}

/** 一句是不是五言或七言：纯汉字，五个或七个 */
function isVerseLine(s) {
  const t = String(s || '');
  const cjk = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
  return (cjk === 5 || cjk === 7) && cjk === t.length;
}

/** 从模型输出里抠出 JSON 对象（容忍 ```json 围栏和前后废话） */
function parseJsonObject(text) {
  const t = String(text || '')
    .replace(/```[a-z]*\n?/gi, '')
    .trim();
  const tryParse = (s) => {
    try {
      return JSON.parse(s);
    } catch (_) {
      return null;
    }
  };
  const direct = tryParse(t);
  if (direct && typeof direct === 'object') return direct;
  const m = t.match(/\{[\s\S]*\}/);
  return m ? tryParse(m[0]) : null;
}

/**
 * 把模型返回的 JSON 读成一首诗。
 * 结构不合规不猜、不凑，把问题写进 problems 交回给 AI 自己改。
 */
function readPoem(obj, fallbackTitle) {
  const problems = [];
  const title = String((obj && (obj.title || obj.name || obj.题名)) || '')
    .replace(/[《》\s"'“”]/g, '')
    .trim();
  let raw = obj && (obj.lines || obj.verses || obj.poem || obj.诗句);
  if (typeof raw === 'string') raw = raw.split(/\r?\n/);
  const lines = (Array.isArray(raw) ? raw : [])
    .map((l) => String(l).replace(/[，,。、；;：:！？!?「」『』“”"'《》\s]/g, ''))
    .filter(Boolean);
  if (!/^[\u4e00-\u9fa5]{2,8}$/.test(title)) problems.push('标题要 2 到 8 个汉字');
  if (lines.length !== 4) problems.push(`整整四句，你给了 ${lines.length} 句`);
  for (let i = 0; i < lines.length; i++) {
    if (!isVerseLine(lines[i])) problems.push(`第 ${i + 1} 句不是五言或七言（「${lines[i]}」）`);
  }
  return { title: title || fallbackTitle, lines, problems };
}

const GEN_SYSTEM =
  '你是古典诗人。只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。' +
  '格式：{"title":"四字以内的题名","lines":["第一句","第二句","第三句","第四句"]}。' +
  '硬性要求：正好四句；每句五言或七言，即五个或七个汉字，句内不带标点；押韵自然；意象统一；' +
  '不许出现日期、数字、现代词、注释、作者署名。';

function genUser(dateStr, season, theme, feedback) {
  let s =
    `今天是 ${dateStr}，${season}季。以「${theme}」为意，写一首四句的七言绝句。` +
    '只回 JSON：{"title":"...","lines":["...","...","...","..."]}';
  if (feedback) s += `\n上一版没通过审校：${feedback}\n请改正后重新写一整首。`;
  return s;
}

const VERIFY_SYSTEM =
  '你是严格的古诗审校，只输出 JSON：{"ok":true,"reason":"一句话理由"}。' +
  '逐条检查：一、正好四句；二、每句五言或七言；三、语句通顺、押韵、意象完整、像一首真诗；' +
  '四、没有混入提示词、解释、日期、编号、现代词或署名。任一条不满足就 ok=false，并在 reason 里说明。';

/** 发一次对话请求（自动处理 /v1、不支持 response_format、思考撑爆预算三种情况） */
async function callAI(store, logger, messages, opts = {}) {
  const cfg = store.cfg;
  const key = store.getSecret('aiKey');
  const budget = opts.maxTokens || cfg.ai.maxTokens;
  const body = {
    model: cfg.ai.model,
    messages,
    temperature: opts.temperature === undefined ? cfg.ai.temperature : opts.temperature,
    max_tokens: budget
  };
  if (cfg.ai.effort) body.reasoning_effort = cfg.ai.effort;
  const payload = (b) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(b),
    proxy: cfg.network.proxy,
    timeoutMs: cfg.ai.timeoutMs
  });
  const send = async (b) => {
    let res = await request(Object.assign({ url: `${cfg.ai.baseUrl}/chat/completions` }, payload(b)));
    if (res.status === 404) {
      const alt = /\/v1$/i.test(cfg.ai.baseUrl)
        ? cfg.ai.baseUrl.replace(/\/v1$/i, '')
        : `${cfg.ai.baseUrl}/v1`;
      const res2 = await request(Object.assign({ url: `${alt}/chat/completions` }, payload(b)));
      if (res2.status !== 404) {
        logger.info(`接口地址 ${cfg.ai.baseUrl} 不行，已自动改用 ${alt}`);
        res = res2;
      }
    }
    return res;
  };
  const attempt = async (b) => {
    const bob = Object.assign({}, b);
    if (opts.jsonMode) bob.response_format = { type: 'json_object' };
    let res = await send(bob);
    if (res.status === 400 && bob.response_format) {
      // 有些中转不认 JSON 模式，去掉再试一次
      delete bob.response_format;
      res = await send(bob);
    }
    return res;
  };
  let res = await attempt(body);
  if (res.status === 200 && isTruncated(res)) {
    // 思考型模型把 max_tokens 全花在「想」上，正文一个字都没留下。
    // 这不是模型不会写，是预算给少了——直接把预算翻倍再要一次。
    const bigger = Math.min(4000, Math.max(budget * 2, 1600));
    logger.warn(`AI 思考用光了 ${budget} 字预算（finish_reason=length，正文为空），加到 ${bigger} 重试`);
    const res2 = await attempt(Object.assign({}, body, { max_tokens: bigger }));
    if (!isTruncated(res2)) return res2;
    logger.warn(`加到 ${bigger} 仍被截断，这一轮放弃`);
    return res2;
  }
  return res;
}

/** 解析一次回复：正文、思考、结束原因、用量 */
function aiMeta(res) {
  try {
    const j = JSON.parse(res.text || '{}');
    const c = (j.choices && j.choices[0]) || {};
    const m = c.message || {};
    return {
      finish: String(c.finish_reason || ''),
      content: String(m.content || c.text || ''),
      reasoning: String(m.reasoning_content || ''),
      usage: j.usage || null
    };
  } catch (_) {
    return { finish: '', content: '', reasoning: '', usage: null };
  }
}

/** 是不是「想完了但没写」：结束原因 length，正文为空 */
function isTruncated(res) {
  const m = aiMeta(res);
  return m.finish === 'length' && !m.content.trim();
}

/** 取正文。思考内容永远不算作品——它只是模型的草稿纸 */
function aiText(res) {
  return aiMeta(res).content;
}

function brief(s, n) {
  return String(s || '(空)').replace(/\s+/g, ' ').slice(0, n || 140);
}

/** 提交前让 AI 自己审一遍：是不是一首正常的诗 */
async function verifyPoem(store, logger, poem) {
  const res = await callAI(
    store,
    logger,
    [
      { role: 'system', content: VERIFY_SYSTEM },
      { role: 'user', content: `标题：${poem.title}\n诗句：\n${poem.lines.join('\n')}` }
    ],
    { jsonMode: true, temperature: 0 }
  );
  if (res.status !== 200) return { ok: false, skipped: true, reason: `审校请求失败 HTTP ${res.status}` };
  const o = parseJsonObject(aiText(res)) || {};
  return { ok: o.ok === true, skipped: false, reason: String(o.reason || '审校没有给出通过结论') };
}

/**
 * 让 AI 写一首诗：写 → 结构检查 → AI 审校，不合格就带着意见重写，最多 3 轮。
 * 全程拿不到合格的诗就返回 null，由调用方退回本地题库。
 */
async function aiCompose(store, logger, dateStr, opts = {}) {
  const cfg = store.cfg;
  if (!cfg.ai.enabled || !store.getSecret('aiKey')) return null;
  const date = new Date(dateStr + 'T00:00:00');
  const season = seasonOf(date);
  const theme = opts.theme || THEMES[(date.getDate() + date.getMonth()) % THEMES.length];
  const rounds = Math.min(opts.attempts || 3, 3);
  let feedback = '';
  for (let i = 1; i <= rounds; i++) {
    let res;
    try {
      res = await callAI(
        store,
        logger,
        [
          { role: 'system', content: GEN_SYSTEM },
          { role: 'user', content: genUser(dateStr, season, theme, feedback) }
        ],
        { jsonMode: true }
      );
    } catch (e) {
      lastAiError = '请求失败：' + e.message;
      logger.warn('AI 生成异常：' + e.message);
      return null;
    }
    if (res.status !== 200) {
      lastAiError = `HTTP ${res.status} ${brief(res.text, 160)}`;
      logger.warn(`AI 生成失败：${lastAiError}`);
      return null;
    }
    const meta = aiMeta(res);
    if (!meta.content.trim()) {
      lastAiError =
        meta.finish === 'length'
          ? `AI 把 ${cfg.ai.maxTokens} 字预算全用在思考上，正文是空的`
          : 'AI 返回了空正文';
      logger.warn(`${lastAiError}（第 ${i} 轮）`);
      continue;
    }
    const draft = readPoem(parseJsonObject(aiText(res)), pickTitle(rngFor(`${dateStr}|poem|title`), season));
    if (draft.problems.length) {
      feedback = draft.problems.join('；');
      lastAiError = 'AI 稿结构不合格：' + feedback;
      logger.warn(`AI 稿不合格（第 ${i} 轮）：${feedback}`);
      continue;
    }
    const check = await verifyPoem(store, logger, draft);
    if (check.skipped) {
      logger.warn(`AI 审校没跑成（${check.reason}），这轮按结构合格收下`);
      lastAiError = '';
      return Object.assign({}, draft, { season, source: 'ai', credit: cfg.ai.model });
    }
    if (check.ok) {
      lastAiError = '';
      logger.info(`AI 诗通过自检（第 ${i} 轮）：${draft.title}`);
      return Object.assign({}, draft, { season, source: 'ai', credit: cfg.ai.model });
    }
    feedback = check.reason;
    lastAiError = 'AI 自检没通过：' + check.reason;
    logger.warn(`AI 自检没通过（第 ${i} 轮）：${check.reason}`);
  }
  logger.warn('AI 连写几轮都不合格，改用本地题库');
  return null;
}

/** 最近一次调用 AI 失败的原因（给面板显示用） */
function aiError() {
  return lastAiError;
}

/** 对外：拿一首诗（保证有） */
async function compose(store, logger, dateStr, opts = {}) {
  if (store.cfg.ai.enabled) {
    const p = await aiCompose(store, logger, dateStr, opts);
    if (p) return p;
  }
  return localCompose(dateStr);
}

/** 渲染成 Markdown 的一个小节：只有时间、诗题、诗句 */
function renderEntry(poem, timeStr) {
  const lines = poem.lines.map((l) => `> ${l}`).join('\n>\n');
  return `## ${timeStr}\n\n> 《${poem.title}》\n>\n${lines}\n`;
}

/** 生成 commit message */
function commitMessage(poem, dateStr, timeStr) {
  const first = poem.lines[0] || '';
  return `诗：${poem.title} · ${first}（${dateStr} ${timeStr}）`;
}

module.exports = {
  compose,
  localCompose,
  renderEntry,
  commitMessage,
  seasonOf,
  THEMES,
  CORPUS,
  isVerseLine,
  parseJsonObject,
  readPoem,
  verifyPoem,
  aiText,
  aiMeta,
  aiError
};
