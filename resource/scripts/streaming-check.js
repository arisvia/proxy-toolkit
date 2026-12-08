/*
 * 流媒体解锁检测：Quantumult X 与 Loon 共用一份脚本
 *
 *   Quantumult X  [task_local]  event-interaction .../streaming-check.js, tag=StreamCheck
 *   Loon          [Script]      generic script-path=.../streaming-check.js, tag=StreamCheck
 *
 * 跨运行时契约（按官方样例核对）：
 *   QX  $task.fetch({url, headers, opts:{policy, redirection:false}}) → response.statusCode（sample-task.js:52）
 *       路由参数是 opts.policy，官方专门给了 sample-fetch-opts-policy.js（v1.0.25(598)+），
 *       代价是带 policy 的请求不走连接复用（每次完整 TCP+TLS 握手），逐节点检测正是它的推荐用法；
 *       不传 policy 时流量走当前全局路由，检测结果就不是被点的那个节点。
 *   Loon $httpClient.get({url, headers, node, "auto-redirect":false}, cb) → response.status（Script API §7）
 *       node 可填 DIRECT / 节点名称 / 节点描述 / 策略组，入口在 $environment.params。
 * 两端默认重定向行为不同，这里都显式关掉，判定只依赖状态码与响应头/正文特征。
 *
 * 检测项实测（2026-12）：Netflix 404/403/200+X-Originating-URL、YouTube Premium "GL" 字段、
 * Disney+ 451、Max token → users/me 的 currentLocationTerritory、出口与 ChatGPT 走 cdn-cgi/trace。
 * 已剔除：DAZN（indazn Startup 返回 code 132986 Security policy has been breached）、
 *         Paramount+（靠 302 判区，依赖不跟随重定向的两端一致性，不稳）。
 */
const IS_QX = typeof $task !== "undefined";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const TIMEOUT = 6000;

const NODE = (() => {
  const p = (typeof $environment !== "undefined" && $environment.params) || "";
  // QX 的 event-interaction 把入口作为字符串塞进 $environment.params（KOP 写法即 policy: $environment.params），
  // Loon 的 generic 才是对象（params.node / nodeInfo / policyGroup）。
  if (typeof p === "string") return p;
  return p.node || (p.nodeInfo && p.nodeInfo.name) || p.policyGroup || p.policyName || p.nodeName || "";
})();

function request(spec) {
  const headers = Object.assign({ "User-Agent": UA }, spec.headers || {});
  const method = spec.method || "GET";
  if (IS_QX) {
    const opts = { redirection: false };
    if (NODE) opts.policy = NODE;
    return $task.fetch({ url: spec.url, method: method, headers: headers, body: spec.body, timeout: TIMEOUT, opts: opts })
      .then(r => ({ status: r.statusCode, headers: r.headers || {}, body: r.body || "" }))
      .catch(() => ({ status: 0, headers: {}, body: "" }));
  }
  return new Promise(resolve => {
    const options = { url: spec.url, method: method, headers: headers, body: spec.body, timeout: TIMEOUT, "auto-redirect": false };
    if (NODE) options.node = NODE;
    $httpClient[method === "POST" ? "post" : "get"](options, (error, response, data) => {
      resolve(error ? { status: 0, headers: {}, body: "" } : { status: response.status, headers: response.headers || {}, body: String(data || "") });
    });
  });
}

const header = (res, name) => {
  const k = Object.keys(res.headers).find(x => x.toLowerCase() === name.toLowerCase());
  return k ? String(res.headers[k]) : "";
};

const flag = code => {
  if (!code || code.length !== 2) return "";
  const up = code.toUpperCase();
  return /^[A-Z]{2}$/.test(up) ? String.fromCodePoint(up.charCodeAt(0) - 65 + 0x1f1e6, up.charCodeAt(1) - 65 + 0x1f1e6) : "";
};

const TRACE = "https://chatgpt.com/cdn-cgi/trace";
const traceField = (body, name) => (body.match(new RegExp("(?:^|\\n)" + name + "=([^\\n]+)")) || [])[1] || "";

const trace = () => request({ url: TRACE }).then(res => {
  const loc = traceField(res.body, "loc").toUpperCase();
  const ip = traceField(res.body, "ip");
  return { name: "出口", mark: loc ? flag(loc) + " " + loc + " · " + ip : "取不到", ok: !!loc };
});

const chatgpt = () => request({ url: TRACE }).then(res => {
  const loc = traceField(res.body, "loc").toUpperCase();
  const blocked = ["CN", "HK", "MO", "IR", "KP", "SY", "RU"].indexOf(loc) >= 0;
  return { name: "ChatGPT", mark: !loc ? "检测失败" : blocked ? "不支持 🚫" : "支持 " + flag(loc) + " " + loc, ok: !!loc && !blocked };
});

const netflix = () => request({ url: "https://www.netflix.com/title/81280274" }).then(res => {
  if (res.status === 403) return { name: "Netflix", mark: "不支持 🚫", ok: false };
  if (res.status === 404) return { name: "Netflix", mark: "仅自制剧集 ⚠️", ok: true };
  if (res.status === 200) {
    const seg = (header(res, "X-Originating-URL").split("/")[3] || "").split("-")[0];
    const region = (seg && seg !== "title" ? seg : "us").toUpperCase();
    return { name: "Netflix", mark: "完整支持 " + flag(region) + " " + region, ok: true };
  }
  return { name: "Netflix", mark: "检测失败 ❗️", ok: false };
});

const youtube = () => request({ url: "https://www.youtube.com/premium" }).then(res => {
  if (res.status !== 200) return { name: "YouTube Premium", mark: "检测失败 ❗️", ok: false };
  if (res.body.indexOf("Premium is not available in your country") >= 0) return { name: "YouTube Premium", mark: "不支持 🚫", ok: false };
  const region = (res.body.match(/"GL":"(\w\w)"/) || [])[1] || "US";
  return { name: "YouTube Premium", mark: "支持 " + flag(region) + " " + region, ok: true };
});

const disney = () => request({ url: "https://www.disneyplus.com/" }).then(res => {
  if (res.status === 451) return { name: "Disney+", mark: "不支持 🚫", ok: false };
  if (res.status === 200) return { name: "Disney+", mark: "支持 🎉", ok: true };
  return { name: "Disney+", mark: "检测失败 ❗️", ok: false };
});

const max = () => request({ url: "https://us1-prod-direct.discoveryplus.com/token?deviceId=d1a4a5d25212400d1e6985984604d740&realm=go&shortlived=true" }).then(res => {
  let token = "";
  try { token = JSON.parse(res.body).data.attributes.token; } catch (e) { token = ""; }
  if (!token) return { name: "Max", mark: "不支持 🚫", ok: false };
  return request({ url: "https://us1-prod-direct.discoveryplus.com/users/me", headers: { Cookie: "st=" + token } }).then(r => {
    let region = "";
    try { region = JSON.parse(r.body).data.attributes.currentLocationTerritory; } catch (e) { region = ""; }
    return region ? { name: "Max", mark: "支持 " + flag(region) + " " + region.toUpperCase(), ok: true } : { name: "Max", mark: "不支持 🚫", ok: false };
  });
});

const CHECKS = [trace, chatgpt, netflix, youtube, disney, max];

Promise.all(CHECKS.map(f => f().catch(() => ({ name: f.name, mark: "异常 ❗️", ok: false })))).then(rows => {
  const head = NODE ? "节点: " + NODE : "节点: 当前路由";
  if (IS_QX) {
    const html = rows.map(r => "<b>" + r.name + ":</b> " + r.mark).join("<br><br>");
    $done({ title: "解锁检测 · " + head, htmlMessage: "<p style=\"text-align: center; font-family: -apple-system; font-size: large; font-weight: thin\">----------------------<br><br>" + html + "<br><br>----------------------<br>" + head + "</p>" });
  } else {
    $done({ title: "解锁检测", content: head + "\n\n" + rows.map(r => r.name + ": " + r.mark).join("\n") });
  }
});
