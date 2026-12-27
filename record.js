// CreatorFans 录制：Playwright 打开 /live/{slotId}（带登录 cookie）→ 页面内 recorder.js 取音 + 整页录屏
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

let LIVE_ID = process.env.LIVE_ID;
const STREAMER_UID = process.env.STREAMER_UID || '';
const OUT = process.env.OUT_DIR || 'out';
const PREWARM = String(process.env.PREWARM || '') === '1';
const MAX_SEC = Number(process.env.MAX_SEC || 0);
const PART = Number(process.env.PART || 1); // 第几段（分P上传）
const PART_SEC = Number(process.env.PART_SEC || 7200); // 每段最长秒数（默认 2 小时切段）
const CF_API = 'https://api.creatorfans.co';
const CF_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TG_TOK = process.env.TG_BOT_TOKEN;
const TG_CHAT = process.env.TG_CHAT;

if (!LIVE_ID) { console.log('no LIVE_ID, exit'); process.exit(0); }

let cookies = [];
try {
  const raw = JSON.parse((process.env.CF_COOKIES || '[]').replace(/^\uFEFF/, ''));
  cookies = raw.filter((c) => c && c.name && /creatorfans\.co$/i.test(String(c.domain || '')));
} catch (e) { console.log('cookie parse error', e.message); }
console.log('cookies loaded:', cookies.length, cookies.map((c) => c.name).join(','));

async function fail(msg) {
  console.log('::error::' + msg);
  if (TG_TOK && TG_CHAT) {
    try {
      await fetch(`https://api.telegram.org/bot${TG_TOK}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: TG_CHAT, text: '⚠️ CreatorFans 录制中止：' + msg }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {}
  }
  process.exit(1);
}
(async () => {
  if (!cookies.some((c) => c.name === 'fans_refresh_token')) {
    await fail('COOKIE INCOMPLETE: 缺 fans_refresh_token（当前: ' + cookies.map((c) => c.name).join(',') + '）');
  }
})();

function normalizeCookie(c) {
  return {
    name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
    expires: typeof c.expires === 'number' && c.expires > 0 ? Math.floor(c.expires) : -1,
    httpOnly: !!c.httpOnly, secure: !!c.secure,
    sameSite: ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite : 'Lax',
  };
}
async function cfSlot(id) {
  try {
    const r = await fetch(CF_API + '/public/live_stream_slots/' + encodeURIComponent(id), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    return j.liveStreamSlot || null;
  } catch (e) { return null; }
}
async function cfLiveNow(uid) {
  try {
    const q = uid ? '?creator_id=' + encodeURIComponent(uid) : '';
    const r = await fetch(CF_API + '/public/live_now' + q, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    return Array.isArray(j.items) ? j.items : [];
  } catch (e) { return []; }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const HEADLESS = process.env.HEADLESS !== '0';
  console.log('headless=' + HEADLESS, 'prewarm=' + PREWARM, 'max_sec=' + MAX_SEC);
  const browser = await chromium.launch({
    headless: HEADLESS,
    args: ['--autoplay-policy=no-user-gesture-required', '--disable-blink-features=AutomationControlled', '--use-fake-ui-for-media-stream', '--no-sandbox'],
  });
  const videoStartedAt = Date.now();
  const ctx = await browser.newContext({
    userAgent: CF_UA, viewport: { width: 720, height: 1280 }, locale: 'ja-JP',
    recordVideo: { dir: path.join(OUT, 'video'), size: { width: 720, height: 1280 } },
  });
  try { await ctx.addCookies(cookies.map(normalizeCookie)); } catch (e) { console.log('addCookies error', e.message); }

  // 录制结束/页面刷新后 cookie 会变（refresh token 轮换），必须写回 Secret
  async function persistCookies() {
    const pat = process.env.GH_PAT, repo = process.env.GITHUB_REPOSITORY;
    if (!pat || !repo) { console.log('no GH_PAT/GITHUB_REPOSITORY, skip secret persist'); return false; }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const sodium = require('libsodium-wrappers');
        await sodium.ready;
        const pkRes = await fetch(`https://api.github.com/repos/${repo}/actions/secrets/public-key`, { headers: { Authorization: `Bearer ${pat}`, Accept: 'application/vnd.github+json' } });
        if (!pkRes.ok) { await new Promise((r) => setTimeout(r, 2000 * attempt)); continue; }
        const pk = await pkRes.json();
        const value = JSON.stringify(cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || '/', expires: c.expires || -1, httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || 'Lax' })));
        const sealed = sodium.crypto_box_seal(sodium.from_string(value), sodium.from_base64(pk.key, sodium.base64_variants.ORIGINAL));
        const put = await fetch(`https://api.github.com/repos/${repo}/actions/secrets/CF_COOKIES`, {
          method: 'PUT', headers: { Authorization: `Bearer ${pat}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ encrypted_value: sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL), key_id: pk.key_id }),
        });
        console.log('secret persisted: CF_COOKIES', put.status, `(attempt ${attempt})`);
        if (put.ok) return true;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      } catch (e) { console.log(`persist err (attempt ${attempt}):`, e.message); await new Promise((r) => setTimeout(r, 2000 * attempt)); }
    }
    console.log('::warning::SECRET PERSIST FAILED 3x - token chain may break');
    if (TG_TOK && TG_CHAT) {
      try { await fetch(`https://api.telegram.org/bot${TG_TOK}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: TG_CHAT, text: '⚠️ CreatorFans 登录态写回失败！下次录制可能会掉登录，请尽快重新导出 cookie。' }) }); } catch (e) {}
    }
    return false;
  }
  async function syncCookies() {
    try {
      const fresh = await ctx.cookies();
      const list = fresh.filter((c) => /creatorfans\.co$/i.test(String(c.domain || '')));
      if (!list.length) return;
      const a = JSON.stringify(cookies.map((c) => [c.name, c.value]));
      const b = JSON.stringify(list.map((c) => [c.name, c.value]));
      if (a !== b) {
        console.log('cookies changed, syncing back to Secret');
        cookies = list.map((c) => ({ ...c, expires: typeof c.expires === 'number' ? c.expires : -1 }));
        await persistCookies();
      }
    } catch (e) { console.log('cookie sync err', e.message); }
  }

  // ===== 共享登录态（并发录制用）=====
  // 同一账号的 fans_refresh_token 只能由一处刷新，否则两个页面互相轮换 → 401。
  // auth.json 放在私有仓库 creatorfans-state；record.js 自己抢锁刷新，并拦截页面的
  // /auth/token/refresh 直接返回我们拿到的 access_token（页面不再直接调用刷新接口）。
  const STATE_REPO = process.env.STATE_REPO || 'pickhaverlogan04-blip/creatorfans-state';
  const GHT = process.env.GH_PAT || '';
  const GH_H = { Authorization: 'Bearer ' + GHT, Accept: 'application/vnd.github+json', 'User-Agent': 'cf-record' };
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  async function ghGet(name) {
    if (!GHT) return null;
    const r = await fetch(`https://api.github.com/repos/${STATE_REPO}/contents/${name}`, { headers: GH_H });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('ghGet ' + name + ' ' + r.status);
    const j = await r.json();
    let data = null; try { data = JSON.parse(Buffer.from(j.content || '', 'base64').toString('utf8')); } catch (e) {}
    return { data, sha: j.sha };
  }
  async function ghPut(name, data, sha, message) {
    const body = { message: message || ('state: ' + name), content: Buffer.from(JSON.stringify(data)).toString('base64') };
    if (sha) body.sha = sha;
    const r = await fetch(`https://api.github.com/repos/${STATE_REPO}/contents/${name}`, { method: 'PUT', headers: { ...GH_H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return r.ok;
  }
  async function ghDel(name, sha) {
    if (!sha) return;
    await fetch(`https://api.github.com/repos/${STATE_REPO}/contents/${name}`, { method: 'DELETE', headers: { ...GH_H, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'state: release ' + name, sha }) }).catch(() => {});
  }
  let tokenCache = null;
  async function applyStateCookies(list) {
    if (!Array.isArray(list) || !list.length) return;
    cookies = list;
    await ctx.addCookies(list.map(normalizeCookie)).catch((e) => console.log('applyStateCookies err', e.message));
  }
  async function ensureAccessToken() {
    if (tokenCache && tokenCache.expires_at > Date.now() + 30000) return tokenCache;
    for (let attempt = 0; attempt < 30; attempt++) {
      let lock = null;
      try { lock = await ghGet('auth.lock'); } catch (e) { console.log('lock read err', e.message); }
      if (lock && lock.data && Date.now() - (lock.data.at || 0) < 90000) { await sleepMs(3000); continue; }
      let gotLock = false;
      try { gotLock = await ghPut('auth.lock', { at: Date.now(), by: process.env.GITHUB_RUN_ID || '' }, lock ? lock.sha : null, 'state: lock'); } catch (e) {}
      if (!gotLock) { await sleepMs(2500); continue; }
      try {
        const st = await ghGet('auth.json');
        if (st && st.data && st.data.expires_at > Date.now() + 60000) {
          tokenCache = st.data; await applyStateCookies(st.data.cookies); return tokenCache;
        }
        const base = (st && st.data && Array.isArray(st.data.cookies) && st.data.cookies.length) ? st.data.cookies : cookies;
        const dev = base.find((c) => c.name === 'fans_device_id');
        const rt = base.find((c) => c.name === 'fans_refresh_token');
        if (!rt) throw new Error('no fans_refresh_token in state/env');
        const r = await fetch('https://api.creatorfans.co/auth/token/refresh', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json', Accept: 'application/json', Origin: 'https://creatorfans.co', Referer: 'https://creatorfans.co/', 'User-Agent': CF_UA,
            Cookie: (dev ? 'fans_device_id=' + dev.value + '; ' : '') + 'fans_refresh_token=' + rt.value,
          },
          body: '{}',
        });
        console.log('SELF_REFRESH', r.status);
        if (!r.ok) {
          const st2 = await ghGet('auth.json');
          if (st2 && st2.data && st2.data.expires_at > Date.now() + 60000) { tokenCache = st2.data; await applyStateCookies(st2.data.cookies); return tokenCache; }
          throw new Error('token refresh failed HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120));
        }
        const j = await r.json();
        const cs = base.map((c) => ({ ...c }));
        const lines = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
        for (const line of lines) {
          const first = line.split(';')[0]; const i = first.indexOf('='); if (i < 0) continue;
          const nm = first.slice(0, i).trim(); const val = first.slice(i + 1).trim();
          const ex = cs.find((c) => c.name === nm);
          if (ex) ex.value = val; else cs.push({ name: nm, value: val, domain: 'api.creatorfans.co', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' });
        }
        const expIn = Number(j.expires_in) || 900;
        const state = { access_token: j.access_token, expires_in: expIn, expires_at: Date.now() + expIn * 1000, cookies: cs, updated_at: new Date().toISOString(), by: process.env.GITHUB_RUN_ID || '' };
        const putOk = await ghPut('auth.json', state, st ? st.sha : null, 'state: refresh access token');
        console.log('state auth.json written', putOk);
        tokenCache = state; await applyStateCookies(cs);
        return state;
      } finally {
        try { const l = await ghGet('auth.lock'); if (l && l.sha) await ghDel('auth.lock', l.sha); } catch (e) {}
      }
    }
    console.log('ensureAccessToken: could not get lock, falling back to page refresh');
    return null;
  }

  const page = await ctx.newPage();
  // 拦截页面的刷新请求：用共享 state 里的 token，不再让页面直接打 /auth/token/refresh
  await page.route('**/auth/token/refresh', async (route) => {
    try {
      const st = await ensureAccessToken();
      if (!st || !st.access_token) return route.continue();
      const left = Math.max(60, Math.floor((st.expires_at - Date.now()) / 1000));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ access_token: st.access_token, expires_in: left, creator_status: false, live_creator: false }) });
    } catch (e) { console.log('route refresh err', e.message); try { await route.continue(); } catch (e2) {} }
  });
  // 页面加载前先用 state 里最新的 cookie（如果有）
  if (GHT) {
    try {
      const st0 = await ghGet('auth.json');
      if (st0 && st0.data && Array.isArray(st0.data.cookies) && st0.data.cookies.length) {
        console.log('using shared auth.json cookies, expires_at', new Date(st0.data.expires_at).toISOString());
        await applyStateCookies(st0.data.cookies);
      }
    } catch (e) { console.log('initial state read err', e.message); }
  }
  // 诊断：登录续期/入房相关接口的状态码 + 页面 console 错误（不打印 token）
  page.on('response', (r) => {
    const u = r.url();
    if (/\/auth\/(token\/refresh|login|oauth)|\/live_stream_slots\/[^/]+\/(join|access)|\/public\/live_stream_slots/.test(u)) {
      console.log('RESP', r.status(), r.request().method(), u.replace(/\?.*$/, '').slice(0, 120));
    }
  });
  page.on('console', (m) => { if (m.type() === 'error') console.log('PAGE_ERR', String(m.text() || '').slice(0, 200)); });
  let segIndex = 1;
  let count = 0;
  const segFirstChunkAt = {}; // 每个分段第一个 chunk 落盘时间（Date.now）——重载后页面 __recState 会重置，不能再用它当全片起点
  await page.exposeFunction('__deliverChunk', (b64, idx) => {
    try {
      const buf = Buffer.from(b64, 'base64');
      const dir = path.join(OUT, 'segs', 's' + segIndex);
      fs.mkdirSync(dir, { recursive: true });
      const name = `part_${String(idx).padStart(4, '0')}.webm`;
      fs.writeFileSync(path.join(dir, name), buf);
      if (!segFirstChunkAt[segIndex]) { segFirstChunkAt[segIndex] = Date.now(); console.log('SEG_START s' + segIndex + ' at ' + segFirstChunkAt[segIndex]); }
      count++;
      if (idx <= 3 || idx % 10 === 0) console.log(`chunk s${segIndex} #${idx} saved ${buf.length} bytes`);
    } catch (e) { console.log('save chunk error', e.message); }
  });
  await page.addInitScript({ path: path.join(__dirname, 'recorder.js') });
  page.on('crash', () => console.log('PAGE CRASHED'));
  const liveUrl = () => 'https://creatorfans.co/live/' + LIVE_ID;

  // 预热：还没开播就先等（最多 5 分钟），开播后再进页面
  if (PREWARM) {
    let waited = 0;
    while (waited < 900000) {
      const s = await cfSlot(LIVE_ID);
      if (s && s.status === 'live') break;
      await page.waitForTimeout(5000);
      waited += 5000;
    }
    console.log('prewarm wait done', waited + 'ms');
  }

  console.log('goto', liveUrl());
  await page.goto(liveUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('goto err', e.message));
  await page.waitForTimeout(4000);
  if (/\/login/.test(page.url())) {
    await page.waitForTimeout(5000);
    if (/\/login/.test(page.url())) await fail('打开直播页被重定向到登录页 ' + page.url());
  }

  // 兜底点击（recorder.js 的 autoEnter 也会点）
  async function fallbackClick() {
    try {
      const p = page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button,a[role=button]'));
        const b = btns.find((x) => /同意して|18歳以上です|参加する|入室する|視聴する|視聴を開始|再生する|音を出す|音声を有効|ミュート解除/.test((x.innerText || '')));
        if (b) { b.click(); return 'clicked:' + (b.innerText || '').trim().slice(0, 24); }
        return 'no-button(' + btns.length + ')';
      }).catch((e) => 'ERR:' + e.message);
      return await Promise.race([p, new Promise((res) => setTimeout(() => res('fallback-timeout'), 8000))]);
    } catch (e) { return 'ERR:' + e.message; }
  }

  async function waitEnter(timeoutMs) {
    const ok = await page.waitForFunction(() => window.__recState && (window.__recState.tracks > 0 || window.__recState.entered === true), { timeout: timeoutMs }).then(() => true).catch(() => false);
    if (!ok) console.log('ENTER fallback click:', await fallbackClick());
    if (!ok) {
      const ok2 = await page.waitForFunction(() => window.__recState && (window.__recState.tracks > 0 || window.__recState.entered === true), { timeout: 20000 }).then(() => true).catch(() => false);
      if (ok2) return true;
    }
    return ok;
  }

  // 预热派发时页面可能还没 live（最多等 4 分钟）
  const enterOk = await waitEnter(PREWARM ? 240000 : 90000);
  console.log('ENTER confirmed:', enterOk);
  let enterState = null;
  try {
    enterState = await Promise.race([
      page.evaluate(() => ({ rec: window.__recState || null, url: location.href, media: document.querySelectorAll('audio,video').length, text: document.body.innerText.slice(0, 300) })),
      new Promise((r) => setTimeout(() => r({ timeout: true }), 8000)),
    ]);
  } catch (e) { enterState = { err: e.message }; }
  console.log('ENTER state:', JSON.stringify(enterState));
  if (!enterOk) {
    fs.writeFileSync(path.join(OUT, 'enter-fail.json'), JSON.stringify(enterState, null, 1));
    if (/\/login/.test(page.url())) await fail('入场失败，页面停在登录页 ' + page.url());
    await fail('入场失败：没有拿到音轨（可能被门票/密码挡住或页面结构变了）');
  }
  fs.writeFileSync(path.join(OUT, 'enter-ok.json'), JSON.stringify(enterState, null, 1));

  // ===== 声音：CreatorFans 播放器默认静音，必须用“真实点击”点掉「タップして音を出す」/喇叭按钮 =====
  // 页面里 el.click() 不算用户手势，audio.play() 会被浏览器拒绝 → 录出来是假有声（-50dB）。
  let soundOkAt = 0;
  async function ensureSound(verbose) {
    try {
      const info = await Promise.race([
        page.evaluate(() => {
          const a = document.querySelector('audio[data-testid="live-player-audio"]');
          const b = document.querySelector('button[data-testid="live-player-sound"]');
          const overlay = [...document.querySelectorAll('button')].some((x) => /タップして音を出す/.test(x.innerText || ''));
          return { aMuted: a ? a.muted : null, aPaused: a ? a.paused : null, aCt: a ? Math.round(a.currentTime || 0) : null, soundAria: b ? b.getAttribute('aria-label') : null, overlay };
        }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('sound eval timeout')), 8000)),
      ]);
      const needClick = info.overlay || info.soundAria === '音を出す' || info.aMuted === true || info.aPaused === true;
      if (needClick) {
        // 依次尝试：中间「タップして音を出す」→ 底部喇叭 → 右上角喇叭(×)（移动端布局是右上角这个）
        try {
          const overlayBtn = page.locator('button', { hasText: 'タップして音を出す' }).first();
          if (await overlayBtn.count()) await overlayBtn.click({ timeout: 3000 });
        } catch (e) { console.log('sound click overlay err', e.message); }
        try {
          const sb = page.locator('button[data-testid="live-player-sound"][aria-label="音を出す"]').first();
          if (await sb.count()) await sb.click({ timeout: 3000 });
        } catch (e) { console.log('sound click btn err', e.message); }
        try {
          const hb = page.locator('button[data-testid="live-player-sound-hint"][aria-label="音を出す"]').first();
          if (await hb.count()) await hb.click({ timeout: 3000 });
        } catch (e) { console.log('sound click hint err', e.message); }
        await page.waitForTimeout(800);
      }
      // 音量拉满：滑块 max=1，把 range 值设 1（React 受控 input 用原生 setter + input 事件）
      try {
        const vol = await page.evaluate(() => {
          const range = document.querySelector('[data-testid="live-player-sound-control"] input[type="range"]');
          if (range) {
            const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            set.call(range, range.max || '1');
            range.dispatchEvent(new Event('input', { bubbles: true }));
            range.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const a = document.querySelector('audio[data-testid="live-player-audio"]');
          if (a) a.volume = 1;
          return { range: range ? range.value : null, audioVol: a ? a.volume : null };
        });
        console.log('VOLUME', JSON.stringify(vol));
      } catch (e) { console.log('volume set err', e.message); }
      const evalT = (fn, ms) => Promise.race([page.evaluate(fn).catch((e) => { console.log('ensureSound eval err', e.message); return null; }), new Promise((res) => setTimeout(() => res(null), ms))]);
      let info2 = await evalT(() => {
        const a = document.querySelector('audio[data-testid="live-player-audio"]');
        return { aMuted: a ? a.muted : null, aPaused: a ? a.paused : null, aCt: a ? Math.round(a.currentTime || 0) : null };
      }, 8000);
      if (info2 && info2.aPaused) {
        await evalT(async () => { try { const a = document.querySelector('audio[data-testid="live-player-audio"]'); if (a) await a.play(); } catch (e) {} }, 5000);
        await page.waitForTimeout(600);
        info2 = await evalT(() => { const a = document.querySelector('audio[data-testid="live-player-audio"]'); return { aMuted: a ? a.muted : null, aPaused: a ? a.paused : null, aCt: a ? Math.round(a.currentTime || 0) : null }; }, 8000);
      }
      if (verbose || needClick) console.log('SOUND', JSON.stringify(info), '->', JSON.stringify(info2));
      const ok = info2 ? (info2.aMuted === false && info2.aPaused === false) : false;
      if (ok) soundOkAt = Date.now();
      return ok;
    } catch (e) { console.log('ensureSound err', e.message); return false; }
  }

  // 裁剪区域：只要播放器画面，不要下面的直播评论
  try {
    const crop = await page.evaluate(() => {
      const p = document.querySelector('[data-testid="live-player"]') || document.querySelector('video');
      if (!p) return null;
      const r = p.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    });
    if (crop && crop.w > 100 && crop.h > 50) {
      fs.writeFileSync(path.join(OUT, 'crop.json'), JSON.stringify(crop));
      console.log('CROP', JSON.stringify(crop));
    } else console.log('CROP skipped (player rect not usable)', JSON.stringify(crop));
  } catch (e) { console.log('crop err', e.message); }

  await ensureSound(true);

  // ===== 音量自检 =====
  function curSegDir() { return path.join(OUT, 'segs', 's' + segIndex); }
  function measureVolume() {
    let parts = [];
    try { parts = fs.readdirSync(curSegDir()).filter((f) => /^part_\d+\.webm$/.test(f)).sort(); } catch (e) { return { mv: null, frozen: false, n: 0 }; }
    if (!parts.length) return { mv: null, frozen: false, n: 0 };
    let frozen = false;
    if (parts.length >= 3) {
      try {
        const h = parts.slice(-3).map((p) => crypto.createHash('md5').update(fs.readFileSync(path.join(curSegDir(), p))).digest('hex'));
        frozen = h[0] === h[1] && h[1] === h[2];
      } catch (e) {}
    }
    const tail = parts.length > 8 ? [parts[0]].concat(parts.slice(-8)) : parts;
    const probe = path.join(os.tmpdir(), 'cf_probe.webm');
    try {
      const fd = fs.openSync(probe, 'w');
      for (const p of tail) fs.writeSync(fd, fs.readFileSync(path.join(curSegDir(), p)));
      fs.closeSync(fd);
    } catch (e) { return { mv: null, frozen, n: parts.length }; }
    const run = (args) => {
      const r = spawnSync('ffmpeg', ['-hide_banner'].concat(args).concat(['-af', 'volumedetect', '-f', 'null', '-']), { encoding: 'utf8', timeout: 90000 });
      const txt = String((r.stderr || '') + (r.stdout || ''));
      const m = txt.match(/mean_volume:\s*(-?[\d.]+) dB/);
      return m ? parseFloat(m[1]) : null;
    };
    let mv = run(['-sseof', '-20', '-i', probe]);
    if (mv === null) mv = run(['-i', probe]);
    return { mv, frozen, n: parts.length };
  }

  let reloginCount = 0;
  let loginFailStreak = 0;
  async function ensureInRoom() {
    try {
      const u = page.url();
      const loggedOut = /\/login/.test(u);
      const has = await page.evaluate(() => { try { return !!(window.__recState && (window.__recState.tracks > 0 || window.__recState.entered === true)); } catch (e) { return false; } });
      if (loggedOut || !has) {
        reloginCount++;
        console.log('DETECTED left room / no audio, reload attempt', reloginCount, 'url=' + u);
        segIndex++;
        await page.goto(liveUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('reload err', e.message));
        await page.waitForTimeout(5000);
        if (/\/login/.test(page.url())) {
          loginFailStreak++;
          console.log('still on login page after reload, streak =', loginFailStreak);
          if (loginFailStreak >= 3) await fail('连续 3 次重载仍在登录页，cookie 已失效');
          return;
        }
        loginFailStreak = 0;
        await waitEnter(60000);
      }
    } catch (e) { console.log('ensureInRoom err', e.message); }
  }

  const started = Date.now();
  let lastLog = 0, volChecks = 0, lastLiveConfirmedAt = Date.now(), silentStreak = 0, evalFails = 0;
  let lastCookieSync = 0;
  let partTimeLimited = false;
  let lastReloadAt = Date.now(); // 定期重载页面，防长直播页面变卡/无响应
  // 任何可能卡住的 await 都用 T() 包一层（2026-12-22 教训：2h 到点切段时主循环卡在某个 await，job 一直 in_progress）
  const T = (p, ms, label) => Promise.race([Promise.resolve(p).catch((e) => { console.log('T err ' + label, e && e.message); return null; }), new Promise((res) => setTimeout(() => { console.log('T TIMEOUT ' + label + ' ' + ms + 'ms'); res(null); }, ms))]);
  const REOPEN_TOLERANCE_MS = 5 * 60 * 1000;
  const myIdAtStart = LIVE_ID;

  while (true) {
    await page.waitForTimeout(15000);
    if (Date.now() - started > 30000 && (Date.now() - started) % 60000 < 16000) await T(ensureInRoom(), 150000, 'ensureInRoom');
    // 共享 state 仓库已接管 token 续期；不再每 60 秒物理 syncCookies（实测 ctx.cookies()/persist 可能>30s，只会拖慢循环）。结束收尾时再做一次带超时的 syncCookies。
    // 声音掉了（被静音/重载后重置）就重新点喇叭
    if (Date.now() - soundOkAt > 20000) await T(ensureSound(false), 30000, 'ensureSound');
    // 每 30 分钟重载一次直播页（换新分段），避免长时间运行后页面无响应把录制卡死
    if (Date.now() - lastReloadAt > 30 * 60 * 1000) {
      lastReloadAt = Date.now();
      segIndex++;
      console.log('PERIODIC_RELOAD at', Math.round((Date.now() - started) / 60000), 'min');
      await T(page.goto(liveUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('periodic reload err', e.message)), 70000, 'periodicReload');
      await page.waitForTimeout(5000);
      await T(waitEnter(60000), 90000, 'periodicEnter');
    }

    let st = null;
    try {
      st = await Promise.race([
        page.evaluate(() => window.__recState || null),
        new Promise((_, rej) => setTimeout(() => rej(new Error('evaluate timeout')), 15000)),
      ]);
      evalFails = 0;
    } catch (e) {
      evalFails++;
      console.log('eval err', e.message, 'fails=' + evalFails);
      if (evalFails >= 6) { console.log('page unresponsive for', evalFails, 'rounds, stop recording'); break; }
    }

    if (st && Date.now() - lastLog > 60000) {
      console.log('state', JSON.stringify(st));
      lastLog = Date.now();
    }

    if (Date.now() - started > (volChecks + 1) * 90000) {
      volChecks++;
      const pr = measureVolume();
      console.log(`VOLUME_CHECK #${volChecks} mean_volume=${pr.mv} dB frozen=${pr.frozen} parts=${pr.n} (silent if ~-91)`);
      const dead = pr.frozen || (pr.mv !== null && pr.mv < -80);
      if (dead) {
        silentStreak++;
        console.log('AUDIO SILENT/STUCK, streak =', silentStreak, 'frozen=' + pr.frozen);
        if (silentStreak >= 2 || pr.frozen) {
          console.log('PERSISTENT SILENCE -> reload page and re-enter');
          segIndex++;
          try {
            await page.goto(liveUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
            await page.waitForTimeout(5000);
            await waitEnter(60000);
          } catch (e) { console.log('reload err', e.message); }
          silentStreak = 0;
        } else {
          console.log('first silent -> soft repair');
          try {
            const rep = await page.evaluate(() => (window.__repairAudio ? window.__repairAudio() : 'no-repair-hook'));
            console.log('REPAIR result:', rep);
          } catch (e) { console.log('repair err', e.message); }
        }
      } else if (pr.mv !== null) {
        silentStreak = 0;
      }
    }

    if (MAX_SEC > 0 && Date.now() - started > MAX_SEC * 1000) { console.log('max duration reached'); break; }
    if (PART_SEC > 0 && Date.now() - started > PART_SEC * 1000) {
      console.log('part time limit reached, part=' + PART);
      partTimeLimited = true;
      // 立刻派发下一段：不等 P1 合成/上传完（watchdog 要等 success 才派 P2，会断档十几分钟）
      try {
        const repo = process.env.GITHUB_REPOSITORY || 'pickhaverlogan04-blip/creatorfans-record';
        const token = process.env.GH_PAT || '';
        if (token) {
          const body = { ref: 'main', inputs: { live_id: LIVE_ID, live_short: String(LIVE_ID).slice(0, 8), streamer_uid: process.env.STREAMER_UID || '', streamer_name: process.env.STREAMER_NAME || '', prewarm: '', skip_upload: '0', max_sec: '0', part: String(PART + 1) } };
          const r = await fetch('https://api.github.com/repos/' + repo + '/actions/workflows/record.yml/dispatches', { method: 'POST', headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
          console.log('NEXT_PART dispatch -> part', PART + 1, r.status);
        } else console.log('NEXT_PART skip (no GH_PAT)');
      } catch (e) { console.log('NEXT_PART dispatch err', e.message); }
      break;
    }
    if (Date.now() - started > 5.4 * 3600 * 1000) { console.log('time guard'); break; }

    if (evalFails === 0 && Date.now() - started > 60000) {
      const s = await cfSlot(LIVE_ID);
      if (s && s.status === 'live') {
        lastLiveConfirmedAt = Date.now();
      } else if (s) {
        // 当前场次结束：看主播是不是很快重开了新一场
        const gapMs = Date.now() - lastLiveConfirmedAt;
        console.log('slot not live (status=' + s.status + '), gap=' + Math.round(gapMs / 1000) + 's');
        const lives = await cfLiveNow(STREAMER_UID);
        const other = lives.find((x) => x.id !== LIVE_ID && x.id !== myIdAtStart);
        if (other && gapMs <= REOPEN_TOLERANCE_MS) {
          console.log('stream RE-OPENED, following:', other.id);
          LIVE_ID = other.id;
          segIndex++;
          await page.goto(liveUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('follow goto err', e.message));
          await page.waitForTimeout(5000);
          await waitEnter(60000);
          lastLiveConfirmedAt = Date.now();
          continue;
        }
        console.log('stream ended, stop recording');
        break;
      } else {
        console.log('slot status unknown (network), keep recording');
      }
    }
  }

  // 结束收尾：每一步都加超时，任何一步卡住都不能拖死整个 job
  // （2026-12-21 教训：5.5h 收尾时某一步卡到 350 分钟 job 超时，整场被取消没上传）
  const withTimeout = (p, ms, label) => Promise.race([
    Promise.resolve(p).catch((e) => { console.log('withTimeout err ' + label, e && e.message); return null; }),
    new Promise((res) => setTimeout(() => { console.log('TIMEOUT ' + label + ' ' + ms + 'ms'); res(null); }, ms)),
  ]);
  let pageState = null;
  await withTimeout(page.evaluate(() => window.__stopRec && window.__stopRec()), 10000, 'stopRec');
  await page.waitForTimeout(8000);
  try { pageState = await withTimeout(page.evaluate(() => ({ startedAt: window.__recState && window.__recState.startedAt, firstTrackAt: window.__recState && window.__recState.firstTrackAt, tracks: window.__recState && window.__recState.tracks, chunks: window.__recState && window.__recState.chunks, err: window.__recState && window.__recState.err })), 10000, 'pageState'); } catch (e) {}
  console.log('page final state', JSON.stringify(pageState));
  try { fs.writeFileSync(path.join(OUT, 'sound-check.json'), JSON.stringify({ soundOkAt, at: Date.now() })); } catch (e) {}
  try { fs.writeFileSync(path.join(OUT, 'part-info.json'), JSON.stringify({ part: PART, partSec: PART_SEC, partTimeLimited, at: Date.now() })); } catch (e) {}

  await withTimeout(syncCookies(), 30000, 'syncCookies');

  try {
    const v = page.video();
    await withTimeout(page.close(), 20000, 'page.close');
    await withTimeout(ctx.close(), 30000, 'ctx.close');
    if (v) {
      const videoPath = await withTimeout(v.path(), 15000, 'video.path');
      console.log('video path', videoPath);
      if (videoPath && fs.existsSync(videoPath)) {
        fs.copyFileSync(videoPath, path.join(OUT, 'screen.webm'));
        console.log('screen.webm copied', fs.statSync(path.join(OUT, 'screen.webm')).size);
      }
    }
  } catch (e) { console.log('video save err', e.message); }

  // 裁掉开头的空白：以拿到第一路音轨的时刻为准
  try {
    const firstTrackAt = Number(pageState && pageState.firstTrackAt) || 0;
    const RENDER_BUFFER_MS = 3000;
    const offsetMs = firstTrackAt > 0 ? Math.max(0, firstTrackAt - videoStartedAt + RENDER_BUFFER_MS) : 0;
    fs.writeFileSync(path.join(OUT, 'audio_offset.txt'), String(offsetMs), 'utf8');
  try { fs.writeFileSync(path.join(OUT, 'seg-times.json'), JSON.stringify({ videoStartedAt, segs: segFirstChunkAt }), 'utf8'); } catch (e) {}
    console.log('blank head ms =', offsetMs, '(videoStartedAt=' + videoStartedAt + ', firstTrackAt=' + firstTrackAt + ')');
  } catch (e) { console.log('offset write err', e.message); }
  await withTimeout(browser.close(), 20000, 'browser.close');
  console.log('done, chunks =', count, 'segments =', segIndex);
  process.exit(0);
})().catch((e) => { console.log('record fatal', e); process.exit(1); });
