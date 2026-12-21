// CreatorFans 单账号录播 watchdog
// 常驻循环：每 8 秒查一次公开排期接口 → 发现开播/即将开播 → dispatch record.yml
// 同时负责：TG 群命令/按钮、置顶清单、防重复派发、告警限频、仓库保活
const fs = require('fs');
const path = require('path');

const TOKEN = process.env.GH_PAT || process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;
const TG = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID = String(process.env.TG_CHAT || '');
const SLEEP = 8000;
const MAX_RUN_MS = 5.6 * 3600 * 1000;
const FETCH_TIMEOUT = 15000;
const MAX_CONSECUTIVE_FAIL = 12;
const CF_API = 'https://api.creatorfans.co';
const CF_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CFG_PATH = path.join(__dirname, 'streamers.json');
const CFG = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
let STREAMERS = CFG.longTerm || [];
let TEMP_STREAMERS = CFG.temp || [];
let listMessageId = CFG._listMessageId || 0;
let ruleMessageId = CFG._ruleMessageId || 0;
// 本进程已派发过的 live_id 前8位（进程内去重；重启后靠 runs API 查）
const dispatchedShorts = new Set();
const lastDispatchAt = {}; // short -> 最近一次派发时间（防 runs API 滞后导致重复派发）
const PART_LIMIT_MIN = 120; // 与 record.yml 的 PART_SEC=7200 对应：一段最多录 120 分钟
let lastAlertAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 心跳自检：主循环超过 3 分钟没心跳就自杀，交给外部重启
let lastBeat = Date.now();
setInterval(() => {
  const idle = Date.now() - lastBeat;
  if (idle > 180000) {
    console.error('WATCHDOG STALLED for ' + Math.round(idle / 1000) + 's, exiting');
    process.exit(1);
  }
}, 30000);

// 带硬超时的 fetch（undici 默认超时不看 body，这里 AbortController 覆盖整个请求）
function fetchWithTimeout(url, options, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, ms || FETCH_TIMEOUT);
  return fetch(url, { ...(options || {}), signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

// ---------- CreatorFans 公开接口 ----------
async function cfGet(p) {
  const r = await fetchWithTimeout(CF_API + p, {
    headers: { Accept: 'application/json', Origin: 'https://creatorfans.co', Referer: 'https://creatorfans.co/', 'User-Agent': CF_UA },
  }, 12000);
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + p);
  return r.json();
}
async function fetchSlots() {
  const j = await cfGet('/public/live_stream_slots');
  return Array.isArray(j.items) ? j.items : [];
}
// 主播名：/creators/{id} 公开返回 displayName
async function fetchCreatorName(uid) {
  try {
    const j = await cfGet('/creators/' + encodeURIComponent(uid));
    const c = j.creator || j;
    return c.displayName || c.nickName || c.masterNickName || '';
  } catch (e) {}
  const known = [...STREAMERS, ...TEMP_STREAMERS].find((s) => s.uid === uid);
  return known ? known.name : '';
}
async function resolveStreamerUid(uuid) {
  if (!uuid) return null;
  try {
    const j = await cfGet('/creators/' + encodeURIComponent(uuid));
    const c = j.creator || j;
    if (c && c.id) return { uid: c.id, name: c.displayName || c.masterNickName || '' };
  } catch (e) {}
  try {
    const j = await cfGet('/public/live_stream_slots/' + encodeURIComponent(uuid));
    const s = j.liveStreamSlot;
    if (s && s.creator && s.creator.id) return { uid: s.creator.id, name: s.creator.nickName || s.creator.masterNickName || '' };
  } catch (e) {}
  return null;
}

// ---------- GitHub 配置写回 ----------
let saveChain = Promise.resolve();
function saveConfig() {
  saveChain = saveChain.then(async () => {
    try {
      const body = JSON.stringify({ _comment: CFG._comment, _listMessageId: listMessageId, _ruleMessageId: ruleMessageId, longTerm: STREAMERS, temp: TEMP_STREAMERS }, null, 2);
      const url = `https://api.github.com/repos/${REPO}/contents/streamers.json`;
      const headers = { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'cf-watchdog' };
      const cur = await fetchWithTimeout(url, { headers });
      const curJson = await cur.json();
      const payload = { message: 'chore: watchdog sync streamers.json', content: Buffer.from(body).toString('base64') };
      if (curJson && curJson.sha) payload.sha = curJson.sha;
      const r = await fetchWithTimeout(url, { method: 'PUT', headers, body: JSON.stringify(payload) });
      console.log('saveConfig ->', r.status);
    } catch (e) { console.log('saveConfig err', e.message); }
  });
  return saveChain;
}

// ---------- TG 基础 ----------
async function tg(method, body) {
  if (!TG) return null;
  try {
    const r = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, 15000);
    return await r.json();
  } catch (e) { console.log('tg ' + method + ' err', e.message); return null; }
}
let replyChat = null;
async function tgReply(text) {
  const target = replyChat || TG_CHAT_ID;
  if (!TG || !target) return;
  await tg('sendMessage', { chat_id: target, text, parse_mode: 'HTML', disable_web_page_preview: true });
}
async function sendTemp(chatId, text, delayMs) {
  if (!TG) return;
  const j = await tg('sendMessage', { chat_id: chatId || TG_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true });
  if (j && j.ok) setTimeout(() => tg('deleteMessage', { chat_id: chatId || TG_CHAT_ID, message_id: j.result.message_id }), delayMs || 5000);
}
async function editThenDelete(chatId, msgId, text, delayMs) {
  if (!TG || !msgId) return;
  await tg('editMessageText', { chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML' });
  setTimeout(() => tg('deleteMessage', { chat_id: chatId, message_id: msgId }), delayMs || 4000);
}
async function answerCallback(id, text) {
  await tg('answerCallbackQuery', { callback_query_id: id, text: text || 'ok' });
}
async function sendOptions(uid, name, replyTo) {
  if (!TG) return;
  const kb = {
    inline_keyboard: [
      [{ text: '🎬 录本场', callback_data: `now|${uid}` }, { text: '⏭️ 录下一场', callback_data: `next|${uid}` }],
      [{ text: '📹 本场+下一场（2场）', callback_data: `add|${uid}|2` }, { text: '📹 录 3 场', callback_data: `add|${uid}|3` }],
      [{ text: '♾️ 长期录制', callback_data: `long|${uid}` }, { text: '🗑 删除任务', callback_data: `del|${uid}` }],
      [{ text: '✖️ 取消', callback_data: 'cancel' }],
    ],
  };
  await tg('sendMessage', { chat_id: replyTo || replyChat || TG_CHAT_ID, text: `主播：<b>${escapeHtml(name)}</b>\n要怎么做？`, parse_mode: 'HTML', reply_markup: kb });
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function parseUuid(text) {
  const m = String(text || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return m ? m[0] : null;
}

// ---------- 清单 ----------
let currentLive = {}; // uid -> live item
let recentUploads = [];
let uiView = 'list';

async function refreshRecentUploads() {
  recentUploads = [];
  try {
    const r = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/actions/workflows/record.yml/runs?per_page=6`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'cf-watchdog' },
    }, 15000);
    const j = await r.json();
    const active = (j.workflow_runs || []).filter((x) => x.status === 'in_progress' || x.status === 'queued');
    for (const run of active.slice(0, 3)) {
      if (run.status === 'queued') continue;
      let jobs = null;
      try {
        const jr = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/actions/runs/${run.id}/jobs`, {
          headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'cf-watchdog' },
        }, 12000);
        jobs = await jr.json();
      } catch (e) { continue; }
      const rec = (jobs.jobs || []).find((x) => x.name === 'record');
      if (!rec) continue;
      const steps = rec.steps || [];
      const stepName = (steps.find((s) => s.status === 'in_progress') || {}).name || '';
      if (/\bRecord\b/i.test(stepName)) continue; // 录制中已显示在 🔴 正在录制
      if (/Setup|Install|Cache|Checkout/i.test(stepName)) continue;
      let who = String(run.display_title || run.name || '').replace(/^\s*record:\s*/i, '').replace(/\s*\[[0-9a-f]{8}\]\s*$/i, '').trim();
      if (!who || who.length > 24) who = '';
      let stage = 'processing';
      let label = '处理中';
      if (/Upload to Telegram/i.test(stepName)) { stage = 'upload'; label = '上传到群里'; }
      else if (/Drop silent/i.test(stepName)) label = '检查声音';
      else if (/Convert|Merge|Compose|Trim/i.test(stepName)) label = '合成视频';
      recentUploads.push({ name: who, stage, label });
    }
  } catch (e) { console.log('recent uploads err', e.message); }
}
function buildListPayload() {
  const lines = ['<b>📋 录制清单</b>', ''];
  let idx = 0;
  const liveNow = [];
  for (const s of [...STREAMERS, ...TEMP_STREAMERS]) {
    const lv = currentLive[s.uid];
    if (lv) liveNow.push({ s, lv });
  }
  if (liveNow.length) {
    lines.push(`<b>🔴 正在录制 ${liveNow.length}</b>`);
    for (const it of liveNow) {
      idx++;
      const t = String(it.lv.title || '').slice(0, 20);
      lines.push(`  ${idx}. ${escapeHtml(it.s.name)}${t ? ' · ' + escapeHtml(t) : ''}`);
    }
    lines.push('');
  }
  const longs = [...STREAMERS].sort((a, b) => String(a.name).localeCompare(String(b.name), 'ja'));
  lines.push(`<b>♾️ 长期 ${longs.length}</b>`);
  if (!longs.length) lines.push('  —');
  for (const s of longs) { idx++; lines.push(`  ${idx}. ${escapeHtml(s.name)}`); }
  lines.push('');
  const temps = [...TEMP_STREAMERS].sort((a, b) => (b.remainStreams || 0) - (a.remainStreams || 0));
  lines.push(`<b>⏰ 临时 ${temps.length}</b>`);
  if (!temps.length) lines.push('  —');
  for (const s of temps) { idx++; lines.push(`  ${idx}. ${escapeHtml(s.name)} · 剩${s.remainStreams}场`); }
  if (recentUploads.length) {
    lines.push('');
    const upCount = recentUploads.filter((x) => x.stage === 'upload').length;
    lines.push(upCount ? `<b>📤 正在上传到群里 ${upCount}</b>` : '<b>⚙️ 处理中</b>');
    for (const u of recentUploads) lines.push(`  · ${u.name ? escapeHtml(u.name) + ' · ' : ''}${u.label || '处理中'}`);
  }
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: [[{ text: '⚙️ 管理', callback_data: 'manage' }, { text: '🔄 刷新', callback_data: 'refresh' }]] } };
}
function buildManagePayload() {
  const lines = ['<b>⚙️ 管理任务</b>', '', '点编号对应的按钮可以删除：', ''];
  const all = [];
  let idx = 0;
  for (const s of STREAMERS) { idx++; all.push({ ...s, no: idx }); lines.push(`${idx}. ${escapeHtml(s.name)}　<code>长期</code>`); }
  for (const s of TEMP_STREAMERS) { idx++; all.push({ ...s, no: idx }); lines.push(`${idx}. ${escapeHtml(s.name)}　<code>临时·剩${s.remainStreams}场</code>`); }
  if (!all.length) lines.push('（当前没有任务）');
  const rows = [];
  for (let i = 0; i < all.length; i += 4) rows.push(all.slice(i, i + 4).map((s) => ({ text: String(s.no), callback_data: `delask|${s.uid}` })));
  rows.push([{ text: '↩️ 返回清单', callback_data: 'refresh' }]);
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
}

let lastListText = '';
let listFailStreak = 0;
let lastListAlertAt = 0;
async function renderList(force) {
  if (!TG) return;
  const payload = buildListPayload();
  if (!force && payload.text === lastListText) return;
  const body = { chat_id: TG_CHAT_ID, text: payload.text, parse_mode: 'HTML', reply_markup: payload.reply_markup, disable_web_page_preview: true };
  if (listMessageId) {
    let lastDesc = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const j = await tg('editMessageText', { ...body, message_id: listMessageId });
        if (j && (j.ok || /message is not modified/i.test(j.description || ''))) { lastListText = payload.text; listFailStreak = 0; return; }
        lastDesc = (j && j.description) || 'edit failed';
        console.log(`edit list failed (attempt ${attempt}):`, lastDesc);
        if (/not found|message to edit/i.test(lastDesc)) break;
        await sleep(1500 * attempt);
      } catch (e) { lastDesc = String(e.message || e); await sleep(1500 * attempt); }
    }
    if (!/not found|message to edit/i.test(lastDesc)) {
      listFailStreak++;
      console.log('list refresh failed streak =', listFailStreak, 'lastErr =', String(lastDesc).slice(0, 120));
      if (listFailStreak >= 5 && Date.now() - lastListAlertAt > 30 * 60 * 1000) {
        lastListAlertAt = Date.now();
        await sendTemp(TG_CHAT_ID, '⚠️ 清单已有一阵刷不出来了，我会继续重试（' + escapeHtml(String(lastDesc).slice(0, 60)) + '）', 8000);
      }
      return;
    }
  }
  const j2 = await tg('sendMessage', body);
  if (j2 && j2.ok) {
    lastListText = payload.text;
    listFailStreak = 0;
    listMessageId = j2.result.message_id;
    await tg('pinChatMessage', { chat_id: TG_CHAT_ID, message_id: listMessageId, disable_notification: true });
    try { const cur = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')); cur._listMessageId = listMessageId; fs.writeFileSync(CFG_PATH, JSON.stringify(cur, null, 2)); } catch (e) {}
    saveConfig().catch((e) => console.log('saveConfig bg err', e.message));
  } else if (j2) console.log('send list failed:', j2.description);
}

function buildRulePayload() {
  const text = [
    '<b>📌 怎么加录制任务</b>',
    '',
    '把主播主页链接（creatorfans.co/creators/...）或直播间链接发到群里，bot 会回一排按钮：',
    '',
    '🎬 <b>录本场</b> — 只录现在正在播的这一场',
    '⏭️ <b>录下一场</b> — 跳过现在这场，录下一场',
    '📹 <b>本场+下一场(2场)</b> — 连着录 2 场',
    '📹 <b>录 3 场</b> — 连着录 3 场',
    '♾️ <b>长期录制</b> — 以后每场都录',
    '🗑 <b>删除任务</b> — 把这个主播从录制清单里删掉',
    '',
    '说明：只录公开免费的直播，带门票/密码的场次不录。',
    '其他：<code>/list</code> 看清单，<code>/del 名字</code> 删除，群里说「刷新清单」可刷新。',
  ].join('\n');
  return { text };
}
async function renderRuleCard() {
  if (!TG) return;
  const p = buildRulePayload();
  const body = { chat_id: TG_CHAT_ID, text: p.text, parse_mode: 'HTML', disable_web_page_preview: true };
  if (ruleMessageId) {
    const j = await tg('editMessageText', { ...body, message_id: ruleMessageId });
    if (j && (j.ok || /message is not modified/i.test(j.description || ''))) return;
    if (!j || !/not found|message to edit/i.test(j.description || '')) return;
  }
  const j2 = await tg('sendMessage', body);
  if (j2 && j2.ok) {
    ruleMessageId = j2.result.message_id;
    await tg('pinChatMessage', { chat_id: TG_CHAT_ID, message_id: ruleMessageId, disable_notification: true });
    try { const cur = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')); cur._ruleMessageId = ruleMessageId; fs.writeFileSync(CFG_PATH, JSON.stringify(cur, null, 2)); } catch (e) {}
    console.log('rule card created:', ruleMessageId);
    saveConfig().catch((e) => console.log('saveConfig bg err', e.message));
  }
}

// ---------- 仓库保活 / 登录态预警 ----------
async function keepRepoAlive() {
  const DAY = 86400000;
  try {
    let last = 0, sha = null;
    const r = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/contents/heartbeat.json`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'cf-watchdog' },
    }, 15000);
    if (r.ok) {
      const j = await r.json(); sha = j.sha;
      try { last = new Date(JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')).at || 0).getTime(); } catch (e) {}
    }
    if (Date.now() - last < 25 * DAY) return;
    const body = { at: new Date().toISOString(), note: 'keep scheduled workflows enabled' };
    const payload = { message: 'chore: keep-alive heartbeat (prevent 60-day scheduled workflow disable)', content: Buffer.from(JSON.stringify(body)).toString('base64') };
    if (sha) payload.sha = sha;
    const put = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/contents/heartbeat.json`, {
      method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'cf-watchdog' },
      body: JSON.stringify(payload),
    }, 20000);
    console.log('[alive] heartbeat committed:', put.status);
  } catch (e) { console.log('[alive] err', e.message); }
}
let lastAuthCheckAt = 0;
async function checkAuthHealth() {
  if (Date.now() - lastAuthCheckAt < 6 * 3600 * 1000) return;
  lastAuthCheckAt = Date.now();
  try {
    const r = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/actions/secrets`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'cf-watchdog' },
    }, 15000);
    if (!r.ok) return;
    const j = await r.json();
    for (const s of j.secrets || []) {
      if (s.name !== 'CF_COOKIES') continue;
      const days = (Date.now() - new Date(s.updated_at).getTime()) / 86400000;
      if (days > 20) {
        await sendTemp(TG_CHAT_ID, '⚠️ CreatorFans 登录态已经 ' + Math.round(days) + ' 天没刷新了，可能快过期；如果录制失败请重新登录并更新 CF_COOKIES。', 20000);
        console.log('[auth] CF_COOKIES last updated', Math.round(days), 'days ago');
      }
    }
  } catch (e) { console.log('auth health err', e.message); }
}

// ---------- 清单变更操作 ----------
async function nameFromUid(uid) {
  const known = [...STREAMERS, ...TEMP_STREAMERS].find((s) => s.uid === uid);
  if (known && known.name) return known.name;
  const n = await fetchCreatorName(uid);
  return n || uid.slice(0, 8);
}
async function setTemp(uid, n, skipCurrent) {
  if (STREAMERS.some((s) => s.uid === uid)) return '已在长期列表，不用再加临时';
  const name = await nameFromUid(uid);
  let ignoreIds = [];
  if (skipCurrent) {
    try {
      const items = await fetchSlots();
      const live = items.find((x) => x.status === 'live' && (x.creatorId === uid || (x.creator && x.creator.id === uid)));
      if (live) ignoreIds = [live.id];
    } catch (e) {}
  }
  TEMP_STREAMERS = TEMP_STREAMERS.filter((s) => s.uid !== uid);
  if (n > 0) TEMP_STREAMERS.push({ uid, name, remainStreams: n, ignoreIds });
  await saveConfig();
  await renderList(true);
  return `${name}：录 ${n} 场${ignoreIds.length ? '（跳过当前这场）' : ''}`;
}
async function addLong(uid) {
  const name = await nameFromUid(uid);
  TEMP_STREAMERS = TEMP_STREAMERS.filter((s) => s.uid !== uid);
  if (!STREAMERS.some((s) => s.uid === uid)) STREAMERS.push({ uid, name });
  await saveConfig();
  await renderList(true);
  return `长期录制：${name}（每场都录）`;
}
async function removeBoth(uid) {
  const name = await nameFromUid(uid);
  const b = STREAMERS.length + TEMP_STREAMERS.length;
  STREAMERS = STREAMERS.filter((s) => s.uid !== uid);
  TEMP_STREAMERS = TEMP_STREAMERS.filter((s) => s.uid !== uid);
  if (STREAMERS.length + TEMP_STREAMERS.length === b) return `${name} 不在列表里`;
  await saveConfig();
  await renderList(true);
  return `已删除 ${name} 的全部任务`;
}

let lastUpdateId = 0;
async function handleCallback(cq) {
  const data = String(cq.data || '');
  const seg = data.split('|');
  const action0 = seg[0];
  const KNOWN = ['manage', 'now', 'next', 'add', 'long', 'del', 'delask', 'refresh', 'cancel'];
  const fromChat = (cq.message && cq.message.chat) || {};
  replyChat = fromChat.id || TG_CHAT_ID;
  const cqMessageId = cq.message && cq.message.message_id;
  const dropMsg = async () => {
    if (!cqMessageId || !fromChat.id || !replyChat) return;
    await tg('deleteMessage', { chat_id: replyChat, message_id: cqMessageId });
  };
  console.log('[bot] callback:', data);
  if (!KNOWN.includes(action0)) { await answerCallback(cq.id, '未识别操作: ' + action0); return; }
  uiView = 'list';
  if (action0 === 'cancel') { await answerCallback(cq.id, '已取消'); await dropMsg(); return; }
  if (action0 === 'manage') {
    const mp = buildManagePayload();
    await tg('editMessageText', { chat_id: replyChat || TG_CHAT_ID, message_id: cqMessageId, text: mp.text, parse_mode: 'HTML', reply_markup: mp.reply_markup });
    await answerCallback(cq.id, '管理任务');
    return;
  }
  if (action0 === 'refresh') {
    try {
      currentLive = await refreshLiveMap();
      await refreshRecentUploads();
    } catch (e) { console.log('refresh snapshot err', e.message); }
    await renderList(true);
    const d = new Date();
    await answerCallback(cq.id, '已刷新 ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'));
    return;
  }
  const cuid = seg[1];
  if (!cuid) { await answerCallback(cq.id, '参数丢失'); return; }
  if (action0 === 'delask') {
    const nm = await nameFromUid(cuid);
    const kb = { inline_keyboard: [[{ text: '✅ 确认删除', callback_data: `del|${cuid}` }, { text: '✖️ 取消', callback_data: 'cancel' }]] };
    await tg('sendMessage', { chat_id: replyChat || TG_CHAT_ID, text: `确定删除 <b>${escapeHtml(nm)}</b> 的全部录制任务？`, parse_mode: 'HTML', reply_markup: kb });
    await answerCallback(cq.id, '请确认');
    return;
  }
  let note = '';
  try {
    if (action0 === 'now') note = await setTemp(cuid, 1, false);
    else if (action0 === 'next') note = await setTemp(cuid, 1, true);
    else if (action0 === 'add') note = await setTemp(cuid, Math.max(1, parseInt(seg[2] || '2', 10) || 2), false);
    else if (action0 === 'long') note = await addLong(cuid);
    else if (action0 === 'del') note = await removeBoth(cuid);
  } catch (e) { note = '操作失败：' + e.message; console.log('callback action err', e.message); }
  await answerCallback(cq.id, '完成');
  await tgReply('✅ ' + escapeHtml(note));
  await dropMsg();
}

async function checkBotCommands(longPoll) {
  if (!TG) return;
  try {
    const url = longPoll
      ? `https://api.telegram.org/bot${TG}/getUpdates?timeout=25&limit=20&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D` + (lastUpdateId ? `&offset=${lastUpdateId + 1}` : '')
      : `https://api.telegram.org/bot${TG}/getUpdates?timeout=0&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D` + (lastUpdateId ? `&offset=${lastUpdateId + 1}` : '');
    const r = await fetchWithTimeout(url, {}, longPoll ? 40000 : FETCH_TIMEOUT);
    const j = await r.json();
    if (!j.ok) {
      const desc = String(j.description || '');
      if (!/Conflict|terminated by other/i.test(desc)) console.log('[bot] getUpdates failed:', desc);
      return;
    }
    if ((j.result || []).length) console.log('[bot] got', j.result.length, 'updates, lastId=', lastUpdateId);
    for (const u of j.result || []) {
      lastUpdateId = Math.max(lastUpdateId, u.update_id);
      const cq = u.callback_query;
      if (cq) { await handleCallback(cq); continue; }
      const msg = u.message || {};
      const chat0 = msg.chat || {};
      const isPrivate = chat0.type === 'private';
      if (!isPrivate && TG_CHAT_ID && String(chat0.id) !== TG_CHAT_ID) continue;
      replyChat = isPrivate ? chat0.id : TG_CHAT_ID;
      const cleanUp = async () => {
        if (isPrivate) return;
        try { await fetchWithTimeout(`https://api.telegram.org/bot${TG}/deleteMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chat0.id, message_id: msg.message_id }) }); } catch (e) {}
      };
      const text = (msg.text || '').trim();
      if (!text) continue;
      if (/^\/list/i.test(text)) {
        const lines = ['<b>长期</b>: ' + (STREAMERS.map((s) => escapeHtml(s.name)).join('、') || '空'), '<b>临时</b>: ' + (TEMP_STREAMERS.map((s) => escapeHtml(s.name) + '(' + s.remainStreams + ')').join('、') || '空')];
        await tgReply(lines.join('\n'));
        continue;
      }
      if (/^\/del/i.test(text)) {
        const arg = text.replace(/^\/del\s*/i, '').trim().toLowerCase();
        if (!arg) { await tgReply('要删谁？发 /del 名字'); continue; }
        const bid = parseUuid(arg);
        const b = STREAMERS.length + TEMP_STREAMERS.length;
        STREAMERS = STREAMERS.filter((s) => (bid ? s.uid !== bid : String(s.name).toLowerCase() !== arg));
        TEMP_STREAMERS = TEMP_STREAMERS.filter((s) => (bid ? s.uid !== bid : String(s.name).toLowerCase() !== arg));
        if (STREAMERS.length + TEMP_STREAMERS.length === b) { await tgReply('没找到 ' + escapeHtml(arg)); continue; }
        await saveConfig();
        await tgReply('🗑 已删除 ' + escapeHtml(arg));
        await renderList(true);
        continue;
      }
      if (/刷新|更新|重刷/.test(text) && /清单|列表/.test(text)) {
        try { currentLive = await refreshLiveMap(); await refreshRecentUploads(); } catch (e) {}
        await renderList(true);
        await tgReply('✅ 已刷新清单');
        continue;
      }
      // 只有带链接（uuid）的消息才当任务处理；普通聊天不回复、不删除
      if (!parseUuid(text)) continue;
      const resolved = await resolveStreamerUid(parseUuid(text));
      if (!resolved) { await tgReply('❌ 没认出这个主播，请发 CreatorFans 的主播主页或直播间链接'); await cleanUp(); continue; }
      const uid = resolved.uid;
      const name = resolved.name || (await nameFromUid(uid));
      const hasHint = /长期|一直|每次都|以后都|永久|本场不录|这场不录|当前不录|下一场|下场|下次开播|改成|调整为|剩\s*\d+\s*场|\d+\s*场/.test(text);
      if (!hasHint) {
        replyChat = isPrivate ? chat0.id : TG_CHAT_ID;
        await sendOptions(uid, name, replyChat || TG_CHAT_ID);
        await cleanUp();
        continue;
      }
      const mChange = text.match(/改成\s*(\d+)\s*场|改\s*(\d+)\s*场|剩\s*(\d+)\s*场|调整为\s*(\d+)\s*场/);
      if (mChange) {
        const nn = parseInt(mChange[1] || mChange[2] || mChange[3] || mChange[4], 10);
        const ex = TEMP_STREAMERS.find((s) => s.uid === uid);
        if (!ex) { await tgReply('这个主播不在临时列表（长期任务不需要场次）'); continue; }
        if (nn <= 0) { TEMP_STREAMERS = TEMP_STREAMERS.filter((s) => s.uid !== uid); await tgReply(`✅ ${escapeHtml(name)} 场次改为 0，任务已移除`); }
        else { ex.remainStreams = nn; await tgReply(`✅ ${escapeHtml(name)} 剩余场次改为 ${nn} 场`); }
        await saveConfig();
        await renderList(true);
        continue;
      }
      const isLong = /长期|一直|每次都|以后都|永久/.test(text);
      const skipCurrent = /本场不录|这场不录|当前不录|下一场|下场|下次开播/.test(text);
      const mNum = text.match(/(\d+)\s*场/);
      const n = mNum ? Math.max(1, parseInt(mNum[1], 10)) : 1;
      let note;
      if (isLong) note = await addLong(uid);
      else note = await setTemp(uid, n, skipCurrent);
      await tgReply('✅ ' + escapeHtml(note));
      await cleanUp();
    }
  } catch (e) {
    if (e.name !== 'TimeoutError') console.log('bot poll err', e.message);
  }
}

// ---------- 录制 run 状态（防重复） ----------
let runsCache = { at: 0, runs: [] };
function runActive(r) { return ['in_progress', 'queued', 'pending', 'waiting'].includes(r.status); }
async function fetchRecordRuns(force) {
  if (!force && Date.now() - runsCache.at < 10000) return runsCache.runs;
  try {
    const r = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/actions/workflows/record.yml/runs?per_page=30`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'cf-watchdog' },
    }, 12000);
    if (!r.ok) return runsCache.runs;
    const j = await r.json();
    runsCache = { at: Date.now(), runs: j.workflow_runs || [] };
    return runsCache.runs;
  } catch (e) { console.log('runs fetch err', e.message); return runsCache.runs; }
}
function partOf(r) { const m = String(r.display_title || r.name || '').match(/\sP(\d+)\s*$/); return m ? parseInt(m[1], 10) : 0; }
function runsFor(runs, short) {
  const re = new RegExp('\\[' + short + '\\]', 'i');
  return runs.filter((r) => re.test(String(r.display_title || r.name || '')));
}
// 读上传台账 uploads.json（30 秒缓存）：看上一段是不是「到时间上限被切段」（timeLimited）
let uploadsCache = { at: 0, list: [] };
async function fetchUploads() {
  if (Date.now() - uploadsCache.at < 30000) return uploadsCache.list;
  try {
    const r = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/contents/uploads.json`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'cf-watchdog' },
    }, 10000);
    if (r.ok) {
      const j = await r.json();
      const list = JSON.parse(Buffer.from(j.content || '', 'base64').toString('utf8') || '[]');
      uploadsCache = { at: Date.now(), list: Array.isArray(list) ? list : [] };
    }
  } catch (e) { console.log('uploads fetch err', e.message); }
  return uploadsCache.list;
}

async function dispatch(workflow, inputs) {
  const url = `https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`;
  try {
    const r = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'main', inputs: inputs || {} }),
    });
    console.log('dispatch', workflow, r.status, JSON.stringify(inputs || {}));
    return r.ok;
  } catch (e) { console.log('dispatch err', workflow, e.message); return false; }
}

async function refreshLiveMap() {
  const items = await fetchSlots();
  const uids = new Set([...STREAMERS, ...TEMP_STREAMERS].map((s) => s.uid));
  const map = {};
  for (const it of items) {
    const uid = it.creator && it.creator.id;
    if (uid && uids.has(uid) && it.status === 'live' && !map[uid]) map[uid] = it;
  }
  return map;
}

(async () => {
  const start = Date.now();
  let rounds = 0;
  let consecutiveFail = 0;

  // bot 长轮询独立循环（timeout=25）
  (async () => {
    for (;;) {
      try { await checkBotCommands(true); } catch (e) { await sleep(1500); }
    }
  })();

  // 单实例保护：等旧 watchdog 退出再干活
  const MY_RUN_ID = process.env.GITHUB_RUN_ID || '';
  if (MY_RUN_ID) {
    for (let w = 0; w < 12; w++) {
      let others = [];
      try {
        const rr = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/actions/workflows/watchdog.yml/runs?per_page=10&status=in_progress`, {
          headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'cf-watchdog' },
        }, 15000);
        const jj = await rr.json();
        others = (jj.workflow_runs || []).filter((r) => String(r.id) !== String(MY_RUN_ID));
      } catch (e) { console.log('instance check err', e.message); }
      if (!others.length) break;
      console.log(`waiting for ${others.length} old instance(s) to stop:`, others.map((r) => r.id).join(','));
      await sleep(15000);
    }
  }
  console.log('watchdog start', new Date().toISOString(), 'longTerm', STREAMERS.length, 'temp', TEMP_STREAMERS.length);
  try { await refreshLiveMap().then((m) => { currentLive = m; }); } catch (e) {}
  try { await renderList(); } catch (e) { console.log('initial renderList err', e.message); }
  try { await renderRuleCard(); } catch (e) { console.log('initial renderRuleCard err', e.message); }

  while (Date.now() - start < MAX_RUN_MS) {
    rounds++;
    let roundOk = false;
    try {
      const items = await fetchSlots();
      roundOk = true;
      const monitored = new Map();
      for (const s of [...STREAMERS, ...TEMP_STREAMERS]) monitored.set(s.uid, s);

      // 当前直播（只认监控列表里的主播）
      const liveByUid = {};
      for (const it of items) {
        const uid = it.creator && it.creator.id;
        if (!uid || !monitored.has(uid)) continue;
        if (it.status === 'live' && !liveByUid[uid]) liveByUid[uid] = it;
      }
      currentLive = liveByUid;

      let runs = await fetchRecordRuns(true);
      let activeRuns = runs.filter(runActive);

      // 即将开播（3 分钟内）→ 预热派发
      for (const it of items) {
        if (it.status !== 'scheduled') continue;
        const uid = it.creator && it.creator.id;
        const s = monitored.get(uid);
        if (!s) continue;
        if (it.ticketPoint != null || it.hasPasscode) continue; // 只录公开免费场
        const ms = new Date(it.startAt).getTime() - Date.now();
        if (!(ms > -30000 && ms < 180000)) continue;
        if (s.ignoreIds && s.ignoreIds.includes(it.id)) continue;
        const short = String(it.id).slice(0, 8);
        const key = 'pre:' + uid + '|' + it.id;
        if (seenShort(short)) continue;
        const rr = runsFor(runs, short);
        if (rr.some(runActive) || rr.some((r) => r.conclusion === 'success')) continue;
        if (rr.filter((r) => r.conclusion === 'failure').length >= 2) continue;
        console.log('PREWARM', s.name, 'in', Math.round(ms / 1000) + 's', it.id);
        const okp = await dispatch('record.yml', { live_id: it.id, live_short: short, streamer_uid: uid, streamer_name: s.name || '', prewarm: '1', part: '1' });
        if (okp) {
          markShort(short);
          lastDispatchAt[short] = Date.now();
          runs = await fetchRecordRuns(true);
          activeRuns = runs.filter(runActive);
        }
      }

      // 正在直播 → 开录
      for (const [uid, it] of Object.entries(liveByUid)) {
        const s = monitored.get(uid);
        if (!s) continue;
        if (s.ignoreIds && s.ignoreIds.includes(it.id)) continue;
        const short = String(it.id).slice(0, 8);
        if (Date.now() - (lastDispatchAt[short] || 0) < 120000) continue; // 刚派发过（等 runs API 追上）
        if (it.ticketPoint != null || it.hasPasscode) {
          console.log('skip non-public (ticket/passcode):', s.name, it.id);
          markShort(short);
          continue;
        }
        runs = await fetchRecordRuns(true);
        const rr = runsFor(runs, short);
        if (rr.some(runActive)) continue;
        const succ = rr.filter((r) => r.conclusion === 'success');
        let part = 1;
        if (succ.length) {
          // 上一段 success：如果它是「到时间上限被切段」的，而且直播还在 → 接着录下一段
          const maxPart = Math.max(1, ...rr.map(partOf));
          const lastSucc = succ.slice().sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0))[0];
          const durMin = (new Date(lastSucc.updated_at || 0).getTime() - new Date(lastSucc.run_started_at || lastSucc.created_at || 0).getTime()) / 60000;
          // 优先看上传台账里的 timeLimited 标记；没有标记的旧记录退回用时长判断
          uploadsCache.at = 0; // 强制刷新台账，避免缓存过期导致误判「到点切段」而多续一段
          const ups = await fetchUploads();
          const up = ups.find((u) => String(u.liveId || '') === String(it.id) && Number(u.part || 1) === maxPart);
          const timeLimited = up && typeof up.timeLimited === 'boolean' ? up.timeLimited : (durMin >= PART_LIMIT_MIN);
          if (!timeLimited) { markShort(short); continue; } // 上一段自然录完 → 这场已结束
          part = maxPart + 1;
          console.log('CONTINUE', s.name, 'part', part, '(last run', Math.round(durMin), 'min, timeLimited=' + timeLimited + ')');
        }
        const lastSuccAt = succ.length ? Math.max(...succ.map((r) => new Date(r.updated_at || r.created_at || 0).getTime())) : 0;
        const failsAfterSucc = rr.filter((r) => (r.conclusion === 'failure' || r.conclusion === 'cancelled') && new Date(r.created_at || 0).getTime() > lastSuccAt).length;
        if (failsAfterSucc >= 3) {
          console.log('give up after 3 failed attempts:', s.name, short, 'part', part);
          markShort(short);
          continue;
        }
        console.log('LIVE', s.name, it.id, 'part', part, String(it.title || '').slice(0, 30));
        const ok = await dispatch('record.yml', { live_id: it.id, live_short: short, streamer_uid: uid, streamer_name: s.name || '', prewarm: '', part: String(part) });
        if (ok) {
          markShort(short);
          lastDispatchAt[short] = Date.now();
          runs = await fetchRecordRuns(true);
          activeRuns = runs.filter(runActive);
          if (part === 1 && typeof s.remainStreams === 'number') {
            s.remainStreams--;
            console.log('temp streamer', s.name, 'remaining:', s.remainStreams);
            if (s.remainStreams <= 0) {
              TEMP_STREAMERS = TEMP_STREAMERS.filter((x) => x.uid !== uid);
              console.log('temp streamer removed:', s.name);
            }
            await saveConfig();
          }
        } else {
          console.log('dispatch failed, will retry next round');
        }
      }
    } catch (e) {
      console.log('round err', e.message);
    }

    if (roundOk) {
      consecutiveFail = 0;
    } else {
      consecutiveFail++;
      console.log('round failed, consecutive =', consecutiveFail);
      if (consecutiveFail === 5 && Date.now() - lastAlertAt > 30 * 60 * 1000) {
        lastAlertAt = Date.now();
        await sendTemp(TG_CHAT_ID, '⚠️ 开播检测接口连续失败 5 次（网络或接口异常），我会继续重试。', 8000);
      }
      if (consecutiveFail >= MAX_CONSECUTIVE_FAIL) {
        console.log('too many consecutive failures, restart via dispatch');
        await dispatch('watchdog.yml', {});
        process.exit(0);
      }
    }

    lastBeat = Date.now();
    console.log('round', rounds, 'ok=' + roundOk, 'at', new Date().toISOString());
    if (rounds % 5 === 0 || recentUploads.length === 0) { await refreshRecentUploads(); }
    try { await keepRepoAlive(); } catch (e) { console.log('keepalive outer err', e.message); }
    try { await checkAuthHealth(); } catch (e) { console.log('auth health outer err', e.message); }
    try { await renderList(); } catch (e) { console.log('periodic renderList err', e.message); }

    await sleep(SLEEP);
  }

  if (Date.now() - start >= MAX_RUN_MS) {
    console.log('watchdog timeout, chaining next');
    await dispatch('watchdog.yml', {});
  }
  process.exit(0);

  // 进程内已派发的场次（所有失败/成功后仍防同一进程重复派发；重启靠 runs API 查）
  function seenShort(short) { return dispatchedShorts.has(String(short).toLowerCase()); }
  function markShort(short) { dispatchedShorts.add(String(short).toLowerCase()); }
})().catch((e) => { console.log('watchdog fatal', e); process.exit(1); });
