// 猎聘自动投递助手 v1.14.0
// 支持 www.liepin.com/zhaopin/ 新页面（hover触发聊一聊）
// 核心理念：行为伪装，而非硬碰检测
'use strict';

// ===================== 默认配置 =====================
const DEFAULT_CONFIG = {
    maxJobs: 30,
    minDelay: 15000,   // 职位间延迟最低15秒
    maxDelay: 30000,   // 职位间延迟最高30秒
    // 关键词过滤
    includeKeywords: [],
    excludeKeywords: [],
    minSalaryK: 0,
    greetings: ['您好，我对这个岗位很感兴趣，希望能进一步沟通。'],
    showDebug: true,

    selectors: {
        // 职位卡片选择器（c.liepin.com 新版 .job-list-item / .jobCardPcContainer，兼容 www 旧版）
        jobCard: '.job-list-item, .jobCardPcContainer, [class*="jobCardPcContainer"], .job-card-pc-container, .pull-up-li, .sojob-item, [data-jobid]',
        // hover 触发聊天按钮的结构链（新版 c.liepin.com 为驼峰 chatBtnBox，旧版为 chat-btn-box）
        chatBtnBox: '[data-nick="recruiter-info-box-chat-btn"], [class*="chatBtnBox"], [class*="chat-btn-box"]',
        chatBtn: '[data-nick="recruiter-info-box-chat-btn"] button, [class*="chatBtnBox"] button, [class*="chat-btn-box"] button, [class*="chat-btn-box"] a, [class*="聊一聊"]',
        hoverTarget: '.recruiter-info-box, [class*="recruiterInfoBox"], .jobCardRightBox, .job-card-right-box, [class*="chatBtnBox"], [class*="chat-btn-box"], .pull-up-li, .jobCardPcContainer, .job-card-pc-container',
        jobTitleContainer: '.jobTitleBox .ellipsis-1, .jobTitleBox, .job-detail-box a, .job-detail-box, .jobDetailBox',
        jobName: '.jobTitleBox .ellipsis-1, .ellipsis-1',
        companyName: '.companyName, [class*="companyName"], .company-logo-white-bg + span, .company-name',
        salary: '.jobSalary, [class*="jobSalary"], .job-detail-box [class*="E8PWS"], .job-detail-box span',
        detailPageChatBtn: '[data-nick="recruiter-info-box-chat-btn"] button, [class*="chatBtnBox"] button, [class*="chat-btn-box"] button, [class*="聊一聊"], .btn-respond, [class*="chat"]',
        // 去掉过宽的 [class*="next"]，避免在新版 SPA 上误命中死循环
        nextPage: '.next-page, .page-next, .ant-pagination-next, [class*="pagination"] [class*="next"], [class*="pager"] a:last-child',
        searchBtn: '.btn-search, .search-btn, button[type="submit"], [class*="search-btn"]',
        chatInput: '.chat-container textarea, .chat-container [contenteditable="true"], [data-slate-editor="true"], [class*="chat-input"] textarea, [class*="chat-input"] [contenteditable="true"], [class*="message-input"] textarea, textarea, [contenteditable="true"][role="textbox"]',
        sendBtn: '.chat-submit-btn, [class*="send-btn"], [class*="sendBtn"], [class*="submit-btn"]',
        confirmBtn: '[class*="confirm"], [class*="dialog"] button, .btn-sub, .btn-primary',
        closeBtn: '.btn-close, .icon-close, [class*="close"]',
    }
};

let CONFIG = { ...DEFAULT_CONFIG };

// ===================== localStorage 读写 =====================
const STORAGE_KEY = 'liepin_auto_apply_config';

function loadConfig() {
    try {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            CONFIG = {
                ...DEFAULT_CONFIG,
                ...parsed,
                // 选择器始终使用内置最新版本（旧缓存里保存的旧选择器会导致解析失效）
                selectors: { ...DEFAULT_CONFIG.selectors }
            };
        }
    } catch (e) {}
}

function saveConfig() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(CONFIG));
    } catch (e) {}
}

loadConfig();

// ===================== 状态变量 =====================
let running = false;
let appliedCount = 0;
let failedCount = 0;
let skippedCount = 0;
let appliedJobs = new Set();
let stopRequested = false;
let logLines = [];
let lastDebugLines = [];
let debugLines = [];
let stuckAttempts = 0;
let startupComplete = false;
let originalListUrl = '';
let savedCityName = '';

// ===================== 工具函数 =====================
function delay(min, max) {
    return new Promise(r => setTimeout(r, min + Math.random() * (max - min)));
}

function getRandomGreeting() {
    const list = CONFIG.greetings.filter(g => g.trim());
    if (list.length === 0) return '';  // 空字符串表示不打招呼
    return list[Math.floor(Math.random() * list.length)];
}

function parseSalaryK(salaryText) {
    if (!salaryText) return 0;
    const match = salaryText.match(/(\d+(\.\d+)?)\s*[Kk]/);
    return match ? parseFloat(match[1]) : 0;
}

function extractJobTitle(mergedText) {
    if (!mergedText) return '';
    return mergedText.replace(/\d+[\d\-\.]*\s*[kK][^\d]*/g, '').trim();
}

// ===================== 职位卡片解析与聊天辅助（兼容新版 c.liepin.com SPA） =====================
function lpCleanUrl(u) {
    if (!u) return '';
    try {
        const a = new URL(String(u), location.href);
        return (a.origin + a.pathname).replace(/\/+$/, '').toLowerCase();
    } catch (e) {
        return String(u).split('?')[0].split('#')[0].toLowerCase();
    }
}

function lpResolveUrl(u) {
    if (!u) return '';
    let s = String(u).trim();
    if (s.startsWith('//')) s = 'https:' + s;
    try { return new URL(s, location.href).href; } catch (e) { return s; }
}

// 是否为新版 c.liepin.com（www.liepin.com 旧版现在也用 .jobCardPcContainer，不能靠它判断）
function isNewLiepinHost() {
    try {
        const host = location.hostname.toLowerCase();
        if (host === 'c.liepin.com') return true;
        // 真实猎聘域名下，旧版 www.liepin.com/zhaopin 统一走旧版逻辑（翻页 / 详情页返回）
        if (host === 'liepin.com' || host.endsWith('.liepin.com')) return false;
    } catch (e) {}
    // 本地测试页 / file:// mock 只有新版才带 .job-list-item
    return !!document.querySelector('.job-list-item');
}

function lpIsVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.01;
    } catch (e) { return false; }
}

// 从卡片自身属性 / 埋点里提取猎聘 jobId（用于卡片没有 <a href> 时兜底）
function lpExtractJobIdFromEl(card) {
    if (!card) return '';
    const nodes = [card];
    try {
        const inner = card.querySelectorAll('[data-tlg-ext], [data-tlg-scm], [data-jobid], [data-job-id], [data-jobId], [data-nick="recruiter-info-box-chat-btn"]');
        for (const n of inner) nodes.push(n);
    } catch (e) {}
    for (const el of nodes) {
        if (!el || !el.getAttribute) continue;
        for (const attr of (el.attributes || [])) {
            if (/^data-(jobid|job-id|job_id|id)$/i.test(attr.name)) {
                const v = String(attr.value || '').trim();
                if (/^\d{5,}$/.test(v)) return v;
            }
        }
        const rawExt = el.getAttribute('data-tlg-ext') || '';
        if (rawExt) {
            let txt = rawExt;
            try { txt = decodeURIComponent(rawExt); } catch (e) {}
            try {
                const obj = JSON.parse(txt);
                if (obj && obj.jobId) return String(obj.jobId);
            } catch (e) {}
            const m = txt.match(/"jobId"\s*:\s*"?(\d+)/);
            if (m) return m[1];
        }
        const scm = el.getAttribute('data-tlg-scm') || '';
        if (scm) {
            const m = scm.match(/cid=2_(\d+)/);
            if (m) return m[1];
        }
    }
    return '';
}

// 猎聘旧版卡片埋点里的 8 位 jobId，对应详情页 10 位 ID（固定前缀 19）
function lpBuildJobUrlFromId(jobId) {
    const id = String(jobId || '').trim();
    if (!/^\d{5,}$/.test(id)) return '';
    if (/^19\d{8}$/.test(id)) return 'https://www.liepin.com/job/' + id + '.shtml';
    if (/^\d{8}$/.test(id)) return 'https://www.liepin.com/job/19' + id + '.shtml';
    return 'https://www.liepin.com/job/' + id + '.shtml';
}

function extractCardInfo(card) {
    if (!card) return { rawText: '', jobTitle: '', salary: '', company: '', jobUrl: '', cleanUrl: '' };
    // 标题链接：优先取职位详情 <a>，旧版 www / 新版 c.liepin 均为 a[data-nick="job-detail-job-info"]
    let titleAnchor = card.querySelector('a[data-nick="job-detail-job-info"][href], a[data-nick="job-detail-job-info"]');
    if (!titleAnchor) titleAnchor = card.querySelector('.jobTitleBox a[href], [class*="jobTitleBox"] a[href], .jobDetailBox a[href], .job-detail-box a[href]');
    if (!titleAnchor) titleAnchor = card.querySelector('a[href*="/job/"], a[href*="/job"], a[href*="/a/"], a[href*="liepin.com"], a[href]');
    const detailBox = card.querySelector('.jobDetailBox, .job-detail-box, [class*="jobDetailBox"], [class*="job-detail-box"]');
    // 标题元素：必须优先命中标题子节点 .ellipsis-1，避免先命中 .jobTitleBox 容器把城市/薪资一起读进来
    let titleEl = card.querySelector('.jobTitleBox .ellipsis-1, [class*="jobTitleBox"] .ellipsis-1, .job-title-box .ellipsis-1, [class*="job-title-box"] .ellipsis-1, .job-detail-box .ellipsis-1, .jobDetailBox .ellipsis-1');
    if (!titleEl) titleEl = card.querySelector('.jobTitleBox, [class*="jobTitleBox"], .job-title-box, [class*="job-title-box"], .jobDetailBox a[href], .job-detail-box a[href]');

    let rawText = '';
    if (titleEl) rawText = (titleEl.textContent || '').trim();
    else if (detailBox) rawText = (detailBox.textContent || '').trim();
    else rawText = (card.textContent || '').trim().slice(0, 400);

    let jobTitle = titleEl ? (titleEl.textContent || '').trim() : rawText;
    if (!jobTitle) jobTitle = (card.innerText || card.textContent || '').trim();
    jobTitle = jobTitle.replace(/^招聘\s*/, '').replace(/【[^】]*】/g, '').replace(/\d+(?:\.\d+)?(?:\s*[-–~]\s*\d+(?:\.\d+)?)?\s*[kK][^\n]*/g, '').replace(/\s+/g, ' ').trim();
    if (jobTitle.length > 60) jobTitle = jobTitle.substring(0, 60);

    let salary = '';
    const salaryEl = card.querySelector('.jobSalary, [class*="jobSalary"]');
    if (salaryEl) salary = (salaryEl.textContent || '').trim();
    if (!salary) {
        const src = (rawText + ' ' + (detailBox ? detailBox.textContent : '') + ' ' + (card.textContent || '')).replace(/\s+/g, ' ');
        const sm = src.match(/(\d+(?:\.\d+)?(?:\s*[-–~]\s*\d+(?:\.\d+)?)?\s*[kK](?:\s*[·xX*]\s*\d+\s*薪)?)/);
        if (sm) salary = sm[1].replace(/\s+/g, '');
    }

    let company = '';
    const compEl = card.querySelector('.companyName, [class*="companyName"], .company-name');
    if (compEl) company = (compEl.textContent || '').trim();
    if (!company) {
        const logoEl = card.querySelector('.company-logo-white-bg');
        if (logoEl && logoEl.nextElementSibling && logoEl.nextElementSibling.tagName === 'SPAN') {
            company = (logoEl.nextElementSibling.textContent || '').trim();
        }
    }

    let jobUrl = '';
    if (titleAnchor) jobUrl = lpResolveUrl(titleAnchor.getAttribute('href') || titleAnchor.href || '');
    if (!jobUrl) {
        const anyA = card.querySelector('a[href*="/job/"], a[href*="/a/"], a[href]');
        if (anyA) jobUrl = lpResolveUrl(anyA.getAttribute('href') || anyA.href || '');
    }
    // 卡片没有 <a href> 时，从 data-tlg-ext 的 jobId 还原详情链接
    if (!jobUrl) {
        const dataJobId = lpExtractJobIdFromEl(card);
        if (dataJobId) jobUrl = lpBuildJobUrlFromId(dataJobId);
    }
    return { titleAnchor, detailBox, titleEl, rawText, jobTitle, salary, company, jobUrl, cleanUrl: lpCleanUrl(jobUrl) };
}

// 查找卡片里的「聊一聊」按钮（新版 c.liepin.com 为 hover 后出现的 [data-nick="recruiter-info-box-chat-btn"]）
function findChatButton(card) {
    if (!card) return null;
    const quick = [
        '[data-nick="recruiter-info-box-chat-btn"] button',
        '[data-nick="recruiter-info-box-chat-btn"] [role="button"]',
        '[data-nick="recruiter-info-box-chat-btn"]',
        '.chatBtnBox button', '.chatBtnBox a', '[class*="chatBtnBox"] button',
        '[class*="chat-btn-box"] button', '[class*="chat-btn-box"] a'
    ];
    for (const s of quick) {
        let el;
        try { el = card.querySelector(s); } catch (e) { continue; }
        if (!el || el.closest('[data-px]')) continue;
        const core = (el.tagName === 'BUTTON' || el.tagName === 'A') ? el : (el.querySelector('button, a, [role="button"]') || el);
        if (lpIsVisible(core)) {
            return { el: core, text: ((core.textContent || '').trim() || '聊一聊') };
        }
    }
    // 按文字匹配（“聊一聊 / 继续聊 / 立即沟通…”）
    const tokens = ['聊一聊', '继续聊', '立即沟通', '沟通一下', '沟通', '投递'];
    for (const el of card.querySelectorAll('button, a, [role="button"], .ant-btn, span, div')) {
        if (el.closest('[data-px]')) continue;
        const text = (el.textContent || '').trim();
        if (!text || text.length > 8 || tokens.indexOf(text) === -1) continue;
        const btn = el.closest('button, a, [role="button"]') || el;
        if (lpIsVisible(btn)) return { el: btn, text };
    }
    for (const btn of card.querySelectorAll('.ant-btn, [class*="ant-btn"]')) {
        if (btn.closest('[data-px]') || !lpIsVisible(btn)) continue;
        const text = (btn.textContent || '').trim();
        if (text.includes('聊') || text.includes('沟通')) return { el: btn, text };
    }
    return null;
}

// 在页面内（排除插件自身面板）查找可用的聊天输入框：textarea / contenteditable / Slate / role=textbox
function findChatInput() {
    const sels = [
        '#im-c-entry textarea', '#im-c-entry [contenteditable="true"]', '#im-c-entry [data-slate-editor="true"]', '#im-c-entry [role="textbox"]',
        '.chat-container textarea', '.chat-container [contenteditable="true"]', '.chat-container [data-slate-editor="true"]',
        '.chat-window textarea', '.chat-window [contenteditable="true"]',
        '[class*="chat-input"] textarea', '[class*="chat-input"] [contenteditable="true"]',
        '[class*="chatInput"] textarea', '[class*="chatInput"] [contenteditable="true"]',
        '[class*="message-input"] textarea', '[class*="message-input"] [contenteditable="true"]',
        '[class*="messageInput"] textarea', '[class*="messageInput"] [contenteditable="true"]',
        '[data-slate-editor="true"]', '[contenteditable="true"][role="textbox"]',
        '.chat-input textarea', 'textarea'
    ];
    for (const s of sels) {
        let list;
        try { list = document.querySelectorAll(s); } catch (e) { continue; }
        for (const el of list) {
            if (el.closest('[data-px]')) continue;
            if (el.disabled || el.readOnly) continue;
            if (!lpIsVisible(el)) continue;
            // 全局 textarea 兜底时避开搜索框等非聊天输入
            if (el.tagName === 'TEXTAREA' && s === 'textarea') {
                const hint = ((el.className || '') + ' ' + (el.placeholder || '') + ' ' + (el.id || '') + ' ' + ((el.closest('[class]') || {}).className || '')).toLowerCase();
                const nearChat = /chat|im-|message|msg|发送|消息/.test(hint) || !!el.closest('#im-c-entry, [class*="im-"], [class*="chat"]');
                if (!nearChat) continue;
            }
            return el;
        }
    }
    return null;
}

function waitForChatInput(timeout) {
    timeout = timeout || 8000;
    return new Promise(resolve => {
        const start = Date.now();
        const found = findChatInput();
        if (found) return resolve(found);
        const timer = setInterval(() => {
            const el = findChatInput();
            if (el) { clearInterval(timer); clearTimeout(stop); resolve(el); }
            else if (Date.now() - start >= timeout) { clearInterval(timer); clearTimeout(stop); resolve(null); }
        }, 250);
        const stop = setTimeout(() => { clearInterval(timer); resolve(findChatInput()); }, timeout + 200);
    });
}

function lpGetInputText(input) {
    if (!input) return '';
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') return input.value || '';
    return (input.textContent || input.innerText || '').replace(/\u200B/g, '').trim();
}

function lpSetNativeValue(input, value) {
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
        try {
            const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
            setter.call(input, value);
        } catch (e) { input.value = value; }
        try { input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value })); } catch (e) { input.dispatchEvent(new Event('input', { bubbles: true })); }
        input.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
        // contenteditable / Slate：优先 execCommand，其次 beforeinput，再退回 DOM 文本
        let ok = false;
        try {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(input);
            sel.removeAllRanges();
            sel.addRange(range);
            ok = document.execCommand('insertText', false, value);
        } catch (e) { ok = false; }
        if (!ok || !lpGetInputText(input)) {
            try {
                input.textContent = value;
                input.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: value }));
                input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
            } catch (e) {
                input.textContent = value;
                input.dispatchEvent(new Event('input', { bubbles: true }));
            }
        }
    }
}

function lpIsDisabled(el) {
    if (!el) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    return !!el.disabled || el.getAttribute('aria-disabled') === 'true' || /(^|\s|-)disabled(\s|-|$)/i.test(cls);
}

function lpFindSendButton(input) {
    const own = el => !!el.closest('[data-px]');
    const roots = [];
    const container = input && input.closest('#im-c-entry, [class*="chat-container"], [class*="chat-window"], [class*="chat-wrap"], [class*="im-chat"], [class*="Chat"]');
    if (container) roots.push(container);
    roots.push(document);
    for (const root of roots) {
        let best = null, bestScore = 0;
        let candidates = [];
        try { candidates = [...root.querySelectorAll('button, [role="button"], [class*="send"], [class*="Send"], [class*="submit"]')]; } catch (e) {}
        for (const el of candidates) {
            if (own(el) || !lpIsVisible(el)) continue;
            const text = (el.textContent || '').trim();
            if (text.length > 10) continue;
            const cls = typeof el.className === 'string' ? el.className : '';
            const aria = (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '');
            let score = 0;
            if (text === '发送' || text === '发消息' || text === 'send' || text === 'Send') score += 6;
            else if (/发送/.test(text)) score += 4;
            if (/send/i.test(text)) score += 4;
            if (/发送/.test(aria)) score += 5;
            if (/send/i.test(cls) || /submit/i.test(cls)) score += 3;
            if (el.tagName === 'BUTTON') score += 1;
            if (score > bestScore) { bestScore = score; best = el; }
        }
        if (best && bestScore >= 3) return best;
    }
    return null;
}

// 输入招呼语并真实发送，返回 { entered, sent, method }
async function lpSendGreeting(chatInput, greeting) {
    if (!chatInput || !greeting || !greeting.trim()) return { entered: false, sent: false, method: '' };
    chatInput.scrollIntoView({ block: 'center' });
    try { chatInput.focus(); } catch (e) {}
    await delay(200, 400);
    lpSetNativeValue(chatInput, greeting);
    await delay(400, 700);
    let curText = lpGetInputText(chatInput);
    if (!curText || curText.length < Math.min(3, greeting.length)) {
        // 再试一次逐字输入（某些富文本编辑器只响应真实键盘输入）
        try { chatInput.focus(); chatInput.click(); } catch (e) {}
        await delay(200, 400);
        lpSetNativeValue(chatInput, greeting);
        await delay(400, 700);
        curText = lpGetInputText(chatInput);
    }
    const entered = !!curText && curText.length > 0;
    debugLog('📝 输入验证: "' + curText.substring(0, 24) + '" (' + curText.length + '字符)');
    if (!entered) return { entered: false, sent: false, method: '' };

    const cleared = () => {
        if (!document.contains(chatInput) || !lpIsVisible(chatInput)) return true;
        return lpGetInputText(chatInput).trim().length === 0;
    };

    // 1) 点击发送按钮（等待按钮可用）
    let btn = null;
    for (let w = 0; w < 8; w++) {
        btn = lpFindSendButton(chatInput);
        if (btn && !lpIsDisabled(btn)) break;
        await delay(200, 300);
    }
    if (btn && !lpIsDisabled(btn)) {
        debugLog('📤 点击发送按钮: ' + ((btn.textContent || '').trim() || btn.className || 'icon'));
        try { btn.click(); } catch (e) {}
        for (let w = 0; w < 10; w++) {
            await delay(200, 350);
            if (cleared()) return { entered: true, sent: true, method: 'button' };
        }
    }

    // 2) Enter 发送
    try { chatInput.focus(); } catch (e) {}
    const sendEnter = async (ctrl) => {
        const opt = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, ctrlKey: !!ctrl };
        chatInput.dispatchEvent(new KeyboardEvent('keydown', opt));
        chatInput.dispatchEvent(new KeyboardEvent('keypress', opt));
        chatInput.dispatchEvent(new KeyboardEvent('keyup', opt));
        for (let w = 0; w < 8; w++) {
            await delay(200, 350);
            if (cleared()) return true;
        }
        return false;
    };
    if (await sendEnter(false)) return { entered: true, sent: true, method: 'enter' };
    if (await sendEnter(true)) return { entered: true, sent: true, method: 'ctrl+enter' };
    return { entered: true, sent: false, method: '' };
}

// 关闭新版页内 IM 聊天面板（优先点关闭按钮，其次 Esc）
async function lpCloseInPageChat() {
    const scope = document.querySelector('#im-c-entry, [class*="chat-container"], [class*="chat-window"], [class*="im-chat"]');
    if (!scope || scope.closest('[data-px]')) return false;
    const sels = ['[aria-label*="关闭"]', '[title*="关闭"]', '[class*="close"]', '.ant-modal-close', '.anticon-close'];
    for (const s of sels) {
        let list = [];
        try { list = [...scope.querySelectorAll(s)]; } catch (e) {}
        for (const el of list) {
            if (el.closest('[data-px]') || !lpIsVisible(el)) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 80 || r.height > 80) continue;
            try { el.click(); } catch (e) {}
            await delay(300, 500);
            return true;
        }
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
    await delay(300, 500);
    return false;
}

// 处理确认类弹窗（排除聊天输入区/面板）
async function lpHandleConfirmDialog() {
    const tokens = ['确认', '投递', '留在此页', '继续沟通', '立即沟通', '我知道了', '关闭'];
    const sels = '[class*="confirm"] button, [class*="dialog"] button, [class*="modal"] button, .ant-modal button, .btn-sub, .btn-primary';
    let list = [];
    try { list = [...document.querySelectorAll(sels)]; } catch (e) {}
    for (const btn of list) {
        if (btn.closest('[data-px]') || btn.closest('[class*="chat-input"], [class*="chatInput"], .chat-container, #im-c-entry')) continue;
        if (!lpIsVisible(btn) || lpIsDisabled(btn)) continue;
        const text = (btn.textContent || '').trim();
        if (text.length > 12) continue;
        if (tokens.some(t => text.includes(t))) {
            debugLog('💬 弹窗确认: ' + text);
            try { btn.click(); } catch (e) {}
            await delay(800, 1200);
            return true;
        }
    }
    return false;
}

function qs(sel, ctx) { return (ctx || document).querySelector(sel); }
function qsa(sel, ctx) { return [...(ctx || document).querySelectorAll(sel)]; }

// ===================== 鼠标轨迹模拟（核心伪装）=====================
// 生成贝塞尔曲线上的点，模拟人肉鼠标移动
function generateBezierPoints(x1, y1, x2, y2, steps = 12) {
    // 控制点：稍微偏离直线，模拟人手的不规则弧线
    const cp1x = x1 + (Math.random() - 0.5) * Math.abs(x2 - x1) * 0.5;
    const cp1y = y1 + (Math.random() - 0.5) * Math.abs(y2 - y1) * 0.8 - 20;
    const cp2x = x2 + (Math.random() - 0.5) * Math.abs(x2 - x1) * 0.3;
    const cp2y = y2 + (Math.random() - 0.5) * 30;

    const points = [];
    for (let t = 0; t <= 1; t += 1 / steps) {
        const x = Math.pow(1-t,3)*x1 + 3*Math.pow(1-t,2)*t*cp1x + 3*(1-t)*t*t*cp2x + Math.pow(t,3)*x2;
        const y = Math.pow(1-t,3)*y1 + 3*Math.pow(1-t,2)*t*cp1y + 3*(1-t)*t*t*cp2y + Math.pow(t,3)*y2;
        points.push({ x: Math.round(x), y: Math.round(y) });
    }
    return points;
}

// 用 mousemove 事件序列将鼠标从 A 点移到 B 点
async function moveMouse(fromX, fromY, toX, toY) {
    const steps = 8 + Math.floor(Math.random() * 8); // 8-15步
    const points = generateBezierPoints(fromX, fromY, toX, toY, steps);
    const totalTime = 300 + Math.random() * 400; // 300-700ms
    const stepTime = Math.round(totalTime / points.length);

    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        window.dispatchEvent(new MouseEvent('mousemove', {
            bubbles: true,
            clientX: p.x,
            clientY: p.y,
            view: window
        }));
        await delay(stepTime - 5, stepTime + 5);
    }
}

// 获取随机起始鼠标位置（在屏幕范围内）
function getRandomStartPos() {
    return {
        x: Math.round(100 + Math.random() * 800),
        y: Math.round(100 + Math.random() * 600)
    };
}

// 模拟人类点击：在元素上移动鼠标，然后按下释放
async function humanClick(el) {
    if (!el || !document.contains(el)) return;

    // 先把元素滚动到视野内
    el.scrollIntoView({ behavior: 'instant', block: 'center' });

    const rect = el.getBoundingClientRect();
    // 目标坐标：元素中心 + 随机偏移
    const tx = Math.round(rect.left + rect.width / 2 + (Math.random() - 0.5) * Math.max(rect.width * 0.3, 4));
    const ty = Math.round(rect.top + rect.height / 2 + (Math.random() - 0.5) * Math.max(rect.height * 0.3, 4));

    // 1. 从随机起点移动到目标（模拟人手从当前位置移动到目标）
    const start = getRandomStartPos();
    await moveMouse(start.x, start.y, tx, ty);
    await delay(80, 150);

    // 2. mouseover
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: tx, clientY: ty, view: window }));
    await delay(60, 120);

    // 3. 移动到精确位置
    el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: tx, clientY: ty, view: window }));
    await delay(40, 100);

    // 4. mousedown
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: tx, clientY: ty, button: 0, view: window }));
    await delay(60 + Math.random() * 60, 100 + Math.random() * 80); // 按下后有点犹豫感

    // 5. mouseup
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: tx, clientY: ty, button: 0, view: window }));
    await delay(50, 100);

    // 6. click
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: tx, clientY: ty, button: 0, view: window }));
}

// 模拟人类悬停：鼠标移到元素上并停留
// 新页面专用：hover 卡片后触发聊天按钮出现
async function humanHover(el) {
    if (!el || !document.contains(el)) return;
    el.scrollIntoView({ behavior: 'instant', block: 'center' });

    const rect = el.getBoundingClientRect();
    const tx = Math.round(rect.left + rect.width / 2);
    const ty = Math.round(rect.top + rect.height / 2);

    // 从随机位置移动到目标
    const start = getRandomStartPos();
    await moveMouse(start.x, start.y, tx, ty);

    // 触发 hover 事件序列
    el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, view: window }));
    await delay(80, 150);
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, view: window, relatedTarget: document.body }));
    await delay(100, 200);

    // 多次 mousemove 模拟真实用户
    for (let i = 0; i < 5; i++) {
        const ox = tx + (Math.random() - 0.5) * 8;
        const oy = ty + (Math.random() - 0.5) * 8;
        el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: ox, clientY: oy, view: window }));
        await delay(150, 350);
    }
    // 等待 CSS hover 样式完全生效
    await delay(500, 800);
}

// 旧版卡片 hover 容错：登录态/AB 卡片结构不同，对右侧区、recruiter 区、卡片本身都派发 hover 事件
async function lpHoverCardForChat(card) {
    if (!card || !document.contains(card)) return;
    const targets = [];
    const addTarget = (el) => { if (el && !targets.includes(el)) targets.push(el); };
    addTarget(card.querySelector('.jobCardRightBox, .job-card-right-box, [class*="cardRight"], [class*="card-right"]'));
    addTarget(card.querySelector('.recruiter-info-box, [class*="recruiterInfoBox"], [class*="recruiter"]'));
    addTarget(card.querySelector('.recruiter-info-box *, [class*="recruiter"] > *'));
    addTarget(card);
    const base = targets[0] || card;
    try { base.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (e) {}
    await delay(120, 260);
    let rect = { left: 0, top: 0, width: 1, height: 1 };
    try { rect = base.getBoundingClientRect(); } catch (e) {}
    const cx = Math.round(rect.left + rect.width * 0.62);
    const cy = Math.round(rect.top + rect.height * 0.45);
    for (const el of targets) {
        for (const type of ['pointerenter', 'pointerover', 'mouseenter', 'mouseover', 'mousemove']) {
            try {
                const Ev = (type.indexOf('pointer') === 0 && typeof PointerEvent === 'function') ? PointerEvent : MouseEvent;
                el.dispatchEvent(new Ev(type, {
                    bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy,
                    relatedTarget: (type === 'mouseover' || type === 'pointerover') ? document.body : null
                }));
            } catch (e) {}
        }
    }
    await delay(500, 800);
}

// ===================== 查询工具 =====================
function queryWithFallback(selectors) {
    const list = selectors.split(',').map(s => s.trim());
    for (const sel of list) {
        try {
            const el = document.querySelector(sel);
            if (el) return { el, selector: sel };
        } catch (e) {}
    }
    return { el: null, selector: null };
}

function queryAllWithFallback(selectors) {
    const list = selectors.split(',').map(s => s.trim());
    for (const sel of list) {
        try {
            const results = [...document.querySelectorAll(sel)];
            if (results.length > 0) return { els: results, selector: sel };
        } catch (e) {}
    }
    return { els: [], selector: null };
}

// ===================== 页面元素检测 =====================
function detectPageElements() {
    const info = {};
    const sel = CONFIG.selectors;

    const { els: cards, selector: cardSel } = queryAllWithFallback(sel.jobCard);
    info.cardCount = cards.length;
    info.cardSelector = cardSel || '❌未找到';

    if (cards.length > 0) {
        const ci = extractCardInfo(cards[0]);
        info.sampleTitle = ci.jobTitle || (ci.rawText || '').substring(0, 40);
        info.sampleSalary = ci.salary || '';
        info.sampleCompany = ci.company || '';
        info.isNewLayout = isNewLiepinHost();
    }

    const { el: nextP } = queryWithFallback(sel.nextPage);
    const { el: searchB } = queryWithFallback(sel.searchBtn);
    info.hasNextPage = !!nextP;
    info.hasSearchBtn = !!searchB;

    let foundChat = false;
    for (const s of ['[class*="聊一聊"]', '[class*="chat"]', '.btn-respond', '[class*="btn-respond"]']) {
        const els = document.querySelectorAll(s);
        if (els.length > 0) { foundChat = true; break; }
    }
    info.hasDetailChatBtn = foundChat;

    const chatInp = findChatInput();
    info.hasChatInput = !!chatInp;
    info.hasSendBtn = !!(chatInp && lpFindSendButton(chatInp)) || !!queryWithFallback(sel.sendBtn).el;

    return info;
}

// ===================== 像素风 UI 资源（纯样式层，不改动投递逻辑） =====================
const PX_STYLE_ID = 'liepin-pixel-ui-style';
const PX_CSS = `
[data-px="liepin"] {
  --px-accent: #E8631F;
  --px-accent-btn: #D24F12;
  --px-accent-dark: #A83A0B;
  --px-accent-soft: #FFE8D4;
  --px-accent-line: #FFAE7E;
  --px-paper: #FFF8E7;
  --px-paper-deep: #F5E6C4;
  --px-paper-light: #FFFDF6;
  --px-ink: #3E2E1F;
  --px-ink-soft: #7B6349;
  --px-ink-faint: #A99378;
  --px-line: #DEC9A2;
  --px-line-dark: #C3A97C;
  --px-shadow: rgba(62, 46, 31, .26);
  --px-green: #43A85B;
  --px-green-dark: #2C7A41;
  --px-green-soft: #E6F6E2;
  --px-red: #E05A4E;
  --px-red-dark: #A8352C;
  --px-red-soft: #FDE8E4;
  --px-gold: #DDA01A;
  --px-gold-dark: #96670A;
  --px-gold-soft: #FFF3CC;
  --px-font: "Zpix", "Fusion Pixel 12px Proportional SC", "Press Start 2P", "Silkscreen", "Courier New", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", monospace;
}
[data-px="liepin"], [data-px="liepin"] * { box-sizing: border-box; }

/* 像素方块滚动条 */
[data-px="liepin"] ::-webkit-scrollbar { width: 10px; height: 10px; }
[data-px="liepin"] ::-webkit-scrollbar-track { background: var(--px-paper-deep); border: 2px solid var(--px-line); }
[data-px="liepin"] ::-webkit-scrollbar-thumb { background: var(--px-accent); border: 2px solid var(--px-ink); }
[data-px="liepin"] ::-webkit-scrollbar-thumb:hover { background: var(--px-accent-btn); }
[data-px="liepin"] ::-webkit-scrollbar-corner { background: var(--px-paper-deep); }

/* ===== 游戏对话框主窗口 ===== */
[data-px="liepin"] .px-window {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 99999;
  width: 384px;
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 48px);
  overflow-y: auto;
  overflow-x: hidden;
  margin: 0;
  padding: 0;
  background: var(--px-paper);
  border: 3px solid var(--px-ink);
  border-radius: 0;
  outline: 2px solid var(--px-accent);
  outline-offset: 3px;
  box-shadow: 7px 7px 0 var(--px-shadow);
  font-family: var(--px-font);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.45;
  color: var(--px-ink);
  text-align: left;
  user-select: none;
  -webkit-font-smoothing: antialiased;
}

/* ===== 标题栏 ===== */
[data-px="liepin"] .px-titlebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 0;
  padding: 9px 11px;
  background-color: var(--px-accent);
  background-image:
    linear-gradient(45deg, rgba(255, 255, 255, .10) 25%, transparent 25%, transparent 75%, rgba(255, 255, 255, .10) 75%),
    linear-gradient(45deg, rgba(255, 255, 255, .10) 25%, transparent 25%, transparent 75%, rgba(255, 255, 255, .10) 75%);
  background-size: 8px 8px;
  background-position: 0 0, 4px 4px;
  border-bottom: 3px solid var(--px-ink);
  color: #fff;
}
[data-px="liepin"] .px-brand { display: flex; align-items: center; gap: 7px; min-width: 0; }
[data-px="liepin"] .px-emblem {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  flex: none;
  background: var(--px-paper-light);
  border: 2px solid var(--px-ink);
  box-shadow: 2px 2px 0 rgba(62, 46, 31, .35);
}
[data-px="liepin"] .px-title {
  font-size: 15px;
  font-weight: 800;
  letter-spacing: .5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-shadow: 1px 1px 0 rgba(62, 46, 31, .45);
}
[data-px="liepin"] .px-ver {
  flex: none;
  padding: 1px 5px 2px;
  background: var(--px-paper-light);
  color: var(--px-accent-dark);
  border: 2px solid var(--px-ink);
  box-shadow: 2px 2px 0 rgba(62, 46, 31, .35);
  font-size: 10px;
  font-weight: 800;
  letter-spacing: .5px;
  line-height: 1.3;
  white-space: nowrap;
  text-shadow: none;
}
[data-px="liepin"] .px-winbtns { display: flex; align-items: center; gap: 6px; flex: none; }
[data-px="liepin"] .px-iconbtn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  margin: 0;
  padding: 0;
  background: var(--px-paper-light);
  color: var(--px-ink);
  border: 2px solid var(--px-ink);
  border-radius: 0;
  box-shadow: 2px 2px 0 rgba(62, 46, 31, .35);
  font-family: var(--px-font);
  line-height: 1;
  cursor: pointer;
  outline: none;
  transition: none;
}
[data-px="liepin"] .px-iconbtn:hover { background: var(--px-accent-soft); color: var(--px-accent-dark); }
[data-px="liepin"] .px-iconbtn:active { transform: translate(2px, 2px); box-shadow: 0 0 0 rgba(0, 0, 0, 0); }
[data-px="liepin"] .px-updatebtn {
  height: 28px;
  margin: 0;
  padding: 0 7px;
  background: var(--px-paper-light);
  color: var(--px-ink);
  border: 2px solid var(--px-ink);
  border-radius: 0;
  box-shadow: 2px 2px 0 rgba(62, 46, 31, .35);
  font-family: var(--px-font);
  font-size: 10px;
  font-weight: 800;
  letter-spacing: .2px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
  transition: none;
}
[data-px="liepin"] .px-updatebtn:hover { background: var(--px-accent-soft); color: var(--px-accent-dark); }
[data-px="liepin"] .px-updatebtn:active { transform: translate(2px, 2px); box-shadow: 0 0 0 rgba(0, 0, 0, 0); }
[data-px="liepin"] .px-updatebtn:disabled { opacity: .6; cursor: wait; }
[data-px="liepin"] .px-updatebtn.px-updatebtn-new { background: var(--px-gold-soft); color: var(--px-gold-dark); border-color: var(--px-ink); }

/* ===== 面板主体 ===== */
[data-px="liepin"] .px-body { padding: 12px 14px 14px; }

/* 状态条 */
[data-px="liepin"] .px-status {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  margin: 0 0 10px;
  padding: 8px 10px;
  background: var(--px-paper-deep);
  border: 2px solid var(--px-line-dark);
  box-shadow: inset 0 2px 0 rgba(62, 46, 31, .06);
  color: var(--px-ink-soft);
  font-size: 12px;
  font-weight: 700;
  line-height: 1.3;
}
[data-px="liepin"] .px-status svg { flex: none; }
[data-px="liepin"] .px-status.px-status-running { background: var(--px-accent-soft); border-color: var(--px-accent); color: var(--px-accent-dark); }
[data-px="liepin"] .px-status.px-status-stopped { background: var(--px-red-soft); border-color: #E2A49C; color: var(--px-red-dark); }
[data-px="liepin"] .px-dots { display: inline-flex; gap: 3px; margin-left: 2px; }
[data-px="liepin"] .px-dots i { display: block; width: 5px; height: 5px; background: var(--px-accent-dark); animation: px-blink 1.05s steps(1) infinite; }
[data-px="liepin"] .px-dots i:nth-child(2) { animation-delay: .35s; }
[data-px="liepin"] .px-dots i:nth-child(3) { animation-delay: .7s; }

/* 提示条 */
[data-px="liepin"] .px-tip {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 10px;
  padding: 6px 9px;
  background: var(--px-gold-soft);
  border: 2px solid #E7C56B;
  color: #7A5A10;
  font-size: 11px;
  font-weight: 700;
  line-height: 1.45;
}
[data-px="liepin"] .px-tip svg { flex: none; color: #B8860B; }

/* ===== 页面防呆提示（仅猎聘首页可用） ===== */
[data-px="liepin"] .px-pageguard {
  display: none;
  align-items: center;
  gap: 7px;
  margin: 0 0 10px;
  padding: 7px 8px;
  border: 2px solid var(--px-line-dark);
  background: var(--px-paper-deep);
  color: var(--px-ink-soft);
  font-size: 11px;
  font-weight: 700;
  line-height: 1.45;
  word-break: break-all;
}
[data-px="liepin"] .px-pageguard > svg { flex: none; }
[data-px="liepin"] .px-pageguard-text { flex: 1; min-width: 0; }
[data-px="liepin"] .px-pageguard-text b { font-weight: 800; color: inherit; }
[data-px="liepin"] .px-pageguard.px-pageguard-ok { background: var(--px-green-soft); border-color: #8FC9A0; color: var(--px-green-dark); }
[data-px="liepin"] .px-pageguard.px-pageguard-warn { background: var(--px-red-soft); border-color: #E2A49C; color: var(--px-red-dark); }
[data-px="liepin"] .px-pageguard-go {
  flex: none;
  height: 24px;
  margin: 0;
  padding: 0 7px;
  background: var(--px-paper-light);
  color: var(--px-ink);
  border: 2px solid var(--px-ink);
  border-radius: 0;
  box-shadow: 2px 2px 0 var(--px-shadow);
  font-family: var(--px-font);
  font-size: 10px;
  font-weight: 800;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
}
[data-px="liepin"] .px-pageguard-go:hover { background: var(--px-accent-soft); color: var(--px-accent-dark); }
[data-px="liepin"] .px-pageguard-go:active { transform: translate(1px, 1px); box-shadow: none; }
[data-px="liepin"] .px-btn:disabled,
[data-px="liepin"] .px-btn.px-btn-disabled { opacity: .55; cursor: not-allowed; }

/* 像素按钮 */
[data-px="liepin"] .px-actions { display: flex; gap: 10px; margin: 0 0 10px; }
[data-px="liepin"] .px-btn {
  flex: 1;
  display: block;
  width: 100%;
  margin: 0;
  padding: 9px 6px 10px;
  background: var(--px-accent-btn);
  color: #fff;
  border: 3px solid var(--px-ink);
  border-radius: 0;
  box-shadow: inset 0 3px 0 rgba(255, 255, 255, .30), inset 0 -3px 0 rgba(0, 0, 0, .16), 3px 3px 0 rgba(62, 46, 31, .40);
  font-family: var(--px-font);
  font-size: 13.5px;
  font-weight: 800;
  letter-spacing: 1px;
  line-height: 1.2;
  text-align: center;
  text-shadow: 1px 1px 0 rgba(62, 46, 31, .45);
  cursor: pointer;
  outline: none;
  transition: none;
}
[data-px="liepin"] .px-btn:hover { filter: brightness(1.08); }
[data-px="liepin"] .px-btn:active { transform: translate(3px, 3px); box-shadow: inset 0 2px 0 rgba(255, 255, 255, .18), inset 0 -2px 0 rgba(0, 0, 0, .14), 0 0 0 rgba(0, 0, 0, 0); }
[data-px="liepin"] .px-btn svg { margin-right: 5px; vertical-align: -2px; }
[data-px="liepin"] .px-btn-stop { background: var(--px-red); }
[data-px="liepin"] .px-btn-block { width: 100%; }

/* 统计格子 */
[data-px="liepin"] .px-stats {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  margin: 0 0 10px;
  background: var(--px-paper-light);
  border: 2px solid var(--px-ink);
  box-shadow: 3px 3px 0 var(--px-shadow);
}
[data-px="liepin"] .px-stat {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  padding: 7px 3px 6px;
  border-right: 2px solid var(--px-line);
}
[data-px="liepin"] .px-stat:last-child { border-right: none; }
[data-px="liepin"] .px-stat svg { flex: none; }
[data-px="liepin"] .px-stat-body { display: flex; flex-direction: column; align-items: flex-start; min-width: 0; line-height: 1.05; }
[data-px="liepin"] .px-stat-num { font-size: 15px; font-weight: 800; letter-spacing: .5px; white-space: nowrap; }
[data-px="liepin"] .px-stat-label { margin-top: 2px; font-size: 9.5px; font-weight: 700; letter-spacing: .5px; color: var(--px-ink-soft); white-space: nowrap; }
[data-px="liepin"] .px-stat-ok { background: var(--px-green-soft); }
[data-px="liepin"] .px-stat-ok .px-stat-num { color: var(--px-green-dark); }
[data-px="liepin"] .px-stat-fail { background: var(--px-red-soft); }
[data-px="liepin"] .px-stat-fail .px-stat-num { color: var(--px-red-dark); }
[data-px="liepin"] .px-stat-skip { background: var(--px-gold-soft); }
[data-px="liepin"] .px-stat-skip .px-stat-num { color: var(--px-gold-dark); }
[data-px="liepin"] .px-stat-prog { background: var(--px-accent-soft); }
[data-px="liepin"] .px-stat-prog .px-stat-num { color: var(--px-accent-dark); }

/* 日志窗口 */
[data-px="liepin"] .px-log {
  height: 172px;
  max-height: 180px;
  margin: 0;
  padding: 7px 9px;
  overflow-y: auto;
  overflow-x: hidden;
  background: var(--px-paper-light);
  border: 2px solid var(--px-line-dark);
  box-shadow: inset 2px 2px 0 rgba(62, 46, 31, .06);
  color: var(--px-ink-soft);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.62;
  word-break: break-word;
}
[data-px="liepin"] .px-log:empty::before {
  content: "— 暂无投递记录 —";
  display: block;
  padding-top: 62px;
  color: var(--px-ink-faint);
  font-weight: 700;
  letter-spacing: 1px;
  text-align: center;
}
[data-px="liepin"] .px-log-line { padding: 3px 0; border-bottom: 1px dashed var(--px-line); }
[data-px="liepin"] .px-log-line:last-child { border-bottom: none; }
[data-px="liepin"] .px-log-line svg { margin-right: 3px; vertical-align: -2px; }

/* ===== 设置面板 ===== */
[data-px="liepin"] .px-settings {
  margin: 0;
  padding: 12px 14px 14px;
  border-top: 2px dashed var(--px-line-dark);
}
[data-px="liepin"] .px-section-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 12px;
  padding: 5px 8px;
  background: var(--px-accent-soft);
  border: 2px solid var(--px-accent);
  box-shadow: 2px 2px 0 var(--px-shadow);
  color: var(--px-accent-dark);
  font-size: 12.5px;
  font-weight: 800;
  letter-spacing: .8px;
}
[data-px="liepin"] .px-section-title svg { flex: none; }
[data-px="liepin"] .px-field { margin: 0 0 10px; }
[data-px="liepin"] .px-label {
  display: block;
  margin: 0 0 4px;
  color: var(--px-ink);
  font-size: 12px;
  font-weight: 700;
  line-height: 1.45;
}
[data-px="liepin"] .px-label::before {
  content: "";
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 5px;
  vertical-align: 1px;
  background: var(--px-accent);
  box-shadow: 0 0 0 1px var(--px-ink);
}
[data-px="liepin"] .px-hint { color: var(--px-ink-faint); font-size: 10.5px; font-weight: 500; }
[data-px="liepin"] .px-input,
[data-px="liepin"] .px-textarea {
  display: block;
  width: 100%;
  height: auto;
  min-height: 0;
  margin: 0;
  padding: 7px 8px;
  background: var(--px-paper-light);
  border: 2px solid var(--px-line-dark);
  border-radius: 0;
  box-shadow: inset 2px 2px 0 rgba(62, 46, 31, .07);
  color: var(--px-ink);
  font-family: var(--px-font);
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.45;
  outline: none;
  -webkit-appearance: none;
  appearance: none;
}
[data-px="liepin"] .px-textarea { resize: vertical; font-weight: 600; }
[data-px="liepin"] .px-textarea::-webkit-resizer { background: transparent; }
[data-px="liepin"] .px-input::placeholder,
[data-px="liepin"] .px-textarea::placeholder { color: var(--px-ink-faint); font-weight: 500; opacity: 1; }
[data-px="liepin"] .px-input:focus,
[data-px="liepin"] .px-textarea:focus {
  background: #FFFFFF;
  border-color: var(--px-accent);
  box-shadow: inset 2px 2px 0 rgba(62, 46, 31, .07), 0 0 0 2px var(--px-accent-soft);
}
[data-px="liepin"] .px-row { display: flex; align-items: center; gap: 8px; }
[data-px="liepin"] .px-row .px-input { flex: 1; }
[data-px="liepin"] .px-tilde { flex: none; color: var(--px-ink-faint); font-weight: 800; }
[data-px="liepin"] .px-checkrow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 12px;
  color: var(--px-ink-soft);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}
[data-px="liepin"] .px-checkbox {
  flex: none;
  width: 18px;
  height: 18px;
  margin: 0;
  padding: 0;
  background-color: var(--px-paper-light);
  background-repeat: no-repeat;
  background-position: center;
  background-size: 12px 12px;
  border: 2px solid var(--px-ink);
  border-radius: 0;
  box-shadow: 2px 2px 0 var(--px-shadow);
  cursor: pointer;
  outline: none;
  -webkit-appearance: none;
  appearance: none;
}
[data-px="liepin"] .px-checkbox:checked {
  background-color: var(--px-accent);
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%20shape-rendering%3D%22crispEdges%22%3E%3Cpath%20fill%3D%22%23FFFFFF%22%20d%3D%22M13%203h2v1h-2zM12%204h3v1h-3zM11%205h3v1h-3zM10%206h3v1h-3zM1%207h2v1h-2zM9%207h3v1h-3zM1%208h3v1h-3zM8%208h3v1h-3zM2%209h3v1h-3zM7%209h3v1h-3zM3%2010h6v1h-6zM4%2011h4v1h-4zM5%2012h2v1h-2z%22%2F%3E%3C%2Fsvg%3E");
}
[data-px="liepin"] .px-save-tip {
  margin-top: 8px;
  color: var(--px-green-dark);
  font-size: 12px;
  font-weight: 800;
  text-align: center;
}
[data-px="liepin"] .px-save-tip svg { margin-right: 4px; vertical-align: -2px; }

/* ===== 像素调试台 ===== */
[data-px="liepin"] .px-debugwindow {
  position: fixed;
  bottom: 16px;
  left: 16px;
  z-index: 999999;
  width: 560px;
  max-width: calc(100vw - 32px);
  overflow: hidden;
  background: var(--px-paper);
  border: 3px solid var(--px-ink);
  outline: 2px solid var(--px-accent);
  outline-offset: 3px;
  box-shadow: 7px 7px 0 var(--px-shadow);
  color: var(--px-ink);
  font-family: var(--px-font);
  font-size: 11px;
  line-height: 1.5;
  text-align: left;
}
[data-px="liepin"] .px-debug-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 9px;
  background: var(--px-accent);
  border-bottom: 3px solid var(--px-ink);
  color: #fff;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: .8px;
  user-select: none;
}
[data-px="liepin"] .px-debug-head svg { flex: none; }
[data-px="liepin"] .px-debug-head.px-clickable { cursor: pointer; }
[data-px="liepin"] .px-debug-led {
  flex: none;
  width: 8px;
  height: 8px;
  margin-left: 2px;
  background: #B9F26B;
  border: 2px solid var(--px-ink);
  animation: px-led 1.4s steps(1) infinite;
}
[data-px="liepin"] .px-debug-meta {
  margin-left: auto;
  overflow: hidden;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: .5px;
  opacity: .92;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-px="liepin"] .px-debug-toggle { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 14px; height: 14px; margin-left: 2px; }
[data-px="liepin"] .px-debug-body {
  max-height: 300px;
  padding: 8px 10px;
  overflow-y: auto;
  background: var(--px-paper-light);
  color: var(--px-ink-soft);
  user-select: text;
  word-break: break-word;
}
[data-px="liepin"] .px-dbg-line { padding: 1px 0; }
[data-px="liepin"] .px-dbg-line svg { margin: 0 2px; vertical-align: -2px; }
[data-px="liepin"] .px-dbg-sep { overflow: hidden; color: var(--px-line-dark); letter-spacing: -1px; white-space: nowrap; user-select: none; }

    /* ===== 调试台隐藏按钮 ===== */
    [data-px="liepin"] .px-debug-close {
      display: inline-flex;
      flex: none;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      margin: 0 0 0 2px;
      padding: 0;
      background: var(--px-paper-light);
      color: var(--px-ink);
      border: 2px solid var(--px-ink);
      border-radius: 0;
      box-shadow: 1px 1px 0 rgba(62, 46, 31, .35);
      cursor: pointer;
      outline: none;
      transition: none;
    }
    [data-px="liepin"] .px-debug-close:hover { background: var(--px-accent-soft); color: var(--px-accent-dark); }
    [data-px="liepin"] .px-debug-close:active { transform: translate(1px, 1px); box-shadow: none; }
    [data-px="liepin"] .px-debug-close svg { flex: none; }

    /* ===== 最小化为像素小徽章 ===== */
    [data-px="liepin"] .px-minchip { display: none; }
    [data-px="liepin"] .px-window.px-min {
      box-sizing: border-box;
      width: 48px;
      height: 48px;
      max-height: none;
      overflow: hidden;
      box-shadow: 4px 4px 0 var(--px-shadow);
    }
    [data-px="liepin"] .px-window.px-min > .px-titlebar,
    [data-px="liepin"] .px-window.px-min > .px-body,
    [data-px="liepin"] .px-window.px-min > .px-settings { display: none !important; }
    [data-px="liepin"] .px-window.px-min > .px-minchip {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 0;
      background: var(--px-accent-soft);
      color: var(--px-accent-dark);
      border: none;
      border-radius: 0;
      cursor: pointer;
      outline: none;
      transition: none;
    }
    [data-px="liepin"] .px-window.px-min > .px-minchip:hover { background: var(--px-accent); color: #fff; }
    [data-px="liepin"] .px-minchip .px-min-plus { position: absolute; right: 3px; bottom: 2px; display: inline-flex; }

    /* ===== 日志标题栏 & 复制按钮 ===== */
    [data-px="liepin"] .px-loghead {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin: 2px 0 4px;
      padding: 0 2px;
      color: var(--px-ink-soft);
      font-size: 10.5px;
      font-weight: 800;
      letter-spacing: .8px;
    }
    [data-px="liepin"] .px-loghead-label { display: inline-flex; align-items: center; gap: 5px; }
    [data-px="liepin"] .px-copybtn,
    [data-px="liepin"] .px-debug-copy {
      display: inline-flex;
      flex: none;
      align-items: center;
      justify-content: center;
      gap: 4px;
      margin: 0;
      padding: 0 6px;
      background: var(--px-paper-light);
      color: var(--px-ink);
      border: 2px solid var(--px-ink);
      border-radius: 0;
      box-shadow: 2px 2px 0 var(--px-shadow);
      font-family: var(--px-font);
      font-size: 10px;
      font-weight: 700;
      line-height: 1;
      letter-spacing: .4px;
      cursor: pointer;
      outline: none;
      transition: none;
      white-space: nowrap;
    }
    [data-px="liepin"] .px-copybtn { height: 20px; }
    [data-px="liepin"] .px-debug-copy { height: 18px; margin-left: 2px; padding: 0 5px; font-size: 9.5px; font-weight: 800; box-shadow: 1px 1px 0 rgba(62, 46, 31, .35); }
    [data-px="liepin"] .px-copybtn:hover,
    [data-px="liepin"] .px-debug-copy:hover { background: var(--px-accent-soft); color: var(--px-accent-dark); border-color: var(--px-ink); }
    [data-px="liepin"] .px-copybtn:active,
    [data-px="liepin"] .px-debug-copy:active { transform: translate(1px, 1px); box-shadow: none; }
    [data-px="liepin"] .px-copybtn.px-copied,
    [data-px="liepin"] .px-debug-copy.px-copied { background: var(--px-green-soft); color: var(--px-green-dark); border-color: var(--px-ink); }
    [data-px="liepin"] .px-copybtn.px-copy-fail,
    [data-px="liepin"] .px-debug-copy.px-copy-fail { background: var(--px-red-soft); color: var(--px-red-dark); border-color: var(--px-ink); }
    [data-px="liepin"] .px-copybtn svg,
    [data-px="liepin"] .px-debug-copy svg { flex: none; }

[data-px="liepin"] .px-resetpos {
  display: block;
  width: 100%;
  margin: 8px 0 0;
  padding: 6px 8px;
  background: transparent;
  color: var(--px-ink-soft);
  border: 2px dashed var(--px-line-dark);
  border-radius: 0;
  box-shadow: none;
  font-family: var(--px-font);
  font-size: 11px;
  font-weight: 800;
  letter-spacing: .4px;
  cursor: pointer;
  outline: none;
  transition: none;
}
[data-px="liepin"] .px-resetpos:hover { background: var(--px-paper-deep); color: var(--px-ink); border-color: var(--px-ink); }
[data-px="liepin"] .px-resetpos:active { transform: translate(1px, 1px); }
/* ===== 悬浮拖动 & 悬浮球 ===== */
[data-px="liepin"] .px-titlebar { cursor: grab; touch-action: none; }
[data-px="liepin"] .px-window.px-dragging .px-titlebar { cursor: grabbing; }
[data-px="liepin"] .px-window.px-dragging { box-shadow: 4px 4px 0 var(--px-shadow); }
[data-px="liepin"] .px-window.px-min > .px-minchip { touch-action: none; cursor: grab; }
[data-px="liepin"] .px-window.px-dragging > .px-minchip { cursor: grabbing; }
[data-px="liepin"] .px-debug-head { cursor: grab; touch-action: none; }
[data-px="liepin"] .px-debugwindow.px-dragging .px-debug-head { cursor: grabbing; }
[data-px="liepin"] .px-debug-head button { cursor: pointer; }

@keyframes px-blink { 0%, 40% { opacity: 1; } 41%, 100% { opacity: .18; } }
@keyframes px-led { 0%, 55% { opacity: 1; } 56%, 100% { opacity: .35; } }
@media (max-width: 1080px) { [data-px="liepin"] .px-debugwindow { width: calc(100vw - 450px); min-width: 320px; } }`;
const PX_SPRITES = {
    robot: { pal: { K: '#0B3B37', T: '#17BFAE', L: '#8DEBE2', W: '#FFFFFF', Y: '#FFD95A', D: '#0A2C29' }, rows: '................/.......KK......./.......KK......./......KYYK....../.KKKKKKKKKKKKKK./.KTTTTTTTTTTTTK./.KTKTTTTTTTTKTK./.KTKDDDDDDDDKTK./.KTKDWWDDWWDKTK./.KTKDWWDDWWDKTK./.KTKDDDDDDDDKTK./.KTKTTTTTTTTKTK./.KTKTTKYYKTTKTK./.KTTTTTTTTTTTTK./.KKKKKKKKKKKKKK./................' },
    fox: { pal: { K: '#5A2A12', O: '#FF8A3D', L: '#FFC08A', W: '#FFF7EC', N: '#3B2A20' }, rows: '................/..KK........KK../.KOOOK....KOOOK./.KOLLOK..KOLLOK./.KOOOOOKKOOOOOK./.KOOOOOOOOOOOOK./.KOOKKOOOOKKOOK./.KOOKKOOOOKKOOK./.KOOOOOOOOOOOOK./.KOOWWOOOOWWOOK./.KOOWWWKKWWWOOK./.KOWWWWNNWWWWOK./..KOWWWNNWWWOK../...KKOWWWWOKK.../.....KKKKKK...../................' },
    gear: { rows: '................/.....KK..KK...../.....KKKKKK...../..KKKKKKKKKKKK../..KKKKKKKKKKKK../..KKKK....KKKK../.KKKKK....KKKKK./.KKKKK....KKKKK./.KKKKK....KKKKK./.KKKKK....KKKKK./..KKKK....KKKK../..KKKKKKKKKKKK../..KKKKKKKKKKKK../.....KKKKKK...../.....KK..KK...../................' },
    minus: { rows: '................/................/................/................/................/................/...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../................/................/................/................/................/................' },
    plus: { rows: '................/................/................/................/......KKKK....../......KKKK....../......KKKK....../..KKKKKKKKKKKK../..KKKKKKKKKKKK../..KKKKKKKKKKKK../..KKKKKKKKKKKK../......KKKK....../......KKKK....../......KKKK....../................/................' },
    play: { rows: '................/................/....KK........../....KKKK......../....KKKKKK....../....KKKKKKKK..../....KKKKKKKKKK../....KKKKKKKKKKKK/....KKKKKKKKKKKK/....KKKKKKKKKK../....KKKKKKKK..../....KKKKKK....../....KKKK......../....KK........../................/................' },
    stop: { rows: '................/................/...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../...KKKKKKKKKK.../................/................/................' },
    check: { rows: '................/................/................/.............KK./............KKK./...........KKK../..........KKK.../.KK......KKK..../.KKK....KKK...../..KKK..KKK....../...KKKKKK......./....KKKK......../.....KK........./................/................/................' },
    cross: { rows: '................/................/..KK........KK../..KKK......KKK../...KKK....KKK.../....KKK..KKK..../.....KKKKKK...../......KKKK....../......KKKK....../.....KKKKKK...../....KKK..KKK..../...KKK....KKK.../..KKK......KKK../..KK........KK../................/................' },
    arrowRight: { rows: '................/................/................/.........KK...../..........KK..../...........KK.../............KK../KKKKKKKKKKKKKKK./KKKKKKKKKKKKKKK./............KK../...........KK.../..........KK..../.........KK...../................/................/................' },
    list: { rows: '................/..KKKKKKKKKKKK../..K..........K../..K.KKKKKKKK.K../..K..........K../..K.KKKKKKKK.K../..K..........K../..K.KKKKKK...K../..K..........K../..K.KKKKKKKK.K../..K..........K../..KKKKKKKKKKKK../................/................/................/................' },
    save: { rows: '................/..KKKKKKKKKKK.../..KKKKKKKKKKKK../..KKKK....KKKK../..KKKK....KKKK../..KKKK....KKKK../..KKKKKKKKKKKK../..KKKKKKKKKKKK../..KKKKKKKKKKKK../..KK........KK../..KK.KKKKKK.KK../..KK........KK../..KK.KKKKKK.KK../..KK........KK../..KKKKKKKKKKKK../..KKKKKKKKKKKK..' },
    bug: { rows: '................/..KK........KK../...KK......KK.../....KK....KK..../....KKKKKKKK..../...KKKKKKKKKK.../.KKKKKKKKKKKKKK./.KKK.KKKKKK.KKK./..KKKKKKKKKKKK../.KKKK.KKKK.KKKK./.KKKKKKKKKKKKKK./..KKKKKKKKKKKK../.KKK.KKKKKK.KKK./.KKK.KKKKKK.KKK./..KK........KK../................' },
    hourglass: { rows: '................/..KKKKKKKKKKKK../...KK......KK.../....KK....KK..../.....KK..KK...../......KKKK....../.......KK......./.......KK......./......KKKK....../.....KK..KK...../....KK....KK..../...KK......KK.../..KKKKKKKKKKKK../..KKKKKKKKKKKK../................/................' },
    bolt: { rows: '................/.........KKKK.../........KKKK..../.......KKKK...../......KKKK....../.....KKKKKKKK.../....KKKKKKKK..../...KKKKKKKK...../.......KKKK...../......KKKK....../.....KKKK......./....KKKK......../...KKK........../................/................/................' },
    warn: { rows: '................/.......KK......./......KKKK....../......K..K....../.....KK..KK...../.....KK..KK...../....KK....KK..../....KK....KK..../...KKK....KKK.../...KK......KK.../..KKKK....KKKK../..KK........KK../.KKKK......KKKK./.KKKKKKKKKKKKKK./..KKKKKKKKKKKK../................' },
    info: { rows: '................/..KKKKKKKKKKKK../..K..........K../..K....KK....K../..K....KK....K../..K..........K../..K....KK....K../..K....KK....K../..K....KK....K../..K....KK....K../..K....KK....K../..K..........K../..KKKKKKKKKKKK../................/................/................' },
    triDown: { rows: '................/................/................/..KKKKKKKKKKKK../..KKKKKKKKKKKK../...KKKKKKKKKK.../....KKKKKKKK..../.....KKKKKK...../......KKKK....../.......KK......./................/................/................/................/................/................' },
    copy: { rows: '................/..KKKKKKKKK...../..K.......K...../..K.......K...../..K...KKKKKKKKK./..K...K.......K./..K...K.......K./..K...K.......K./..KKKKKK......K./......K.......K./......K.......K./......K.......K./......K.......K./......KKKKKKKKK./................/................' },
    triRight: { rows: '................/................/....KK........../....KKKK......../....KKKKKK....../....KKKKKKKK..../....KKKKKKKKKK../....KKKKKKKKKKKK/....KKKKKKKKKKKK/....KKKKKKKKKK../....KKKKKKKK..../....KKKKKK....../....KKKK......../....KK........../................/................' },
};
const PX_ICON_CACHE = {};
const PX_EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2300}-\u{23FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu;

function pxIcon(name, size, color) {
    const sp = PX_SPRITES[name];
    if (!sp) return '';
    size = size || 16;
    const key = name + '|' + size + '|' + (color || '');
    if (PX_ICON_CACHE[key]) return PX_ICON_CACHE[key];
    const pal = sp.pal || {};
    const rows = sp.rows.split('/');
    const paths = {};
    for (let y = 0; y < rows.length; y++) {
        const row = rows[y];
        let x = 0;
        while (x < row.length) {
            const ch = row[x];
            if (ch === '.') { x++; continue; }
            let w = 1;
            while (x + w < row.length && row[x + w] === ch) w++;
            const c = (ch === 'K' && color) ? color : (pal[ch] || color || 'currentColor');
            paths[c] = (paths[c] || '') + 'M' + x + ' ' + y + 'h' + w + 'v1h-' + w + 'z';
            x += w;
        }
    }
    let body = '';
    for (const c in paths) body += '<path fill="' + c + '" d="' + paths[c] + '"/>';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size + '" viewBox="0 0 16 16" shape-rendering="crispEdges" aria-hidden="true" style="display:inline-block;vertical-align:middle;flex:none">' + body + '</svg>';
    PX_ICON_CACHE[key] = svg;
    return svg;
}

function pxEscapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function pxFormatText(text) {
    let s = pxEscapeHtml(text);
    s = s.replace(/\u2705/g, pxIcon('check', 12, '#2C7A41'))
         .replace(/\u274C/g, pxIcon('cross', 12, '#A8352C'))
         .replace(/\u26A0\uFE0F?/g, pxIcon('warn', 12, '#96670A'));
    return s.replace(PX_EMOJI_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
}

function pxDebugLinesHtml(lines) {
    return lines.map(function (l) {
        const raw = String(l).trim();
        const cls = /^[─━\-=_]{3,}$/.test(raw) ? 'px-dbg-line px-dbg-sep' : 'px-dbg-line';
        return '<div class="' + cls + '">' + pxFormatText(l) + '</div>';
    }).join('');
}

function pxCopyBtnHtml(id, cls, label, title, iconSize) {
    const c = cls || 'px-copybtn';
    const txt = label || '复制';
    return '<button id="' + id + '" class="' + c + '" type="button" title="' + (title || txt) + '" aria-label="' + (title || txt) + '">' + pxIcon('copy', iconSize || 11) + '<span>' + txt + '</span></button>';
}
function pxAttachCopy(btn, getText) {
    if (!btn) return;
    const orig = btn.innerHTML;
    btn.dataset.pxCopyOrig = orig;
    let timer = null;
    function flash(html, cls) {
        btn.innerHTML = html;
        btn.classList.remove('px-copied', 'px-copy-fail');
        btn.classList.add(cls);
        clearTimeout(timer);
        timer = setTimeout(function () {
            btn.innerHTML = orig;
            btn.classList.remove('px-copied', 'px-copy-fail');
        }, 1500);
    }
    btn.addEventListener('click', function (e) {
        e.stopPropagation();
        e.preventDefault();
        const text = (typeof getText === 'function' ? getText() : '') || '';
        if (!text) { flash(pxIcon('warn', 11, '#96670A') + '<span>暂无内容</span>', 'px-copy-fail'); return; }
        const ok = function () { flash(pxIcon('check', 11, '#2C7A41') + '<span>已复制</span>', 'px-copied'); };
        const bad = function () { flash(pxIcon('warn', 11, '#96670A') + '<span>复制失败</span>', 'px-copy-fail'); };
        const fallbackCopy = function () {
            try {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.setAttribute('readonly', '');
                ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
                document.body.appendChild(ta);
                ta.select();
                ta.setSelectionRange(0, ta.value.length);
                const r = document.execCommand('copy');
                document.body.removeChild(ta);
                return r;
            } catch (err) { return false; }
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(ok).catch(function () { fallbackCopy() ? ok() : bad(); });
        } else {
            fallbackCopy() ? ok() : bad();
        }
    });
}

// ===================== 版本检测与 GitHub 更新 =====================
const CURRENT_VERSION = '1.14.0';
const UPDATE_REPO = 'shanhai-meng/liepin-auto-apply';
const UPDATE_BRANCH = 'main';
const UPDATE_SOURCES = [
    { type: 'json', url: 'https://raw.githubusercontent.com/' + UPDATE_REPO + '/' + UPDATE_BRANCH + '/version.json' },
    { type: 'json', url: 'https://fastly.jsdelivr.net/gh/' + UPDATE_REPO + '@' + UPDATE_BRANCH + '/version.json' },
    { type: 'json', url: 'https://cdn.jsdelivr.net/gh/' + UPDATE_REPO + '@' + UPDATE_BRANCH + '/version.json' },
    { type: 'api', url: 'https://api.github.com/repos/' + UPDATE_REPO + '/contents/version.json?ref=' + UPDATE_BRANCH }
];
let updatePendingCommand = '';

function pxWriteClipboard(text) {
    return new Promise(function (resolve) {
        function fallback() {
            try {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.setAttribute('readonly', '');
                ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
                document.body.appendChild(ta);
                ta.select();
                ta.setSelectionRange(0, ta.value.length);
                const ok = document.execCommand('copy');
                document.body.removeChild(ta);
                resolve(!!ok);
            } catch (e) { resolve(false); }
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { resolve(true); }).catch(fallback);
        } else fallback();
    });
}

function pxParseVersion(v) {
    return String(v || '0').replace(/^v/i, '').split('.').map(function (x) { return parseInt(x, 10) || 0; });
}

function pxCompareVersion(a, b) {
    const pa = pxParseVersion(a), pb = pxParseVersion(b);
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
        const x = pa[i] || 0, y = pb[i] || 0;
        if (x > y) return 1;
        if (x < y) return -1;
    }
    return 0;
}

async function pxFetchUpdateJson(src) {
    const url = src.url + (src.url.indexOf('?') === -1 ? '?' : '&') + '_t=' + Date.now();
    const opts = { cache: 'no-store' };
    if (typeof AbortController === 'function') {
        const ctrl = new AbortController();
        opts.signal = ctrl.signal;
        setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 8000);
    }
    const resp = await fetch(url, opts);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    let data = await resp.json();
    if (src.type === 'api') {
        const raw = atob(String(data.content || '').replace(/\s/g, ''));
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        data = JSON.parse(new TextDecoder('utf-8').decode(bytes));
    }
    if (!data || typeof data !== 'object') throw new Error('版本信息格式错误');
    return data;
}

async function pxFetchLatestVersionInfo() {
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
        const bgResp = await new Promise(function (resolve) {
            try {
                chrome.runtime.sendMessage({ type: 'AUTO_APPLY_CHECK_UPDATE' }, function (resp) {
                    if (chrome.runtime.lastError) resolve(null);
                    else resolve(resp || null);
                });
            } catch (e) { resolve(null); }
        });
        if (bgResp && bgResp.ok && bgResp.info) return bgResp.info;
    }
    let lastErr = null;
    for (let i = 0; i < UPDATE_SOURCES.length; i++) {
        try { return await pxFetchUpdateJson(UPDATE_SOURCES[i]); }
        catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('无法连接更新服务器');
}

async function checkUpdate() {
    const btn = document.getElementById('liepin-check-update-btn');
    if (!btn || btn.dataset.busy === '1') return;
    if (updatePendingCommand) {
        btn.disabled = true;
        const ok = await pxWriteClipboard(updatePendingCommand);
        btn.disabled = false;
        if (ok) {
            addLog('📋 已复制更新命令，粘贴到终端执行，更新后重启「自动投递浏览器」');
            btn.textContent = '已复制';
            setTimeout(function () { if (updatePendingCommand) btn.textContent = '复制更新命令'; }, 1800);
        } else {
            addLog('⚠️ 自动复制失败，请手动执行：' + updatePendingCommand);
            btn.textContent = '再点复制';
        }
        return;
    }
    btn.dataset.busy = '1';
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = '检测中...';
    try {
        const info = await pxFetchLatestVersionInfo();
        const meta = info || {};
        const latest = String(meta.version || '').trim();
        if (!latest) throw new Error('远程版本号为空');
        const notes = String(meta.notes || '').trim();
        const cmd = String((info && info.updateCommand) || ('curl -fsSL https://raw.githubusercontent.com/' + UPDATE_REPO + '/' + UPDATE_BRANCH + '/bootstrap.sh | bash')).trim();
        if (pxCompareVersion(latest, CURRENT_VERSION) > 0) {
            updatePendingCommand = cmd;
            addLog('⬆️ 发现新版本 v' + latest + '（当前 v' + CURRENT_VERSION + '）');
            if (notes) addLog('   📝 ' + notes);
            addLog('   👉 再点一次「复制更新命令」，粘贴到终端执行');
            if (info && info.repoUrl) addLog('   🔗 ' + info.repoUrl);
            debugLog('⬆️ 发现新版本: v' + latest + '，更新命令: ' + cmd);
            btn.textContent = '复制更新命令';
            btn.classList.add('px-updatebtn-new');
            btn.title = '点击复制更新命令';
        } else {
            addLog('✅ 当前已是最新版本 v' + CURRENT_VERSION);
            debugLog('✅ 检测更新完成，远程版本 v' + latest);
            btn.textContent = '已是最新';
            setTimeout(function () { if (btn.dataset.busy !== '1' && !updatePendingCommand) btn.textContent = oldText || '检测更新'; }, 1800);
        }
    } catch (e) {
        addLog('⚠️ 检测更新失败：' + (e && e.message ? e.message : '网络错误'));
        debugLog('⚠️ 检测更新失败: ' + (e && e.stack ? e.stack : e));
        btn.textContent = '重试检测';
        setTimeout(function () { if (btn.dataset.busy !== '1' && !updatePendingCommand && btn.textContent === '重试检测') btn.textContent = oldText || '检测更新'; }, 2500);
    } finally {
        btn.dataset.busy = '0';
        btn.disabled = false;
    }
}

function pxInjectStyle() {
    if (document.getElementById(PX_STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = PX_STYLE_ID;
    st.textContent = PX_CSS;
    (document.head || document.documentElement).appendChild(st);
}

// ===================== 页面防呆：仅猎聘首页可用 =====================
const LIEPIN_HOME_URL = 'https://c.liepin.com/';
function getLiepinPageMode() {
    try {
        const u = new URL(window.location.href);
        const host = u.hostname.toLowerCase();
        // 只校验路径，忽略 ?query / #hash 等查询参数
        const path = (u.pathname || '/').replace(/\/+$/, '') || '/';
        if (host === 'c.liepin.com' && path === '/') return 'home';
        if (host === 'www.liepin.com' && path === '/zhaopin') return 'legacy';
    } catch (e) {}
    return 'bad';
}
function isLiepinReadyPage() {
    return getLiepinPageMode() !== 'bad';
}
let pxGuardRendered = null;
let pxGuardLogged = null;
function refreshLiepinPageGuard() {
    const mode = getLiepinPageMode();
    const ok = mode !== 'bad';
    const box = document.getElementById('liepin-pageguard');
    if (box && pxGuardRendered !== mode) {
        pxGuardRendered = mode;
        box.style.display = 'flex';
        box.className = 'px-pageguard ' + (ok ? 'px-pageguard-ok' : 'px-pageguard-warn');
        if (mode === 'home') {
            box.innerHTML = pxIcon('check', 13, '#2C7A41') + '<span class="px-pageguard-text">已就绪：当前是猎聘首页，可以开始投递</span>';
        } else if (mode === 'legacy') {
            box.innerHTML = pxIcon('check', 13, '#2C7A41') + '<span class="px-pageguard-text">已就绪：当前是旧版职位列表页，可以开始投递</span>';
        } else {
            box.innerHTML = pxIcon('warn', 13, '#A8352C') + '<span class="px-pageguard-text">请先打开猎聘首页<br><b>' + LIEPIN_HOME_URL + '</b></span><button type="button" class="px-pageguard-go">去猎聘首页</button>';
            const go = box.querySelector('.px-pageguard-go');
            if (go) go.addEventListener('click', function () { window.location.href = LIEPIN_HOME_URL; });
        }
    }
    const startBtn = document.getElementById('liepin-start-btn');
    if (startBtn) {
        startBtn.disabled = !ok;
        startBtn.classList.toggle('px-btn-disabled', !ok);
        const label = startBtn.querySelector('span');
        if (label) label.textContent = ok ? '开始投递' : '请先打开猎聘首页';
        startBtn.title = ok ? '开始投递' : ('仅在猎聘首页可用：' + LIEPIN_HOME_URL);
    }
    const st = document.getElementById('liepin-status');
    if (st && !running && !stopRequested) {
        st.setAttribute('data-state', '');
        pxRenderStatus(st);
    }
    if (pxGuardLogged !== mode) {
        pxGuardLogged = mode;
        if (mode === 'home') addLog('✅ 页面正确：当前是猎聘首页，可以开始投递');
        else if (mode === 'legacy') addLog('✅ 页面正确：当前是旧版职位列表页，可以开始投递');
        else addLog('⚠️ 当前页面不是猎聘首页，请先打开：' + LIEPIN_HOME_URL);
    }
}

function pxRenderStatus(el) {
    if (!el) return;
    const state = (!running && !stopRequested) ? 'idle' : ((stopRequested && !running) ? 'stopped' : 'running');
    if (el.getAttribute('data-state') === state) return;
    el.setAttribute('data-state', state);
    el.className = 'px-status px-status-' + state;
    if (state === 'idle') {
        const pageMode = (typeof getLiepinPageMode === 'function') ? getLiepinPageMode() : 'home';
        if (pageMode === 'bad') {
            el.innerHTML = pxIcon('warn', 14) + '<span>请先打开猎聘首页</span>';
        } else if (pageMode === 'legacy') {
            el.innerHTML = pxIcon('hourglass', 14) + '<span>等待开始（旧版职位页）</span>';
        } else {
            el.innerHTML = pxIcon('hourglass', 14) + '<span>等待开始...</span>';
        }
    } else if (state === 'stopped') {
        el.innerHTML = pxIcon('stop', 14) + '<span>已停止</span>';
    } else {
        el.innerHTML = pxIcon('bolt', 14) + '<span>正在投递中</span><span class="px-dots"><i></i><i></i><i></i></span>';
    }
}

// ===================== 调试面板 =====================
function createDebugPanel() {
    pxInjectStyle();
    if (document.getElementById('liepin-debug-panel')) return;
    const d = document.createElement('div');
    d.id = 'liepin-debug-panel';
    d.setAttribute('data-px', 'liepin');
    d.style.display = CONFIG.showDebug ? 'block' : 'none';
    d.innerHTML = `
    <div class="px-debugwindow">
        <div class="px-debug-head">${pxIcon('bug', 13)}<span>调试台</span><span class="px-debug-led"></span><span class="px-debug-meta">猎聘 v1.14.0</span>${pxCopyBtnHtml('liepin-copy-debug-btn', 'px-debug-copy', '复制', '复制调试台日志', 10)}<button id="liepin-debug-close" class="px-debug-close" type="button" title="隐藏调试台（可在配置里重新打开）" aria-label="隐藏调试台">${pxIcon('cross', 11)}</button></div>
        <div id="liepin-debug-inner" class="px-debug-body"></div>
    </div>`;
    document.body.appendChild(d);

    const closeBtn = document.getElementById('liepin-debug-close');
    if (closeBtn) closeBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        const dp = document.getElementById('liepin-debug-panel');
        if (dp) dp.style.display = 'none';
        CONFIG.showDebug = false;
        const cb = document.getElementById('cfg-show-debug');
        if (cb) cb.checked = false;
        saveConfig();
    });
    pxAttachCopy(document.getElementById('liepin-copy-debug-btn'), function () {
        return debugLines.length ? debugLines.join('\n') : lastDebugLines.join('\n');
    });

    const dbgWin = d.querySelector('.px-debugwindow');
    const dbgHead = d.querySelector('.px-debug-head');
    if (dbgHead) dbgHead.title = '按住拖动调试台';
    pxApplyFloatKind(dbgWin, 'debug');
    pxAttachFloatDrag(dbgHead, dbgWin, { kind: 'debug', ignoreInteractive: true });
}

function updateDebugPanel() {
    const info = detectPageElements();
    const startupStr = startupComplete ? '✅' : '⏳等待中';
    const lines = [
        `🔍 猎聘选择器检测 v1.14.0 ${startupStr} (liepin.com)`,
        `─────────────────────────────────`,
        `📋 卡片数: ${info.cardCount} (${info.cardSelector})`,
        `   职位: ${info.sampleTitle || '(解析中...)'}`,
        `   公司: ${info.sampleCompany || '(未找到)'}`,
        `   薪资: ${info.sampleSalary || '(未找到)'}`,
        `─────────────────────────────────`,
        `🔘 分页下一页: ${info.hasNextPage ? '✅' : '❌'}`,
        `🔘 搜索按钮: ${info.hasSearchBtn ? '✅' : '❌'}`,
        `🔘 详情页沟通按钮: ${info.hasDetailChatBtn ? '✅' : '❌'}`,
        `🔘 聊天输入框: ${info.hasChatInput ? '✅' : '❌'}`,
        `🔘 发送按钮: ${info.hasSendBtn ? '✅' : '❌'}`,
        `─────────────────────────────────`,
        `💡 提示: 「聊一聊」需hover卡片后才出现`,
    ];
    lastDebugLines = lines.slice();
    const el = document.getElementById('liepin-debug-inner');
    if (el) el.innerHTML = pxDebugLinesHtml(lines);
}

function debugLog(msg) {
    const t = new Date();
    const ts = [t.getHours(), t.getMinutes(), t.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
    const ms = String(t.getMilliseconds()).padStart(3, '0');
    const line = ts + '.' + ms + ' ' + msg;
    debugLines.push(line);
    if (debugLines.length > 100) debugLines.shift();
    const el = document.getElementById('liepin-debug-inner');
    if (el) {
        el.innerHTML = pxDebugLinesHtml(debugLines);
        el.scrollTop = el.scrollHeight;
    }
}
function addLog(msg) {
    const t = new Date();
    const ts = [t.getHours(), t.getMinutes(), t.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
    logLines.push(ts + ' ' + msg);
    if (logLines.length > 100) logLines.shift();
    updatePanel();
}

// ===================== 悬浮窗拖动 & 悬浮球位置 =====================
const PX_POS_KEY = 'liepin_px_float_pos_v1';
function pxLoadFloatPos() {
    try {
        const o = JSON.parse(localStorage.getItem(PX_POS_KEY) || '{}');
        return (o && typeof o === 'object') ? o : {};
    } catch (e) { return {}; }
}
function pxSaveFloatPos(kind, pos) {
    if (!pos || !isFinite(pos.left) || !isFinite(pos.top)) return;
    try {
        const o = pxLoadFloatPos();
        o[kind] = { left: Math.round(pos.left), top: Math.round(pos.top) };
        localStorage.setItem(PX_POS_KEY, JSON.stringify(o));
    } catch (e) {}
}
function pxViewport() {
    return {
        w: document.documentElement.clientWidth || window.innerWidth || 0,
        h: document.documentElement.clientHeight || window.innerHeight || 0
    };
}
function pxClampFloatPos(left, top, w, h) {
    const vp = pxViewport();
    const m = 4;
    const maxLeft = Math.max(m, vp.w - w - m);
    const maxTop = Math.max(m, vp.h - h - m);
    return {
        left: Math.round(Math.min(Math.max(left, m), maxLeft)),
        top: Math.round(Math.min(Math.max(top, m), maxTop))
    };
}
function pxSetFloatPos(el, pos) {
    if (!el || !pos) return;
    el.style.left = Math.round(pos.left) + 'px';
    el.style.top = Math.round(pos.top) + 'px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
}
function pxClearFloatPos(el) {
    if (!el) return;
    el.style.left = '';
    el.style.top = '';
    el.style.right = '';
    el.style.bottom = '';
}
function pxReadFloatPos(el) {
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top) };
}
function pxApplyFloatKind(el, kind) {
    if (!el) return;
    const saved = pxLoadFloatPos()[kind];
    if (!saved || !isFinite(saved.left) || !isFinite(saved.top)) {
        pxClearFloatPos(el);
        return;
    }
    pxSetFloatPos(el, saved);
    pxClampFloatEl(el);
}
function pxClampFloatEl(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const p = pxClampFloatPos(r.left, r.top, r.width, r.height);
    if (p.left !== Math.round(r.left) || p.top !== Math.round(r.top)) pxSetFloatPos(el, p);
}
function pxSnapFloatPos(pos, el) {
    const vp = pxViewport();
    const w = el.offsetWidth || 48, h = el.offsetHeight || 48;
    const m = 4, snap = 18;
    let left = pos.left, top = pos.top;
    if (left <= m + snap) left = m;
    else if (left + w >= vp.w - m - snap) left = vp.w - w - m;
    if (top <= m + snap) top = m;
    else if (top + h >= vp.h - m - snap) top = vp.h - h - m;
    return pxClampFloatPos(left, top, w, h);
}
function pxMoveDebugBy(dx, dy) {
    const dbg = document.querySelector('#liepin-debug-panel .px-debugwindow');
    const wrap = document.getElementById('liepin-debug-panel');
    if (!dbg || !wrap || wrap.style.display === 'none') return;
    const r = dbg.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const pos = pxClampFloatPos(r.left + dx, r.top + dy, r.width, r.height);
    pxSetFloatPos(dbg, pos);
    pxSaveFloatPos('debug', pos);
}
function pxAttachFloatDrag(handle, target, opts) {
    if (!handle || !target) return;
    opts = opts || {};
    let active = false, moved = false, pointerId = null;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;
    const onDown = function (e) {
        if (active) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        const t = e.target;
        if (opts.ignoreInteractive && t && t.closest && t.closest('button, input, textarea, select, a, [data-px-nodrag]')) return;
        if (opts.ignoreSelector && t && t.closest && t.closest(opts.ignoreSelector)) return;
        const rect = target.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        startX = e.clientX; startY = e.clientY;
        startLeft = rect.left; startTop = rect.top;
        active = true; moved = false; pointerId = e.pointerId;
        try { handle.setPointerCapture(pointerId); } catch (err) {}
    };
    const onMove = function (e) {
        if (!active || e.pointerId !== pointerId) return;
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (!moved) {
            if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
            moved = true;
            target.classList.add('px-dragging');
            document.documentElement.style.cursor = 'grabbing';
        }
        e.preventDefault();
        const pos = pxClampFloatPos(startLeft + dx, startTop + dy, target.offsetWidth, target.offsetHeight);
        pxSetFloatPos(target, pos);
    };
    const finish = function (e) {
        if (!active || (e && e.pointerId !== undefined && e.pointerId !== pointerId)) return;
        active = false;
        try { handle.releasePointerCapture(pointerId); } catch (err) {}
        target.classList.remove('px-dragging');
        document.documentElement.style.cursor = '';
        if (!moved) return;
        let pos = pxReadFloatPos(target);
        if (opts.snapEdges) {
            pos = pxSnapFloatPos(pos, target);
            pxSetFloatPos(target, pos);
        }
        handle._pxDragMoved = true;
        setTimeout(function () { handle._pxDragMoved = false; }, 150);
        pxSaveFloatPos(opts.kind, pos);
        if (opts.onDrop) opts.onDrop(pos, { dx: pos.left - startLeft, dy: pos.top - startTop });
    };
    handle.addEventListener('pointerdown', onDown);
    handle.addEventListener('pointermove', onMove, { passive: false });
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
}

// ===================== 主控制面板 =====================
function createPanel() {
    pxInjectStyle();
    if (document.getElementById('liepin-apply-panel')) return;
    const panel = document.createElement('div');
    panel.id = 'liepin-apply-panel';
    panel.setAttribute('data-px', 'liepin');
    panel.innerHTML = `
    <div id="liepin-panel-inner" class="px-window">
        <div class="px-titlebar">
            <div class="px-brand">
                <span class="px-emblem">${pxIcon('fox', 22)}</span>
                <span class="px-title">猎聘自动投递</span>
                <span class="px-ver">v1.14.0</span>
            </div>
            <div class="px-winbtns">
                <button id="liepin-check-update-btn" class="px-updatebtn" type="button" title="检测 GitHub 新版本">检测更新</button>
                <button id="liepin-settings-btn" class="px-iconbtn" title="投递配置" aria-label="投递配置">${pxIcon('gear', 15)}</button>
                <button id="liepin-minimize-btn" class="px-iconbtn" title="最小化" aria-label="最小化">${pxIcon('minus', 15)}</button>
            </div>
        </div>

        <button id="liepin-restore-btn" class="px-minchip" type="button" title="展开 猎聘自动投递" aria-label="展开 猎聘自动投递">${pxIcon('fox', 26)}<span class="px-min-plus">${pxIcon('plus', 9)}</span></button>

        <div class="px-body">
            <div id="liepin-selector-tip" class="px-tip">${pxIcon('info', 13)}<span>v1.14.0：两阶段投递，滚动渲染查找</span></div>
            <div id="liepin-pageguard" class="px-pageguard" style="display:none;"></div>

            <div id="liepin-body">
                <div id="liepin-status" class="px-status px-status-idle" data-state="idle">${pxIcon('hourglass', 14)}<span>等待开始...</span></div>

                <div class="px-actions">
                    <button id="liepin-start-btn" class="px-btn px-btn-go">${pxIcon('play', 14)}<span>开始投递</span></button>
                    <button id="liepin-stop-btn" class="px-btn px-btn-stop" style="display:none;">${pxIcon('stop', 14)}<span>停止</span></button>
                </div>

                <div class="px-stats">
                    <div class="px-stat px-stat-ok">${pxIcon('check', 14)}<span class="px-stat-body"><span id="liepin-success" class="px-stat-num">0</span><span class="px-stat-label">成功</span></span></div>
                    <div class="px-stat px-stat-fail">${pxIcon('cross', 14)}<span class="px-stat-body"><span id="liepin-fail" class="px-stat-num">0</span><span class="px-stat-label">失败</span></span></div>
                    <div class="px-stat px-stat-skip">${pxIcon('arrowRight', 14)}<span class="px-stat-body"><span id="liepin-skip" class="px-stat-num">0</span><span class="px-stat-label">跳过</span></span></div>
                    <div class="px-stat px-stat-prog">${pxIcon('list', 14)}<span class="px-stat-body"><span id="liepin-progress" class="px-stat-num">0/${CONFIG.maxJobs}</span><span class="px-stat-label">进度</span></span></div>
                </div>

                <div class="px-loghead"><span class="px-loghead-label">${pxIcon('list', 12)}<span>输出日志</span></span>${pxCopyBtnHtml('liepin-copy-log-btn', 'px-copybtn', '复制', '复制输出日志', 11)}</div>
                <div id="liepin-log" class="px-log"></div>
            </div>
        </div>

        <div id="liepin-settings-panel" class="px-settings" style="display:none;">
            <div class="px-section-title">${pxIcon('gear', 14)}<span>投递配置</span></div>

            <div class="px-field">
                <label class="px-label" for="cfg-max-jobs">最大投递数量</label>
                <input id="cfg-max-jobs" class="px-input" type="number" min="1" max="200">
            </div>

            <div class="px-field">
                <label class="px-label" for="cfg-min-delay">投递间隔（秒）</label>
                <div class="px-row">
                    <input id="cfg-min-delay" class="px-input" type="number" min="1" max="60">
                    <span class="px-tilde">~</span>
                    <input id="cfg-max-delay" class="px-input" type="number" min="1" max="120">
                </div>
            </div>

            <div class="px-field">
                <label class="px-label" for="cfg-min-salary">最低薪资（K，0=不限）</label>
                <input id="cfg-min-salary" class="px-input" type="number" min="0">
            </div>

            <div class="px-field">
                <label class="px-label" for="cfg-include">目标方向关键词 <span class="px-hint">（留空=全部投递，逗号分隔）</span></label>
                <textarea id="cfg-include" class="px-textarea" rows="2"></textarea>
            </div>

            <div class="px-field">
                <label class="px-label" for="cfg-exclude">剔除关键词 <span class="px-hint">（包含则跳过，逗号分隔）</span></label>
                <textarea id="cfg-exclude" class="px-textarea" rows="2"></textarea>
            </div>

            <div class="px-field">
                <label class="px-label" for="cfg-greetings">打招呼语 <span class="px-hint">（每行一条）</span></label>
                <textarea id="cfg-greetings" class="px-textarea" rows="2"></textarea>
            </div>

            <label class="px-checkrow" for="cfg-show-debug">
                <input id="cfg-show-debug" class="px-checkbox" type="checkbox">
                <span>显示调试台（左下角）</span>
            </label>

            <button id="liepin-save-cfg" class="px-btn px-btn-block">${pxIcon('save', 14)}<span>保存配置</span></button>
            <div id="liepin-save-tip" class="px-save-tip" style="display:none;">${pxIcon('check', 13, '#2C7A41')}<span>已保存！调试台将刷新选择器状态</span></div>
                        <button id="liepin-reset-pos-btn" class="px-resetpos" type="button" title="恢复悬浮窗、悬浮球和调试台的默认位置">重置悬浮窗位置</button>
        </div>
    </div>`;
    document.body.appendChild(panel);
    pxAttachCopy(document.getElementById('liepin-copy-log-btn'), function () { return logLines.join('\n'); });
    const updateBtnEl = document.getElementById('liepin-check-update-btn');
    if (updateBtnEl) updateBtnEl.addEventListener('click', function (ev) { ev.stopPropagation(); checkUpdate(); });

    // 悬浮窗拖动（标题栏）/ 悬浮球拖动（最小化徽章）
    const winEl = document.getElementById('liepin-panel-inner');
    const titlebarEl = winEl.querySelector('.px-titlebar');
    const chipEl = document.getElementById('liepin-restore-btn');
    titlebarEl.title = '按住拖动悬浮窗';
    chipEl.title = '点击展开 · 按住拖动';
    pxApplyFloatKind(winEl, 'win');
    pxAttachFloatDrag(titlebarEl, winEl, {
        kind: 'win',
        ignoreInteractive: true,
        onDrop: function (pos, delta) { pxMoveDebugBy(delta.dx, delta.dy); }
    });
    pxAttachFloatDrag(chipEl, winEl, { kind: 'ball', snapEdges: true });
    window.addEventListener('resize', function () {
        const w = document.getElementById('liepin-panel-inner');
        if (!w) return;
        const r = w.getBoundingClientRect();
        if (r.width <= 0) return;
        const p = pxClampFloatPos(r.left, r.top, r.width, r.height);
        if (p.left !== Math.round(r.left) || p.top !== Math.round(r.top)) {
            pxSetFloatPos(w, p);
            pxSaveFloatPos(w.classList.contains('px-min') ? 'ball' : 'win', p);
        }
        const dw = document.querySelector('#liepin-debug-panel .px-debugwindow');
        const wrap = document.getElementById('liepin-debug-panel');
        if (dw && wrap && wrap.style.display !== 'none') pxClampFloatEl(dw);
    });

    document.getElementById('liepin-start-btn').addEventListener('click', startApply);
    document.getElementById('liepin-stop-btn').addEventListener('click', () => {
        stopRequested = true;
        addLog('⏹ 用户手动停止');
    });
    function toggleLiepinMinimize(ev) {
        if (ev && ev.currentTarget && ev.currentTarget._pxDragMoved) return;
        const win = document.getElementById('liepin-panel-inner');
        const b = document.getElementById('liepin-body');
        const sp = document.getElementById('liepin-settings-panel');
        const btn = document.getElementById('liepin-minimize-btn');
        const isMin = win.classList.toggle('px-min');
        b.style.display = isMin ? 'none' : 'block';
        sp.style.display = 'none';
        btn.innerHTML = pxIcon(isMin ? 'plus' : 'minus', 15);
        btn.title = isMin ? '展开' : '最小化';
        if (isMin) {
            const saved = pxLoadFloatPos();
            if (saved.ball && isFinite(saved.ball.left) && isFinite(saved.ball.top)) {
                pxApplyFloatKind(win, 'ball');
                pxSetFloatPos(win, pxSnapFloatPos(pxReadFloatPos(win), win));
                pxSaveFloatPos('ball', pxReadFloatPos(win));
            } else {
                const r0 = pxReadFloatPos(win);
                const p = pxClampFloatPos(r0.left, r0.top, win.offsetWidth, win.offsetHeight);
                pxSetFloatPos(win, p);
            }
        } else {
            const saved = pxLoadFloatPos();
            if (saved.win && isFinite(saved.win.left) && isFinite(saved.win.top)) {
                pxApplyFloatKind(win, 'win');
            } else {
                const r = win.getBoundingClientRect();
                const p = pxClampFloatPos(r.left, r.top, r.width, r.height);
                pxSetFloatPos(win, p);
                pxSaveFloatPos('win', p);
            }
        }
    }
    document.getElementById('liepin-minimize-btn').addEventListener('click', toggleLiepinMinimize);
    document.getElementById('liepin-restore-btn').addEventListener('click', toggleLiepinMinimize);
    document.getElementById('liepin-settings-btn').addEventListener('click', () => {
        const sp = document.getElementById('liepin-settings-panel');
        const isShowing = sp.style.display !== 'none';
        if (!isShowing) fillSettingsPanel();
        sp.style.display = isShowing ? 'none' : 'block';
    });
    document.getElementById('liepin-save-cfg').addEventListener('click', saveSettingsPanel);

    document.getElementById('liepin-reset-pos-btn').addEventListener('click', function () {
        try { localStorage.removeItem(PX_POS_KEY); } catch (e) {}
        pxClearFloatPos(document.getElementById('liepin-panel-inner'));
        const dw = document.querySelector('#liepin-debug-panel .px-debugwindow');
        if (dw) pxClearFloatPos(dw);
        const rb = document.getElementById('liepin-reset-pos-btn');
        if (rb) {
            rb.textContent = '✓ 已恢复默认位置';
            setTimeout(function () { rb.textContent = '重置悬浮窗位置'; }, 1500);
        }
    });
}
function fillSettingsPanel() {
    document.getElementById('cfg-max-jobs').value = CONFIG.maxJobs;
    document.getElementById('cfg-min-delay').value = Math.round(CONFIG.minDelay / 1000);
    document.getElementById('cfg-max-delay').value = Math.round(CONFIG.maxDelay / 1000);
    document.getElementById('cfg-min-salary').value = CONFIG.minSalaryK || 0;
    document.getElementById('cfg-include').value = CONFIG.includeKeywords.join(', ');
    document.getElementById('cfg-exclude').value = CONFIG.excludeKeywords.join(', ');
    document.getElementById('cfg-greetings').value = CONFIG.greetings.join('\n');
    document.getElementById('cfg-show-debug').checked = CONFIG.showDebug;
}

function saveSettingsPanel() {
    const parseKwList = str => str.split(/[,，\n]/).map(s => s.trim()).filter(Boolean);
    CONFIG.maxJobs = parseInt(document.getElementById('cfg-max-jobs').value) || 30;
    CONFIG.minDelay = (parseFloat(document.getElementById('cfg-min-delay').value) || 15) * 1000;
    CONFIG.maxDelay = (parseFloat(document.getElementById('cfg-max-delay').value) || 30) * 1000;
    CONFIG.minSalaryK = parseFloat(document.getElementById('cfg-min-salary').value) || 0;
    CONFIG.includeKeywords = parseKwList(document.getElementById('cfg-include').value);
    CONFIG.excludeKeywords = parseKwList(document.getElementById('cfg-exclude').value);
    CONFIG.greetings = document.getElementById('cfg-greetings').value.split('\n').map(s => s.trim()).filter(Boolean);
    if (CONFIG.greetings.length === 0) CONFIG.greetings = DEFAULT_CONFIG.greetings;
    CONFIG.showDebug = document.getElementById('cfg-show-debug').checked;
    saveConfig();

    const dbg = document.getElementById('liepin-debug-panel');
    if (dbg) {
        dbg.style.display = CONFIG.showDebug ? 'block' : 'none';
        if (CONFIG.showDebug) pxClampFloatEl(dbg.querySelector('.px-debugwindow'));
    }
    const pe = document.getElementById('liepin-progress');
    if (pe) pe.textContent = '0/' + CONFIG.maxJobs;
    const tip = document.getElementById('liepin-save-tip');
    tip.style.display = 'block';
    setTimeout(() => { tip.style.display = 'none'; }, 2000);
    debugLog('⚙️ 配置已保存');
    if (CONFIG.showDebug) updateDebugPanel();
}

function updatePanel() {
    pxRenderStatus(document.getElementById('liepin-status'));
    const se = document.getElementById('liepin-success');
    const fe = document.getElementById('liepin-fail');
    const sk = document.getElementById('liepin-skip');
    const pe = document.getElementById('liepin-progress');
    if (se) se.textContent = appliedCount;
    if (fe) fe.textContent = failedCount;
    if (sk) sk.textContent = skippedCount;
    if (pe) pe.textContent = appliedCount + '/' + CONFIG.maxJobs;
    const le = document.getElementById('liepin-log');
    if (le) {
        le.innerHTML = [...logLines].reverse().map(l =>
            '<div class="px-log-line">' + pxFormatText(l) + '</div>'
        ).join('');
    }
}
// ===================== 弹窗清理 =====================
async function clearAllPopups() {
    let closed = false;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
    await delay(300, 500);
    const closeSelectors = ['.icon-close', '.btn-close', '[class*="close"]', '[class*="dialog"] [class*="close"]', '[class*="modal"] [class*="close"]'];
    for (const sel of closeSelectors) {
        for (const el of document.querySelectorAll(sel)) {
            if (el.closest('[data-px]')) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
                el.click(); closed = true;
                await delay(200, 400);
            }
        }
    }
    for (const el of document.querySelectorAll('button, a')) {
        if (el.closest('[data-px]')) continue;
        const text = el.textContent.trim();
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && text.length < 20) {
            if (text.includes('留在此页') || text.includes('继续沟通') || text.includes('我知道了') || text.includes('关闭') || text.includes('取消')) {
                el.click(); closed = true;
                await delay(400, 700);
            }
        }
    }
    if (closed) await delay(400, 800);
    return closed;
}

function hasBlockingOverlay() {
    for (const ov of document.querySelectorAll('[class*="mask"],[class*="overlay"],[class*="dialog-mask"]')) {
        const rect = ov.getBoundingClientRect();
        if (rect.width > 100 && rect.height > 100 && getComputedStyle(ov).display !== 'none') return true;
    }
    for (const p of document.querySelectorAll('[class*="dialog"],[class*="modal"],[class*="popup"]')) {
        const rect = p.getBoundingClientRect();
        if (rect.width > 200 && rect.height > 100 && getComputedStyle(p).display !== 'none') return true;
    }
    return false;
}

function waitForElement(selector, timeout = 8000) {
    return new Promise(resolve => {
        const el = document.querySelector(selector);
        if (el) return resolve(el);
        const obs = new MutationObserver(() => {
            const el = document.querySelector(selector);
            if (el) { obs.disconnect(); resolve(el); }
        });
        obs.observe(document.body, { childList: true, subtree: true });
        setTimeout(() => { obs.disconnect(); resolve(null); }, timeout);
    });
}

// ===================== 核心投递逻辑 =====================
async function startApply() {
    if (running) return;
    if (!isLiepinReadyPage()) {
        addLog('⛔ 当前页面不是猎聘首页，无法开始投递');
        addLog('👉 请打开：' + LIEPIN_HOME_URL);
        refreshLiepinPageGuard();
        return;
    }
    running = true;
    stopRequested = false;
    appliedCount = 0;
    failedCount = 0;
    skippedCount = 0;
    stuckAttempts = 0;
    appliedJobs.clear();
    logLines = [];

    const startBtn = document.getElementById('liepin-start-btn');
    const stopBtn = document.getElementById('liepin-stop-btn');
    if (startBtn) startBtn.style.display = 'none';
    if (stopBtn) stopBtn.style.display = 'block';

    const sp = document.getElementById('liepin-settings-panel');
    if (sp) sp.style.display = 'none';

    addLog('🦊 开始投递 目标' + CONFIG.maxJobs + '个');
    if (CONFIG.includeKeywords.length > 0) addLog('🎯 白名单: ' + CONFIG.includeKeywords.join(', '));
    if (CONFIG.excludeKeywords.length > 0) addLog('🚫 黑名单: ' + CONFIG.excludeKeywords.join(', '));
    if (CONFIG.minSalaryK > 0) addLog('💰 最低薪资: ' + CONFIG.minSalaryK + 'K');
    debugLog('🦊 startApply() 已执行');

    // 保存原始列表页URL（用于投递后直接导航回去，避免history.back()导致重定向回首页）
    originalListUrl = window.location.href;
    addLog('📌 记录列表页URL: ' + originalListUrl.substring(0, 60));
    
    // 保存当前城市筛选（URL 已带 city/dq 时直接沿用，避免把“全国”误当筛选）
    const urlHasCityFilter = /[?&](?:city|dq)=\d+/.test(originalListUrl);
    const detectedCity = urlHasCityFilter ? null : detectCurrentCity();
    if (detectedCity && detectedCity.name) {
        savedCityName = detectedCity.name;
        addLog('🏙️ 已保存城市筛选: ' + savedCityName);
    } else {
        savedCityName = '';
        addLog(urlHasCityFilter ? '🏙️ 已保留当前URL中的城市筛选' : '🏙️ 未检测到城市筛选（已在全国）');
    }
    
    startupComplete = true;

    // 每隔 5 秒检查一次是否已弹出安全验证（如果在等待期间就被检测，停止）
    const checkSecurity = () => {
        for (const d of document.querySelectorAll('[class*="dialog"],[class*="modal"],[class*="popup"]')) {
            const rect = d.getBoundingClientRect();
            const text = d.textContent;
            if (rect.width > 200 && (text.includes('安全中心') || text.includes('安全验证') || text.includes('验证'))) {
                return true;
            }
        }
        return false;
    };

    while (appliedCount < CONFIG.maxJobs && !stopRequested) {
        if (checkSecurity()) {
            addLog('🚨 安全验证已弹出，停止投递');
            stopRequested = true;
            break;
        }

        if (hasBlockingOverlay()) {
            addLog('🧹 检测到弹窗，清理中...');
            await clearAllPopups();
            await delay(1000, 2000);
        }

        const sel = CONFIG.selectors;
        const { els: cards } = queryAllWithFallback(sel.jobCard);

        if (cards.length === 0) {
            addLog('⏳ 等待职位卡片加载...');
            await delay(2000, 3000);
            continue;
        }

        // 旧版页面会混入 2 张隐藏卡片（display:none），只取可见卡片
        const getVisibleCards = () => {
            const { els: all } = queryAllWithFallback(sel.jobCard);
            const vis = all.filter(c => lpIsVisible(c));
            return vis.length > 0 ? vis : all;
        };
        let liveCards = getVisibleCards();
        addLog('📄 本页 ' + liveCards.length + ' 个职位');
        const appliedCountBefore = appliedJobs.size;

        // ========== 第一阶段：收集所有职位信息（不持有 DOM 引用）==========
        // 页面刚打开时卡片可能是骨架屏/数据未回填，最多等待约 12 秒再判定解析失败
        let jobQueue = [];
        for (let attempt = 0; attempt < 12; attempt++) {
            if (attempt > 0) {
                liveCards = getVisibleCards();
                if (liveCards.length === 0) { await delay(500, 700); continue; }
            }
            const seenKeys = new Set();
            jobQueue = [];
            for (let i = 0; i < liveCards.length; i++) {
                const info = extractCardInfo(liveCards[i]);
                if (!info.jobTitle || !info.jobUrl) {
                    if (attempt === 0) debugLog('⚠️ 卡片解析失败: ' + (info.rawText || '').substring(0, 40));
                    continue;
                }
                const jobKey = info.cleanUrl || info.jobUrl || (info.jobTitle + '|' + info.company + '|' + info.salary);
                if (seenKeys.has(jobKey)) continue;
                seenKeys.add(jobKey);
                jobQueue.push({ jobKey, jobTitle: info.jobTitle, company: info.company, salary: info.salary, jobUrl: info.jobUrl });
            }
            if (jobQueue.length > 0) break;
            if (attempt === 0) addLog('⏳ 已发现 ' + liveCards.length + ' 个职位卡片，等待职位数据加载...');
            await delay(900, 1100);
        }

        debugLog('📋 职位队列: ' + jobQueue.length + ' 个');
        if (jobQueue.length === 0) {
            addLog('⚠️ 本页 ' + liveCards.length + ' 个职位未能解析（页面结构可能已变化）');
            debugLog('⚠️ 解析失败样例: ' + (((liveCards[0] && liveCards[0].textContent) || '').replace(/\s+/g, ' ').substring(0, 120)));
            debugLog('⚠️ 解析失败卡片HTML: ' + (((liveCards[0] && liveCards[0].outerHTML) || '').replace(/\s+/g, ' ').substring(0, 260)));
            addLog('⛔ 本页职位未能解析，停止投递（页面结构可能已更新）');
            break;
        }

        // ========== 第二阶段：逐个处理队列，每次从 DOM 重新查询卡片 ==========
        for (let qi = 0; qi < jobQueue.length && appliedCount < CONFIG.maxJobs && !stopRequested; qi++) {
            const { jobKey, jobTitle, company, salary, jobUrl } = jobQueue[qi];

            if (checkSecurity()) {
                addLog('🚨 安全验证已弹出，停止投递');
                stopRequested = true;
                break;
            }

            if (hasBlockingOverlay()) {
                await clearAllPopups();
                await delay(500, 1000);
            }

            if (appliedJobs.has(jobKey)) {
                debugLog('⏭️ 已处理过，跳过: ' + jobTitle);
                continue;
            }

            const check = shouldApply(jobTitle, company, salary);
            if (!check.pass) {
                skippedCount++;
                addLog('⏭️ 跳过: ' + check.reason);
                appliedJobs.add(jobKey);
                updatePanel();
                continue;
            }

            // 根据 URL 从当前 DOM 找到对应的卡片（异步，会尝试滚动渲染）
            const card = await findCardByJobUrl(jobUrl);
            if (!card) {
                debugLog('⚠️ 列表中找不到此职位卡片: ' + jobUrl.substring(0, 40));
                addLog('⏭️ 卡片不在当前列表，跳过');
                appliedJobs.add(jobKey);
                updatePanel();
                continue;
            }

            appliedJobs.add(jobKey);
            const onNewLayout = isNewLiepinHost();

            try {
                // 滚动到卡片
                card.scrollIntoView({ behavior: 'instant', block: 'center' });
                await delay(300, 600);

                // 短暂阅读
                await delay(1000, 2000);

                // 检查卡片是否还在 DOM
                if (!document.contains(card)) {
                    debugLog('🔄 卡片已离开 DOM，重新滚动...');
                }

                // 假装阅读职位信息（3-6秒）
                await delay(3000, 6000);

                // === hover 触发「聊一聊」按钮（新版 c.liepin.com / 旧版登录态都需 hover 卡片右侧才渲染按钮）===
                let recruiterBox = card.querySelector('.jobCardRightBox, .job-card-right-box, .recruiter-info-box, [class*="recruiterInfoBox"]');
                if (!recruiterBox) recruiterBox = card;
                debugLog('🖱️ Hover 卡片右侧触发按钮...');
                await humanHover(recruiterBox);
                await delay(250, 500);
                let chatPick = findChatButton(card);
                if (!chatPick) {
                    await lpHoverCardForChat(card);
                    chatPick = findChatButton(card);
                }
                if (!chatPick) {
                    await delay(500, 800);
                    chatPick = findChatButton(card);
                }

                if (chatPick) {
                    const btnText = (chatPick.text || '').trim();
                    if (btnText.includes('继续聊') || btnText.includes('继续沟通') || btnText.includes('已沟通')) {
                        debugLog('⏭️ 检测到继续聊按钮，跳过该职位: ' + btnText);
                        addLog('⏭️ 跳过（已沟通过）: ' + jobTitle);
                        skippedCount++;
                        updatePanel();
                        continue;
                    }
                    addLog('📩 [' + (appliedCount + 1) + '/' + CONFIG.maxJobs + '] ' + jobTitle +
                        (company ? ' · ' + company : '') + (salary ? ' ' + salary : ''));
                    debugLog('✅ 找到聊一聊按钮: "' + btnText + '"');
                    addLog('   🖱️ 点击「' + btnText + '」...');
                    await humanClick(chatPick.el);
                } else if (onNewLayout) {
                    // 新版 SPA：找不到「聊一聊」就不要点卡片链接（会跳详情页/新标签），直接跳过
                    debugLog('⚠️ 未找到聊一聊按钮，跳过该职位: ' + jobTitle);
                    addLog('⏭️ 跳过（未找到「聊一聊」按钮）: ' + jobTitle);
                    skippedCount++;
                    updatePanel();
                    continue;
                } else {
                    // 旧版 www 页面：hover 后仍找不到「聊一聊」时绝不能点卡片链接假装成功
                    addLog('📩 [' + (appliedCount + 1) + '/' + CONFIG.maxJobs + '] ' + jobTitle +
                        (company ? ' · ' + company : '') + (salary ? ' ' + salary : ''));
                    const rightHtml = ((card.querySelector('.jobCardRightBox, .job-card-right-box, .recruiter-info-box') || card).outerHTML || '').replace(/\s+/g, ' ').substring(0, 300);
                    debugLog('❌ Hover后仍未找到聊一聊按钮，卡片右侧HTML: ' + rightHtml);
                    addLog('   ❌ 未找到「聊一聊」按钮，未投递');
                    failedCount++;
                    updatePanel();
                    continue;
                }

                // 等待聊天输入框出现（新版点击后当前页打开 IM 组件；旧版可能跳转详情页）
                let chatInput = await waitForChatInput(onNewLayout ? 9000 : 3500);
                let dialogHandled = false;
                if (!chatInput) {
                    dialogHandled = await lpHandleConfirmDialog();
                    if (dialogHandled) chatInput = await waitForChatInput(5000);
                }
                if (!chatInput && !onNewLayout) {
                    await waitForPageReady(15000);
                    await delay(1000, 2000);
                    chatInput = await waitForChatInput(3000);
                }

                if (chatInput) {
                    const greeting = getRandomGreeting();
                    if (greeting && greeting.trim()) {
                        debugLog('📝 输入招呼语: ' + greeting.substring(0, 30));
                        const res = await lpSendGreeting(chatInput, greeting);
                        if (res.entered && res.sent) {
                            addLog('   ✅ 已打招呼并发送');
                            appliedCount++;
                        } else if (res.entered) {
                            addLog('   ⚠️ 已输入招呼语，但发送未确认');
                            failedCount++;
                        } else {
                            addLog('   ❌ 未能输入招呼语');
                            failedCount++;
                        }
                    } else {
                        addLog('   📭 无招呼语，已打开对话');
                        appliedCount++;
                    }
                } else if (dialogHandled) {
                    addLog('   ✅ 投递成功（确认弹窗）');
                    appliedCount++;
                } else if (onNewLayout) {
                    addLog('   ⚠️ 未找到聊天输入框（可能未成功打开沟通窗口）');
                    failedCount++;
                } else {
                    debugLog('❌ 旧版点击后未出现聊天输入框，当前URL: ' + String(window.location.href).substring(0, 100));
                    addLog('   ❌ 未找到聊天输入框，未发送招呼语');
                    failedCount++;
                }

                if (onNewLayout) {
                    await lpCloseInPageChat();
                    if (hasBlockingOverlay()) await clearAllPopups();
                    await delay(400, 800);
                } else {
                    await clearAllPopups();
                    await delay(500, 1000);
                }
                await goBackAndReload();

            } catch (e) {
                addLog('   ❌ ' + e.message.substring(0, 60));
                debugLog('   ❌ 异常: ' + e.message);
                failedCount++;
                await clearAllPopups();
                await goBackAndReload();
                await delay(2000, 3000);
            }

            updatePanel();

            // 每投递 3 个休息已移除（用户要求只使用配置的延迟范围）

            const waitSec = Math.round((CONFIG.minDelay + Math.random() * (CONFIG.maxDelay - CONFIG.minDelay)) / 1000);
            addLog('   ⏳ 等待 ' + waitSec + 's...');
            await delay(CONFIG.minDelay, CONFIG.maxDelay);
        }

        // 翻页 / 滚动加载
        if (appliedCount < CONFIG.maxJobs && !stopRequested) {
            const noNewCards = appliedJobs.size === appliedCountBefore;
            const onNew = isNewLiepinHost();
            const { el: nextPage } = queryWithFallback(sel.nextPage);
            const nextClass = nextPage && typeof nextPage.className === 'string' ? nextPage.className : '';
            const nextUsable = !!nextPage && !onNew && !nextPage.disabled &&
                nextPage.getAttribute('aria-disabled') !== 'true' && !/disabled/i.test(nextClass);

            if (nextUsable) {
                addLog('📄 翻页...');
                await humanClick(nextPage);
                await delay(3000, 5000);
                await waitForElement(sel.jobCard.split(',')[0].trim(), 8000);
            } else {
                const hasMore = await loadMoreJobs();
                if (hasMore) {
                    await delay(2000, 3000);
                } else if (onNew) {
                    // 新版 SPA：滚动无新职位即结束，不刷新页面（避免状态丢失/死循环）
                    if (jobQueue.length === 0) addLog('⛔ 本页职位未能解析，停止投递（页面结构可能已更新）');
                    else addLog('✅ 没有更多职位了');
                    break;
                } else if (noNewCards && jobQueue.length === 0) {
                    addLog('⛔ 本页职位未能解析，停止投递（页面结构可能已更新）');
                    break;
                } else {
                    const recovered = await handleStuck(noNewCards);
                    if (!recovered) {
                        addLog('✅ 没有更多职位了');
                        break;
                    }
                }
            }
        }
    }

    running = false;
    startupComplete = false;
    if (startBtn) startBtn.style.display = 'block';
    if (stopBtn) stopBtn.style.display = 'none';
    addLog('━━━━━━━━━━━━━━━━━━━━');
    addLog('🎉 完成！✅' + appliedCount + ' ❌' + failedCount + ' ⏭️' + skippedCount);
    updatePanel();
}

async function goBackAndReload() {
    try {
        const currentUrl = window.location.href;
        const isDetailPage = /liepin\.com\/(job|a)[/_\-]?\d+|liepin\.com\/jobinfo/.test(currentUrl);

        // 新版 c.liepin.com SPA：页内聊天，URL 不变且列表仍在，无需跳转/刷新/恢复城市
        if (isNewLiepinHost() && !isDetailPage) {
            debugLog('↩️ 新版列表页同页操作，保持当前状态');
            await delay(300, 600);
            return;
        }

        if (isDetailPage) {
            // 在详情页 → 直接导航回原始列表页URL
            debugLog('↩️ 详情页→直接回列表: ' + originalListUrl.substring(0, 60));
            window.location.href = originalListUrl;
            await delay(4000, 6000);
            await waitForElement(CONFIG.selectors.jobCard.split(',')[0].trim(), 10000);
        } else {
            // 已经在列表页，检查卡片是否还在
            const cards = qsa(CONFIG.selectors.jobCard);
            debugLog('↩️ 已在列表页，卡片数: ' + cards.length);
            if (cards.length === 0) {
                window.location.href = originalListUrl;
                await delay(4000, 6000);
                await waitForElement(CONFIG.selectors.jobCard.split(',')[0].trim(), 10000);
            }
        }
        await delay(1000, 2000);
        debugLog('↩️ 已返回列表页');
        const hasCityParam = /[?&](?:city|dq)=\d+/.test(currentUrl);
        if (savedCityName && savedCityName !== '全国' && !isNewLiepinHost() && !hasCityParam) await restoreCitySelection();
        await waitForListStable();
        debugLog('✅ 列表已稳定，继续投递');
    } catch (e) {
        debugLog('⚠️ 返回失败: ' + e.message.substring(0, 30));
    }
}

// 从 URL 提取所有可能的 jobId（兼容 /job/xxxxx.sh 和 /a/xxxxx.shtml 两种格式）
function extractJobIds(jobUrl) {
    const ids = new Set();
    if (!jobUrl) return ids;
    // 去除查询参数后再匹配，避免末尾的 ? 导致正则失效
    const cleanUrl = (jobUrl.split('?')[0] || '').trim();
    // /job/123.shtml、/job_123、/job-123 格式
    const m1 = cleanUrl.match(/\/job[_\-/]?(\d+)/);
    if (m1) ids.add(m1[1]);
    // /a/数字.shtml 格式
    const m2 = cleanUrl.match(/\/a\/(\d+)/);
    if (m2) ids.add(m2[1]);
    // jobId=123 等查询参数
    const m3 = String(jobUrl).match(/[?&](?:jobId|job_id|jobid)=(\d+)/i);
    if (m3) ids.add(m3[1]);
    return ids;
}

function hrefMatches(href, jobUrl) {
    if (!href || !jobUrl) return false;
    const coreHref = lpCleanUrl(href);
    const coreJobUrl = lpCleanUrl(jobUrl);
    if (!coreHref || !coreJobUrl) return false;
    if (coreHref === coreJobUrl) return true;
    try {
        const pa = new URL(coreHref).pathname.replace(/\/+$/, '');
        const pb = new URL(coreJobUrl).pathname.replace(/\/+$/, '');
        if (pa && pb && (pa === pb || pa.endsWith(pb) || pb.endsWith(pa))) return true;
    } catch (e) {}
    return coreHref.endsWith(coreJobUrl) || coreJobUrl.endsWith(coreHref);
}

// 根据职位 URL 从当前列表中找到对应的卡片 DOM 元素
// 如果当前视口内找不到，会尝试滚动加载更多后重试
async function findCardByJobUrl(jobUrl) {
    const jobIds = extractJobIds(jobUrl);
    const sel = CONFIG.selectors;

    // 辅助：在一个 cardList 中查找匹配
    const doFind = (cards) => {
        for (const card of cards) {
            // 方法1：通过卡片内链接匹配（href 规整后比较 pathname，兼容相对链接/不同子域）
            const links = card.querySelectorAll('a[href]');
            for (const link of links) {
                const href = link.getAttribute('href') || link.href || '';
                if (hrefMatches(href, jobUrl)) return card;
                // 通过 jobId 间接匹配（兼容 /job/123.shtml、/a/123.shtml 等格式）
                for (const id of jobIds) {
                    const hrefCore = lpCleanUrl(href);
                    if (hrefCore.includes('/' + id + '.sh') || hrefCore.includes('/' + id + '.shtml') || hrefCore.endsWith('/' + id)) {
                        return card;
                    }
                }
            }
            // 方法2：检查 data 属性 / 埋点 jobId（兼容卡片没有 <a href> 或链接被改写的情况）
            for (const id of jobIds) {
                const dataJobId = card.dataset.jobid || card.dataset.jobId || card.dataset.job_id || '';
                if (dataJobId === id) return card;
            }
            const cardJobId = lpExtractJobIdFromEl(card);
            if (cardJobId) {
                for (const id of jobIds) {
                    if (id === cardJobId || id.endsWith(cardJobId) || cardJobId.endsWith(id)) return card;
                }
            }
        }
        return null;
    };

    // 首次查找
    let { els: allCards } = queryAllWithFallback(sel.jobCard);
    let found = doFind(allCards);
    if (found) return found;

    // 没找到？尝试向上滚动一点（让虚拟列表往上渲染）
    debugLog('🔄 视口内未找到，尝试滚动渲染...');
    const prevScrollY = window.scrollY;
    for (let s = 0; s < 3; s++) {
        window.scrollBy(0, -400);
        await delay(400, 600);
        allCards = qsa(sel.jobCard);
        found = doFind(allCards);
        if (found) {
            debugLog('✅ 向上滚动后找到卡片');
            return found;
        }
    }
    // 还原滚动位置
    window.scrollTo(0, prevScrollY);
    await delay(300, 500);

    // 再向下滚动查找
    const scrollTarget = prevScrollY + 800;
    for (let s = 0; s < 5; s++) {
        window.scrollTo(0, Math.min(scrollTarget, document.body.scrollHeight));
        await delay(600, 1000);
        allCards = qsa(sel.jobCard);
        found = doFind(allCards);
        if (found) {
            debugLog('✅ 向下滚动后找到卡片');
            return found;
        }
        if (window.scrollY >= document.body.scrollHeight - 200) break;
    }
    // 还原
    window.scrollTo(0, prevScrollY);

    debugLog('⚠️ 列表中找不到此职位卡片: ' + jobUrl.substring(0, 50));
    return null;
}

// 等待列表页虚拟列表稳定（卡片数连续不变）
async function waitForListStable() {
    const cardSel = CONFIG.selectors.jobCard.split(',')[0].trim();
    let lastCount = -1, stableCount = 0;
    for (let i = 0; i < 10; i++) {
        const cards = qsa(cardSel);
        const count = cards.length;
        debugLog('📊 列表稳定检测: ' + count + ' 张卡片 (第' + (i+1) + '次)');
        if (count > 0 && count === lastCount) {
            stableCount++;
            if (stableCount >= 2) { debugLog('✅ 列表已稳定'); return; }
        } else { stableCount = 0; }
        lastCount = count;
        await delay(500, 800);
    }
    debugLog('⚠️ 列表稳定检测超时');
}

async function waitForPageReady(timeout) {
    return new Promise(resolve => {
        if (document.readyState === 'complete') return resolve();
        const obs = new MutationObserver(() => {
            if (document.readyState === 'complete') {
                obs.disconnect();
                resolve();
            }
        });
        obs.observe(document.documentElement, { childList: true });
        setTimeout(() => { obs.disconnect(); resolve(); }, timeout);
    });
}

function shouldApply(jobTitle, company, salary) {
    const text = (jobTitle + ' ' + company).toLowerCase();
    if (CONFIG.includeKeywords.length > 0) {
        const hasInclude = CONFIG.includeKeywords.some(kw => kw && text.includes(kw.toLowerCase()));
        if (!hasInclude) return { pass: false, reason: '不在目标方向: ' + jobTitle };
    }
    if (CONFIG.excludeKeywords.length > 0) {
        const hitExclude = CONFIG.excludeKeywords.find(kw => kw && text.includes(kw.toLowerCase()));
        if (hitExclude) return { pass: false, reason: '已剔除 [' + hitExclude + ']: ' + jobTitle };
    }
    if (CONFIG.minSalaryK > 0) {
        const salaryK = parseSalaryK(salary);
        if (salaryK > 0 && salaryK < CONFIG.minSalaryK) {
            return { pass: false, reason: '薪资 ' + salary + ' < ' + CONFIG.minSalaryK + 'K' };
        }
    }
    return { pass: true };
}

async function loadMoreJobs() {
    const prevCount = qsa(CONFIG.selectors.jobCard).length;
    for (let i = 0; i < 5; i++) {
        window.scrollTo(0, document.body.scrollHeight);
        await delay(800, 1200);
    }
    await delay(2000, 3000);
    const finalCount = qsa(CONFIG.selectors.jobCard).length;
    debugLog('📜 滚动: ' + prevCount + ' → ' + finalCount);
    if (finalCount > prevCount) return true;
    const endMarker = document.querySelector('[class*="no-more"], [class*="end-tip"], [class*="ending"], [class*="nomore"]');
    if (endMarker) return false;
    return false;
}

async function handleStuck(noNewCards) {
    stuckAttempts++;
    const attempt = stuckAttempts;

    if (isNewLiepinHost()) {
        debugLog('🔄 新版列表页滚动无新职位，不刷新页面（第' + attempt + '次）');
        return false;
    }

    if (attempt === 1) {
        addLog('🔄 滚动无新职位，刷新页面...');
        window.location.reload();
        await delay(6000, 9000);
        await waitForElement(CONFIG.selectors.jobCard.split(',')[0].trim(), 10000);
        if (savedCityName) await restoreCitySelection();
        const afterReload = qsa(CONFIG.selectors.jobCard).length;
        debugLog('🔄 刷新后卡片数: ' + afterReload);
        if (afterReload > 0) {
            addLog('📄 刷新后加载了 ' + afterReload + ' 个职位');
            return true;
        }
    }

    if (attempt === 2) {
        addLog('🔍 尝试重新搜索...');
        const { el: searchBtn } = queryWithFallback(CONFIG.selectors.searchBtn);
        if (searchBtn) {
            await humanClick(searchBtn);
            await delay(5000, 8000);
            await waitForElement(CONFIG.selectors.jobCard.split(',')[0].trim(), 10000);
            const afterSearch = qsa(CONFIG.selectors.jobCard).length;
            if (afterSearch > 0) {
                addLog('📄 重新搜索后加载了 ' + afterSearch + ' 个职位');
                return true;
            }
        }
        window.location.reload();
        await delay(6000, 9000);
        if (savedCityName) await restoreCitySelection();
    }

    if (attempt >= 3) {
        debugLog('🚫 连续' + attempt + '次卡死，无法继续');
        return false;
    }
    return false;
}

// ===================== 城市筛选保存与恢复 =====================

function detectCurrentCity() {
    const citySelectors = [
        '[class*="city-picker"] [class*="active"]',
        '[class*="city-list"] [class*="active"]',
        '[class*="district"] [class*="active"]',
        '.city-tab [class*="active"]',
        '[class*="area-tab"] [class*="active"]',
        '.area-list-item[class*="active"]',
        '[class*="hot-city"] a[class*="active"]',
        'a[href*="city"][class*="active"]',
        'a[href*="area"][class*="active"]',
    ];
    
    for (const sel of citySelectors) {
        const el = document.querySelector(sel);
        if (el) {
            return { el, name: el.textContent.trim() };
        }
    }
    
    // 不再用颜色猜测城市链接（旧版页面会误把顶部“全国”当成城市筛选），找不到明确的激活城市项就返回 null
    return null;
}

async function restoreCitySelection() {
    if (!savedCityName) return;
    
    debugLog('🏙️ 尝试恢复城市筛选: ' + savedCityName);
    
    await delay(1000, 2000);
    
    const cityLinks = document.querySelectorAll('a[href*="city"], a[href*="area"], [class*="city"] a, [class*="city-tab"] a');
    for (const link of cityLinks) {
        const text = link.textContent.trim();
        if (text === savedCityName || text.includes(savedCityName) || savedCityName.includes(text)) {
            if (!link.classList.contains('active')) {
                debugLog('🏙️ 点击城市标签: ' + text);
                await humanClick(link);
                await delay(1500, 2500);
                
                const current = detectCurrentCity();
                if (current && current.name === savedCityName) {
                    addLog('🏙️ 城市筛选已恢复: ' + savedCityName);
                    return true;
                }
            }
        }
    }
    
    const dropdownItems = document.querySelectorAll('[class*="dropdown"] a, [class*="menu"] a, [class*="list"] a, [role="option"]');
    for (const item of dropdownItems) {
        const text = item.textContent.trim();
        if (text === savedCityName) {
            if (!item.classList.contains('active') && !item.getAttribute('aria-selected')) {
                debugLog('🏙️ 点击下拉项: ' + text);
                await humanClick(item);
                await delay(1500, 2500);
                return true;
            }
        }
    }
    
    debugLog('⚠️ 城市恢复失败，未找到: ' + savedCityName);
    return false;
}

// ===================== 初始化 =====================
function init() {
    if (document.readyState !== 'complete') { setTimeout(init, 500); return; }
    if (document.getElementById('liepin-apply-panel')) return;

    createDebugPanel();
    createPanel();
    fillSettingsPanel();
    addLog('✅ 猎聘助手v1.14.0已加载');
    addLog('💡 v1.14.0：两阶段投递，刷新后自动恢复城市');
    addLog('💡 按住标题栏可拖动悬浮窗，最小化后可拖动悬浮球');
    refreshLiepinPageGuard();
    window.addEventListener('popstate', refreshLiepinPageGuard);
    window.addEventListener('hashchange', refreshLiepinPageGuard);
    setInterval(function () {
        if (document.getElementById('liepin-apply-panel')) refreshLiepinPageGuard();
    }, 800);
    debugLog('🦊 v1.14.0 初始化完成');
    if (CONFIG.showDebug) updateDebugPanel();
}

init();
