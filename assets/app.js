/* ============================================================
   数学进度看板 · 前端逻辑
   ------------------------------------------------------------
   状态存两处：
     1. 本机 localStorage（秒开、离线可看）
     2. 远端 GitHub 仓里的 state.json（唯一真相，换设备靠它）
   写入＝带 token 的 PUT 请求；没有 token 就只能看，改不动。
   ============================================================ */

/* ---------------- 远端配置 ---------------- */
const REPO = { owner: 'Eos010', repo: 'math-board', branch: 'main', path: 'state.json' };
const API = `https://api.github.com/repos/${REPO.owner}/${REPO.repo}/contents/${REPO.path}`;

const LS = {
  token: 'mb.token',
  state: 'mb.state',
  theme: 'mb.theme',
  tab: 'mb.tab',
  pulledAt: 'mb.pulledAt',
  dirty: 'mb.dirty'
};

/* ---------------- 文案 ---------------- */
const T_HW = ['○ 没做', '◐ 部分', '● 全做'];
const T_CL = ['— 没测', '✕ 过不了', '✓ 能做出'];
const T_VID = ['○ 没看', '◐ 一半', '● 看完'];
const T_NT = ['未转写', '转写一半', '已转写'];
const T_NT_SHORT = ['笔记 —', '笔记 ½', '笔记 ✓'];

/* ---------------- 状态 ---------------- */
let S = null;              // 当前状态
let sha = null;            // 远端文件的 blob sha，PUT 时必须带对
let dirty = false;         // 本机有未推送的改动
let inflight = false;
let saveTimer = 0;
const openDet = new Set(); // 展开的「判据/来源」
const gdOpen = { 2: true };// 高代章默认展开第二章

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

/* ---------------- base64 <-> 文本（UTF-8 安全） ---------------- */
function b64ToStr(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function strToB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin);
}

/* ---------------- 状态模型 ---------------- */
const hwKey = (n, i) => n + '-' + (i + 1);

function defaults() {
  const base = { parts: {}, nt: {}, hwx: {}, sd: {}, gd: {}, ts: '' };
  PART_GROUPS.forEach(g => { base.nt[g.id] = g.nt || 0; });
  HW_SETS.forEach(h => h.items.forEach((it, i) => { base.hwx[hwKey(h.n, i)] = it.st || 0; }));
  SD.forEach(x => { base.sd[x.id] = { hw: (x.def && x.def.hw) || 0, cl: 0 }; });
  GD.forEach(x => { base.gd[x.id] = { v: (x.def && x.def.v) || 0, hw: 0, cl: 0 }; });
  return base;
}

/* 把任意来源的 state 合到 base 上，未知键丢掉，缺的键补默认 */
function normalize(raw) {
  const base = defaults();
  if (!raw || typeof raw !== 'object') return base;
  if (raw.parts) Object.keys(raw.parts).forEach(p => { base.parts[p] = clamp(raw.parts[p]); });
  if (raw.nt) Object.keys(raw.nt).forEach(k => { if (k in base.nt) base.nt[k] = clamp(raw.nt[k]); });
  if (raw.hwx) Object.keys(raw.hwx).forEach(k => { if (k in base.hwx) base.hwx[k] = clamp(raw.hwx[k]); });
  if (raw.sd) Object.keys(raw.sd).forEach(k => {
    if (!base.sd[k]) return;
    base.sd[k] = { hw: clamp(raw.sd[k].hw), cl: clamp(raw.sd[k].cl) };
  });
  if (raw.gd) Object.keys(raw.gd).forEach(k => {
    if (!base.gd[k]) return;
    base.gd[k] = { v: clamp(raw.gd[k].v), hw: clamp(raw.gd[k].hw), cl: clamp(raw.gd[k].cl) };
  });
  base.ts = typeof raw.ts === 'string' ? raw.ts : '';
  return base;
}
function clamp(v) { v = Number(v) || 0; return v < 0 ? 0 : v > 2 ? 2 : Math.round(v); }

/* ---------------- 本机缓存 ---------------- */
function readCache() {
  try { return JSON.parse(localStorage.getItem(LS.state) || 'null'); } catch (e) { return null; }
}
function writeCache() {
  try { localStorage.setItem(LS.state, JSON.stringify(S)); } catch (e) { /* 隐私模式忽略 */ }
}

/* ---------------- 同步状态条 ---------------- */
function setSync(kind, text, showBtn) {
  const dot = $('#syncDot'), txt = $('#syncTxt'), btn = $('#syncBtn');
  if (!dot) return;
  dot.dataset.s = kind;
  txt.innerHTML = text;
  btn.hidden = !showBtn;
}

function token() { return localStorage.getItem(LS.token) || ''; }
function authHeaders(extra) {
  const h = Object.assign({ Accept: 'application/vnd.github+json' }, extra || {});
  const t = token();
  if (t) h.Authorization = 'Bearer ' + t;
  return h;
}

/* ---------------- 远端读 ---------------- */
async function pull() {
  const url = `${API}?ref=${REPO.branch}&t=${Date.now()}`;
  const res = await fetch(url, { headers: authHeaders(), cache: 'no-store' });
  if (res.status === 404) return { sha: null, state: null };
  if (res.status === 403) {
    throw new Error(token()
      ? 'token 被拒（HTTP 403）：可能没给这个仓的 Contents 读权限'
      : '未登录读额度用尽（GitHub 每小时 60 次）——过几分钟刷新，或在「设置」里粘 token（5000 次/小时）');
  }
  if (!res.ok) throw new Error('读取失败 HTTP ' + res.status);
  const j = await res.json();
  sha = j.sha;
  localStorage.setItem(LS.pulledAt, String(Date.now()));
  return { sha: j.sha, state: normalize(JSON.parse(b64ToStr(j.content))) };
}

/* 兜底快照：站点目录里的 state.snapshot.json，每次发布时由远端 state.json 复制而来。
   远端读不到（额度用尽／离线）时用它，至少不是空表格。 */
async function pullSnapshot() {
  try {
    const res = await fetch('state.snapshot.json?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return null;
    return normalize(await res.json());
  } catch (e) { return null; }
}

/* ---------------- 远端写 ---------------- */
async function push() {
  if (inflight) return;
  if (!dirty) return;
  if (!token()) {
    setSync('err', '只读模式：没有 token，改动只存在这台设备。<b>去「设置」粘一次 token</b>就能存到远端。');
    return;
  }
  inflight = true;
  setSync('busy', '正在保存到远端…');
  try {
    S.ts = stamp();
    const body = {
      message: 'progress: ' + S.ts,
      content: strToB64(JSON.stringify(S, null, 2)),
      branch: REPO.branch
    };
    if (sha) body.sha = sha;
    let res = await fetch(API, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    });
    /* 409＝远端被别处改过（两台设备同时开着）：重取 sha 再覆盖一次，后写的赢 */
    if (res.status === 409) {
      await pull();
      body.sha = sha;
      res = await fetch(API, {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body)
      });
    }
    if (res.status === 401 || res.status === 403) throw new Error('token 无效或没有写权限（HTTP ' + res.status + '）');
    if (!res.ok) throw new Error('保存失败 HTTP ' + res.status);
    const j = await res.json();
    sha = j.content.sha;
    dirty = false;
    localStorage.removeItem(LS.dirty);
    writeCache();
    setSync('ok', '已保存到远端 · <b>' + S.ts + '</b>');
  } catch (e) {
    setSync('err', '没存上：' + e.message + '（已留在本机，联网后点「立即保存」）', true);
  } finally {
    inflight = false;
    if (dirty && !saveTimer) scheduleSave(1500);
  }
}

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function scheduleSave(delay) {
  dirty = true;
  localStorage.setItem(LS.dirty, '1');
  writeCache();
  setSync('dirty', '有改动待保存…', true);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = 0; push(); }, delay || 900);
}

/* ---------------- 统计 ---------------- */
function stats() {
  const parts = S.parts;
  const fullP = Object.keys(parts).filter(k => parts[k] === 2).length;
  const halfP = Object.keys(parts).filter(k => parts[k] === 1).length;
  const ntFull = Object.keys(S.nt).filter(k => S.nt[k] === 2).length;
  const ntHalf = Object.keys(S.nt).filter(k => S.nt[k] === 1).length;
  const hwVals = [];
  HW_SETS.forEach(h => h.items.forEach((it, i) => hwVals.push(S.hwx[hwKey(h.n, i)] || 0)));
  const hwFull = hwVals.filter(v => v === 2).length;
  const hwHalf = hwVals.filter(v => v === 1).length;
  const clDone = SD.filter(x => S.sd[x.id].cl === 2).length;
  return { fullP, halfP, ntFull, ntHalf, hwFull, hwHalf, hwTotal: hwVals.length, clDone };
}

const pct = (a, b) => b ? Math.round(a / b * 100) : 0;

/* ---------------- 渲染：进度条 ---------------- */
function renderBars() {
  const s = stats();
  const bars = [
    { lb: '陈纪修视频', val: `${s.fullP} / 97` + (s.halfP ? `（${s.halfP} 半）` : ''), w: pct(s.fullP + s.halfP * .5, 97), cls: 'v' },
    { lb: '笔记已转写', val: `${s.ntFull} / ${PART_GROUPS.length} 节` + (s.ntHalf ? `（${s.ntHalf} 半）` : ''), w: pct(s.ntFull + s.ntHalf * .5, PART_GROUPS.length), cls: 'n' },
    { lb: '课后作业', val: `${s.hwFull} / ${s.hwTotal} 个 Ex` + (s.hwHalf ? `（${s.hwHalf} 部分）` : ''), w: pct(s.hwFull + s.hwHalf * .5, s.hwTotal), cls: 'h' },
    { lb: '闭卷能做', val: `${s.clDone} / ${SD.length} 节`, w: pct(s.clDone, SD.length), cls: 'c' }
  ];
  $('#bars').innerHTML = bars.map(b => `
    <div class="bar">
      <div class="lb"><span>${b.lb}</span><b>${b.val}</b></div>
      <div class="track"><div class="fill ${b.cls}" style="width:${b.w}%"></div></div>
    </div>`).join('');
}

/* ---------------- 渲染：数分 ---------------- */
function srcOf(id) {
  if (SRC[id]) return SRC[id];
  if (id.startsWith('gd1-') || ['gd2-1', 'gd2-2', 'gd2-3', 'gd2-4'].includes(id))
    return '谢启鸿视频＋手写笔记已转写（10 月下旬–11 月初，笔记库有对应文件）。';
  if (id.startsWith('sd')) return '<span class="weak">无来源记录：这是文件默认值，没人确认过。</span>';
  return '<span class="weak">无来源记录。</span>';
}

function renderSD() {
  /* 一、视频分P */
  let parts = `<div class="sec">视频 · 分P</div>`;
  let lastCh = '';
  PART_GROUPS.forEach(g => {
    if (g.ch !== lastCh) { parts += `<div class="sec" style="margin-top:14px">${g.ch}</div>`; lastCh = g.ch; }
    const chips = g.parts.map((p, i) => {
      const st = S.parts[p] || 0;
      return `<button type="button" class="chip" data-st="${st}" data-act="part" data-p="${p}"
        aria-label="P${p} ${T_VID[st]}" title="${T_VID[st]}">${st === 2 ? '●' : st === 1 ? '◐' : ''}P${p}<span class="idx">${i + 1}</span></button>`;
    }).join('');
    const nt = S.nt[g.id];
    parts += `<div class="card">
      <div class="card-h">
        <span class="t">${g.title}</span>
        <button type="button" class="tag ${nt === 2 ? 'nt' : nt === 1 ? 'half' : ''}" data-act="nt" data-g="${g.id}"
          title="点一下改笔记状态：未转写 → 一半 → 已转写">${T_NT_SHORT[nt]}</button>
        <span class="m">→ ${g.maps}</span>
        <a class="go" href="${BILI}${g.parts[0]}" target="_blank" rel="noopener">B站 ↗</a>
      </div>
      <div class="chips">${chips}</div>
    </div>`;
  });

  /* 二、作业（正太第 n 次） */
  const hwCards = HW_SETS.map(h => {
    const done = h.items.filter((it, i) => S.hwx[hwKey(h.n, i)] === 2).length;
    const rows = h.items.map((it, i) => {
      const st = S.hwx[hwKey(h.n, i)] || 0;
      return `<div class="hw-row">
        <span class="hw-ex">${it.ex}</span>
        <span class="hw-q">${it.q}</span>
        <span class="hw-meta">${it.cnt} 题${it.date ? ' · ' + it.date : ''}</span>
        <button type="button" class="st s${st}" data-act="hwx" data-n="${h.n}" data-i="${i}" aria-label="${it.ex} ${T_HW[st]}">${T_HW[st]}</button>
      </div>`;
    }).join('');
    return `<div class="card">
      <div class="card-h">
        <span class="t">第 ${h.n} 次作业</span>
        <span class="tag ${done === h.items.length ? 'nt' : done ? 'half' : ''}">${done} / ${h.items.length} 个 Ex</span>
        <span class="m">${h.items.map(i => i.ex).join(' ＋ ')}</span>
      </div>
      ${rows}
      ${h.src ? `<p class="fine">来源：${h.src}</p>` : ''}
    </div>`;
  }).join('');

  /* 三、闭卷按节 */
  let rows = '', ch = '';
  SD.forEach(x => {
    if (x.ch !== ch) { rows += `<div class="sec" style="margin-top:14px">${x.ch}</div>`; ch = x.ch; }
    const s = S.sd[x.id];
    rows += `<div class="card">
      <div class="row">
        <span class="no">${x.no}</span>
        <div>
          <span class="nm">${x.name}</span>
          <button type="button" class="src-btn" data-act="det" data-target="d-${x.id}" aria-label="看判据与来源">ⓘ</button>
          ${x.sub ? `<span class="sb">${x.sub}</span>` : ''}
          <div class="det ${openDet.has('d-' + x.id) ? 'on' : ''}" id="d-${x.id}">
            <b>判据</b>：${CRIT.cl}<br><b>来源</b>：${srcOf(x.id)}
          </div>
        </div>
        <div class="side">
          <button type="button" class="st s${s.cl}" data-act="sd" data-id="${x.id}" data-f="cl" aria-label="${x.name} 闭卷 ${T_CL[s.cl]}">${T_CL[s.cl]}</button>
          <a class="cjlink" href="${BILI}${x.cp[0]}" target="_blank" rel="noopener">陈纪修 P${x.cp[0]}–${x.cp[1]} ↗</a>
        </div>
      </div>
    </div>`;
  });

  $('#sd').innerHTML = parts +
    `<div class="sec">作业 · 正太第 n 次（按 Ex 记账）</div>` + hwCards +
    `<div class="sec">闭卷按节<span class="tag nt">唯一真读数</span></div>` + rows +
    `<p class="fine">作业按「正太第 n 次」记账，一次含多个 Ex，<b>每个 Ex 单独记状态</b>；日期＝布置日，不是截止日。
     「闭卷」是唯一真读数：盖住答案、独立写出完整过程且结果正确才算 ✓。</p>`;
}

/* ---------------- 渲染：高代 ---------------- */
function renderGD() {
  const html = GD_CH.map(c => {
    const items = GD.filter(x => x.id.startsWith('gd' + c.n + '-'));
    const done = items.filter(x => S.gd[x.id].v === 2).length;
    const rows = items.map(x => {
      const s = S.gd[x.id];
      const pg = GD_P[x.id];
      const link = pg ? `<a class="cjlink" href="${GD_BV}${pg}" target="_blank" rel="noopener">P${pg} ↗</a>` : '';
      return `<div class="gd-row">
        <span class="no">${x.no}</span>
        <div>
          <span class="nm">${x.name}</span>
          <button type="button" class="src-btn" data-act="det" data-target="d-${x.id}" aria-label="看判据与来源">ⓘ</button>
          ${link}
          ${x.note ? `<span class="sb">${x.note}</span>` : ''}
          <div class="det ${openDet.has('d-' + x.id) ? 'on' : ''}" id="d-${x.id}">
            <b>判据</b>：视频 ${CRIT.v}<br>作业 ${CRIT.hw}<br>闭卷 ${CRIT.cl}<br><b>来源</b>：${srcOf(x.id)}
          </div>
        </div>
        <div class="gd-st">
          <button type="button" class="st s${s.v}"  data-act="gd" data-id="${x.id}" data-f="v"  aria-label="视频 ${T_VID[s.v]}">视 ${T_VID[s.v].slice(0, 1)}</button>
          <button type="button" class="st s${s.hw}" data-act="gd" data-id="${x.id}" data-f="hw" aria-label="作业 ${T_HW[s.hw]}">作 ${T_HW[s.hw].slice(0, 1)}</button>
          <button type="button" class="st s${s.cl}" data-act="gd" data-id="${x.id}" data-f="cl" aria-label="闭卷 ${T_CL[s.cl]}">闭 ${T_CL[s.cl].slice(0, 1)}</button>
        </div>
      </div>`;
    }).join('');
    const open = !!gdOpen[c.n];
    return `<div class="chapter ${open ? 'open' : ''}">
      <button type="button" class="ch-head" data-act="chapter" data-n="${c.n}" aria-expanded="${open}">
        <span class="chev" aria-hidden="true">›</span>
        <span class="ck">${c.name}</span>
        <span class="mini"><b>${done}</b> / ${items.length} 看完</span>
      </button>
      <div class="ch-body"><div class="card">${rows}</div></div>
    </div>`;
  }).join('');

  $('#gd').innerHTML = html +
    `<p class="fine"><b>视＝视频，作＝作业，闭＝闭卷</b>，点一下走一档。视频优先用 4K 修复版（BV197HC6KEnv）；
     打不开就换原版 <a class="cjlink" href="${GD_BV_BAK}1" target="_blank" rel="noopener">BV1mJ411r7ZB</a>。
     看没看完视频是弱信号：期中前 §1.1–§2.4 全看完，计算题照样只拿 1/3。</p>`;
}

/* ---------------- 渲染：导图 ---------------- */
function renderMap() {
  const chs = [];
  PART_GROUPS.forEach(g => {
    if (!chs.length || chs[chs.length - 1].ch !== g.ch) chs.push({ ch: g.ch, gs: [] });
    chs[chs.length - 1].gs.push(g);
  });
  const sdTree = chs.map(c => {
    const list = c.gs.map(g => {
      const done = g.parts.filter(p => S.parts[p] === 2).length;
      const score = g.parts.reduce((a, p) => a + ((S.parts[p] || 0) / 2), 0);
      const lvl = score === 0 ? 0 : score === g.parts.length ? 2 : 1;
      return `<li><button type="button" class="nd" data-act="jump" data-target="row-part-${g.parts[0]}">
        <span class="dot" data-s="${lvl}"></span><span>${g.title}</span>
        <span class="mini">P${g.parts[0]}–P${g.parts[g.parts.length - 1]} · ${done}/${g.parts.length}${S.nt[g.id] === 2 ? ' · 笔记✓' : ''}</span>
      </button></li>`;
    }).join('');
    return `<li><span class="nd"><b>${c.ch}</b></span><ul>${list}</ul></li>`;
  }).join('');

  const gdTree = GD_CH.map(c => {
    const list = GD.filter(x => x.id.startsWith('gd' + c.n + '-')).map(x => {
      const s = S.gd[x.id];
      const lvl = Math.max(s.v ? 1 : 0, s.hw, s.cl);
      return `<li><button type="button" class="nd" data-act="jump" data-target="row-gd-${x.id}">
        <span class="dot" data-s="${lvl}"></span><span>${x.no} ${x.name}</span>
        <span class="mini">${T_VID[s.v].slice(2)}</span>
      </button></li>`;
    }).join('');
    return `<li><span class="nd"><b>${c.name}</b></span><ul>${list}</ul></li>`;
  }).join('');

  $('#map').innerHTML = `<div class="trees">
      <div class="tree"><h3>数分 · 陈纪修 97 集（第 1–8 章）</h3><ul>${sdTree}</ul></div>
      <div class="tree"><h3>高代 · 复旦第四版（§1.1–§4.5）</h3><ul>${gdTree}</ul></div>
    </div>
    <p class="fine">圆点＝该节最靠后的一档状态：灰＝没动，黄＝一半，绿＝到位。点条目跳到对应位置。</p>`;
}

/* ---------------- 渲染：弄懂了 ---------------- */
function renderIns() {
  const cards = INSIGHTS.map(k => `<div class="card">
      <div class="card-h">
        <span class="t">${k.t}</span><span class="tag nt">${k.d}</span>
        <span class="m">${k.ch}</span>
      </div>
      <div class="ins-row"><span class="ins-lb">卡在哪</span><div><p>${k.stuck}</p></div></div>
      <div class="ins-row"><span class="ins-lb">打通</span><div><ul>${k.key.map(x => `<li>${x}</li>`).join('')}</ul></div></div>
      ${k.check ? `<div class="ins-row"><span class="ins-lb">自检</span><div><p>${k.check}</p></div></div>` : ''}
      ${k.limit ? `<div class="ins-row"><span class="ins-lb">边界</span><div><p>${k.limit}</p></div></div>` : ''}
      <div class="ins-src">出处：${k.src}</div>
    </div>`).join('');

  $('#ins').innerHTML = `<div class="sec">弄懂了<span class="tag nt">${INSIGHTS.length} 条</span></div>` + cards +
    `<p class="fine">这个区<b>只认文件</b>，不跟着勾选变。要记新的：在聊天里说「记一张理解卡：主题＋卡在哪＋打通的那一句」，AI 写进 <code>assets/data.js</code>。
     <br>为什么记：花大力气才打通的东西，三个月后一定忘；「当时卡在哪」比「正确答案」更值钱。</p>`;
}

/* ---------------- 渲染：设置 ---------------- */
function renderSet() {
  const t = token();
  const masked = t ? t.slice(0, 7) + '…' + t.slice(-4) : '（未设置）';
  const hasToken = !!t;
  $('#set').innerHTML = `
    <div class="sec">存储与身份</div>
    <div class="card">
      <div class="card-h"><span class="t">写入凭据</span><span class="tag ${hasToken ? 'nt' : 'half'}">${hasToken ? '已设置 token' : '只读'}</span></div>
      <p class="fine" style="margin-top:0">静态站<b>没有真正的登录</b>：能不能改，看请求里带不带 token。token 只存在这台设备的浏览器里，别处不传。
        建议用<b>细粒度 token</b>，只勾这个仓的 Contents 读写，泄露了也只影响进度数据。</p>
      <label class="field"><span>当前：${masked}</span>
        <input id="tokenInput" type="password" autocomplete="off" spellcheck="false" placeholder="粘一个新的 fine-grained token（留空＝不改）">
      </label>
      <div class="btn-row">
        <button class="btn" id="saveToken" type="button">保存并测试</button>
        <button class="btn ghost" id="dropToken" type="button">清除 token</button>
      </div>
    </div>

    <div class="card">
      <div class="card-h"><span class="t">远端位置</span></div>
      <dl class="kv">
        <dt>仓库</dt><dd><code>${REPO.owner}/${REPO.repo}</code>（${REPO.branch}）</dd>
        <dt>文件</dt><dd><code>${REPO.path}</code></dd>
        <dt>版本</dt><dd><code>${sha ? sha.slice(0, 7) : '—'}</code></dd>
        <dt>最后保存</dt><dd id="kvTs">${S.ts || '—'}</dd>
        <dt>本机</dt><dd>${dirty ? '<b style="color:var(--warm)">有改动待推送</b>' : '与远端一致'}</dd>
      </dl>
      <div class="btn-row">
        <button class="btn ghost" id="reloadRemote" type="button">重新读远端</button>
        <button class="btn ghost" id="pushNow" type="button">立即保存</button>
      </div>
    </div>

    <div class="sec">数据</div>
    <div class="card">
      <div class="btn-row" style="margin-top:0">
        <button class="btn ghost" id="exportJson" type="button">导出 JSON</button>
        <button class="btn ghost" id="importBtn" type="button">导入 JSON</button>
        <input id="importFile" type="file" accept=".json,application/json" hidden>
        <button class="btn danger" id="resetAll" type="button">清空回默认</button>
      </div>
      <p class="fine">导出的是整份状态；导入兼容旧本地看板（<code>进度看板.html</code> 的「导出 JSON」）格式。</p>
    </div>

    <div class="sec">三档判据</div>
    <div class="card">
      <p class="fine" style="margin-top:0"><b>作业</b>　${CRIT.hw}</p>
      <p class="fine"><b>闭卷</b>　${CRIT.cl}</p>
      <p class="fine"><b>视频</b>　${CRIT.v}</p>
      <p class="fine"><b>笔记</b>　${CRIT.nt}</p>
      <p class="fine" style="border-top:1px solid var(--line);padding-top:9px"><b>优先级：闭卷 &gt; 笔记 &gt; 作业 &gt; 视频。</b>任何一条都能点行末 ⓘ 看「判据＋来源＋时间」；没有来源的，就是没人确认过的默认值。</p>
    </div>

    <div class="sec">这一站的来历</div>
    <div class="card">
      <p class="fine" style="margin-top:0">脱胎于本地单文件 <code>学习\\MATH_材料\\进度看板.html</code>，那份的勾选只活在一个浏览器里。
        现在改成读远端 <code>state.json</code>，好处是换设备、清缓存、重装都不丢，坏处是断网时改动只留在本机（联网后自动补推）。</p>
      <p class="fine">两处口径仍然没变：<b>进度标准＝笔记转写到哪认到哪</b>；<b>日期＝布置日，不是截止日</b>。</p>
    </div>`;
}

/* ---------------- 全量渲染 ---------------- */
function renderAll() {
  renderBars();
  renderSD();
  renderGD();
  renderMap();
  renderIns();
  renderSet();
}

/* ---------------- 标签切换 ---------------- */
function showTab(name) {
  if (!document.getElementById(name)) name = 'sd';
  $$('#tabs button').forEach(b => {
    const on = b.dataset.tab === name;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $$('main .tab').forEach(s => s.classList.toggle('on', s.id === name));
  localStorage.setItem(LS.tab, name);
  if (history.replaceState) history.replaceState(null, '', '#' + name);
}

/* ---------------- 交互 ---------------- */
document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;

  if (act === 'part') {
    const p = el.dataset.p;
    S.parts[p] = ((S.parts[p] || 0) + 1) % 3;
    scheduleSave(); renderBars(); renderSD(); renderMap(); keepScroll();
  } else if (act === 'nt') {
    const g = el.dataset.g;
    S.nt[g] = ((S.nt[g] || 0) + 1) % 3;
    scheduleSave(); renderBars(); renderSD(); renderMap(); keepScroll();
  } else if (act === 'hwx') {
    const k = hwKey(el.dataset.n, Number(el.dataset.i));
    S.hwx[k] = ((S.hwx[k] || 0) + 1) % 3;
    scheduleSave(); renderBars(); renderSD(); keepScroll();
  } else if (act === 'sd') {
    const o = S.sd[el.dataset.id];
    o[el.dataset.f] = (o[el.dataset.f] + 1) % 3;
    scheduleSave(); renderBars(); renderSD(); keepScroll();
  } else if (act === 'gd') {
    const o = S.gd[el.dataset.id];
    o[el.dataset.f] = (o[el.dataset.f] + 1) % 3;
    scheduleSave(); renderBars(); renderGD(); renderMap(); keepScroll();
  } else if (act === 'det') {
    const t = el.dataset.target;
    const box = document.getElementById(t);
    if (!box) return;
    box.classList.toggle('on');
    box.classList.contains('on') ? openDet.add(t) : openDet.delete(t);
  } else if (act === 'chapter') {
    const n = Number(el.dataset.n);
    gdOpen[n] = !gdOpen[n];
    el.closest('.chapter').classList.toggle('open', !!gdOpen[n]);
    el.setAttribute('aria-expanded', gdOpen[n] ? 'true' : 'false');
  } else if (act === 'jump') {
    const target = el.dataset.target;
    if (target.startsWith('row-part-')) {
      showTab('sd');
      const chip = $(`[data-act="part"][data-p="${target.replace('row-part-', '')}"]`);
      if (chip) flash(chip);
    } else {
      const id = target.replace('row-gd-', '');
      const ch = id.slice(3, 4);
      gdOpen[ch] = true;
      showTab('gd'); renderGD();
      const row = $(`[data-act="gd"][data-id="${id}"]`);
      if (row) flash(row);
    }
  }
});

function flash(el) {
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const old = el.style.boxShadow;
  el.style.boxShadow = '0 0 0 3px var(--accent-line)';
  setTimeout(() => { el.style.boxShadow = old; }, 1400);
}

/* 重渲染会丢滚动位置之外的东西，这里保留视口 */
let lastScroll = 0;
function keepScroll() { window.scrollTo({ top: lastScroll, behavior: 'auto' }); }
window.addEventListener('scroll', () => { lastScroll = window.scrollY; }, { passive: true });

/* 标签栏 */
$('#tabs').addEventListener('click', ev => {
  const b = ev.target.closest('button[data-tab]');
  if (b) showTab(b.dataset.tab);
});

/* 主题 */
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]').content = t === 'dark' ? '#070a14' : '#e9ecf7';
  localStorage.setItem(LS.theme, t);
}
$('#themeBtn').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  $('#themeBtn').textContent = next === 'dark' ? '☀' : '◐';
});

/* 同步按钮 */
$('#syncBtn').addEventListener('click', () => { clearTimeout(saveTimer); saveTimer = 0; push(); });

/* 设置区里的事件（每次重渲染后重新绑定，用委托挂在 #set 上） */
$('#set').addEventListener('click', async ev => {
  const id = ev.target.id;
  if (id === 'saveToken') {
    const inp = $('#tokenInput');
    const val = inp.value.trim();
    if (!val) { toast('输入框是空的：要么粘 token，要么点「清除 token」'); return; }
    setSync('busy', '正在验证 token…');
    try {
      const res = await fetch(`https://api.github.com/repos/${REPO.owner}/${REPO.repo}`, { headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + val } });
      if (!res.ok) throw new Error('HTTP ' + res.status + (res.status === 404 ? '（仓不可见或 token 没给这个仓）' : ''));
      const j = await res.json();
      if (!j.permissions || !j.permissions.push) throw new Error('这个 token 没有写权限（permissions.push=false）');
      localStorage.setItem(LS.token, val);
      toast('token 可用，已存在本机');
      renderSet();
      dirty = true; clearTimeout(saveTimer); saveTimer = 0; await push();
    } catch (e) {
      setSync('err', 'token 验证失败：' + e.message);
      toast('token 验证失败：' + e.message);
    }
  } else if (id === 'dropToken') {
    if (!confirm('清除本机 token？清掉之后只能看，改不动了。')) return;
    localStorage.removeItem(LS.token);
    renderSet();
    setSync('err', '已清除 token：现在是只读模式。');
  } else if (id === 'reloadRemote') {
    setSync('busy', '正在读远端…');
    try {
      const r = await pull();
      if (r.state) { S = r.state; writeCache(); dirty = false; renderAll(); showTab('sd'); setSync('ok', '已重新读取远端 · <b>' + (S.ts || '—') + '</b>'); }
      else { setSync('err', '远端还没有 state.json（第一次保存会创建它）'); }
    } catch (e) { setSync('err', '读取失败：' + e.message); }
  } else if (id === 'pushNow') {
    clearTimeout(saveTimer); saveTimer = 0; dirty = true; push();
  } else if (id === 'exportJson') {
    const b = new Blob([JSON.stringify(S, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b);
    a.download = 'math_progress_' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } else if (id === 'importBtn') {
    $('#importFile').click();
  } else if (id === 'resetAll') {
    if (!confirm('清空所有勾选，回到文件默认值？远端也会被覆盖。')) return;
    S = defaults();
    scheduleSave(0); renderAll(); showTab('set');
  }
});

$('#set').addEventListener('change', ev => {
  if (ev.target.id !== 'importFile') return;
  const f = ev.target.files && ev.target.files[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = e => {
    try {
      S = normalize(JSON.parse(e.target.result));
      scheduleSave(0); renderAll(); showTab('set');
      toast('已导入，正在推到远端');
    } catch (err) { toast('这个文件读不了：' + err.message); }
  };
  r.readAsText(f);
});

/* ---------------- 小提示 ---------------- */
let toastEl = null, toastTimer = 0;
function toast(msg) {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.style.cssText = 'position:fixed;left:50%;bottom:calc(24px + var(--tabbar-h) + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:99;max-width:min(88vw,420px);padding:10px 16px;border-radius:999px;background:rgba(18,23,42,.92);color:#fff;font-size:12.5px;line-height:1.5;box-shadow:0 18px 40px -20px rgba(0,0,0,.7)';
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = msg;
  toastEl.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, 3200);
}

/* ---------------- 启动 ---------------- */
async function boot() {
  /* 主题 */
  const savedTheme = localStorage.getItem(LS.theme) ||
    (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(savedTheme);
  $('#themeBtn').textContent = savedTheme === 'dark' ? '☀' : '◐';

  /* 先把上次没推上去的改动认回来 */
  dirty = localStorage.getItem(LS.dirty) === '1';

  /* 先用本机缓存把页面画出来，再去远端要最新的 */
  const cache = readCache();
  S = normalize(cache);
  renderAll();
  const hash = (location.hash || '').replace('#', '');
  showTab(hash || localStorage.getItem(LS.tab) || 'sd');

  /* 有未推送改动：直接推，不覆盖 */
  if (dirty) {
    setSync('dirty', '本机有改动，正在推送…', true);
    push();
    return;
  }

  /* 90 秒内刚同步过就不再打 API：未登录每小时只有 60 次读额度。
     有 token 时额度是 5000 次/小时，每次都读新的，免得看到旧数。 */
  const lastPull = Number(localStorage.getItem(LS.pulledAt) || 0);
  if (!token() && cache && lastPull && Date.now() - lastPull < 90000) {
    setSync('ok', '本机缓存 · <b>' + (S.ts || '还没有勾选') + '</b>' +
      (token() ? '' : '　｜　只读：没有 token'));
    return;
  }

  try {
    const r = await pull();
    if (r.state && !dirty) {
      S = r.state;
      writeCache();
      renderAll();
      showTab(localStorage.getItem(LS.tab) || 'sd');
      setSync('ok', '已同步远端 · <b>' + (S.ts || '还没有任何勾选') + '</b>' +
        (token() ? '' : '　｜　只读：没有 token'));
    } else {
      setSync(token() ? 'dirty' : 'err',
        token() ? '远端还没有 state.json，第一次改动会自动创建' : '只读模式：没有 token，改动只存本机（去「设置」粘一次）');
    }
  } catch (e) {
    const snap = await pullSnapshot();
    if (snap) {
      S = snap;
      writeCache();
      renderAll();
      showTab(localStorage.getItem(LS.tab) || 'sd');
      setSync('err', '读不到远端：' + e.message + '　｜　下面是 <b>' + (S.ts || '—') + '</b> 的已发布快照');
    } else {
      setSync('err', '读不到远端：' + e.message + (cache ? '（下面显示的是本机缓存）' : '（下面是默认值，不是你的进度）'));
    }
  }
}

/* 离开页面前，若有未推送改动提醒一次 */
window.addEventListener('beforeunload', e => {
  if (dirty && token()) { e.preventDefault(); e.returnValue = ''; }
});
/* 回到前台 / 恢复网络时补推 */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && dirty) { clearTimeout(saveTimer); saveTimer = 0; push(); }
});
window.addEventListener('online', () => { if (dirty) push(); });

boot();
