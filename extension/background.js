// 自动投递扩展 - 后台更新检测（避免页面 CSP/CORS 限制）
const UPDATE_REPO = 'shanhai-meng/liepin-auto-apply';
const UPDATE_BRANCH = 'main';
const UPDATE_SOURCES = [
  { type: 'json', url: 'https://raw.githubusercontent.com/' + UPDATE_REPO + '/' + UPDATE_BRANCH + '/version.json' },
  { type: 'json', url: 'https://fastly.jsdelivr.net/gh/' + UPDATE_REPO + '@' + UPDATE_BRANCH + '/version.json' },
  { type: 'json', url: 'https://cdn.jsdelivr.net/gh/' + UPDATE_REPO + '@' + UPDATE_BRANCH + '/version.json' },
  { type: 'api', url: 'https://api.github.com/repos/' + UPDATE_REPO + '/contents/version.json?ref=' + UPDATE_BRANCH }
];

async function fetchUpdateJson(src) {
  const url = src.url + (src.url.indexOf('?') === -1 ? '?' : '&') + '_t=' + Date.now();
  const opts = { cache: 'no-store' };
  if (typeof AbortController === 'function') {
    const ctrl = new AbortController();
    opts.signal = ctrl.signal;
    setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 8000);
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

async function fetchLatestVersionInfo() {
  let lastErr = null;
  for (const src of UPDATE_SOURCES) {
    try { return await fetchUpdateJson(src); }
    catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('无法连接更新服务器');
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'AUTO_APPLY_CHECK_UPDATE') return;
  fetchLatestVersionInfo()
    .then((info) => sendResponse({ ok: true, info }))
    .catch((e) => sendResponse({ ok: false, error: (e && e.message) || '网络错误' }));
  return true;
});
