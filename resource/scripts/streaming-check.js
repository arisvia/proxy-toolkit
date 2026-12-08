/*
 * 流媒体解锁检测：Quantumult X 与 Loon 共用一份脚本
 *
 *   Quantumult X  [task_local]  event-interaction .../streaming-check.js, tag=StreamCheck
 *   Loon          [Script]      generic script-path=.../streaming-check.js, tag=StreamCheck
 *
 * 节点绑定方式两端不同：
 *   - QX 的 event-interaction 由调用入口（策略组/节点面板）决定脚本流量走哪个节点，$task.fetch 没有路由参数；
 *   - Loon 的 generic 把入口写进 $environment.params，且 $httpClient 支持 node 参数显式指定
 *     「DIRECT / 节点名称 / 节点描述 / 策略组」，所以这里直接把它传给 node。
 * 两端 $httpClient/$task 的重定向行为不一致（Loon 默认 auto-redirect=true），统一关掉跟随，
 * 只保留「状态码 + 响应头/正文特征」即可判定的检测项。
 *
 * 检测项来源与实测（2026-12）：
 *   Netflix 404/403/200+X-Originating-URL、YouTube Premium "GL" 字段、Disney+ 451、
 *   Max token -> users/me 的 currentLocationTerritory、出口信息走 Cloudflare /cdn-cgi/trace。
 *   已剔除：DAZN（indazn /misl/v5/Startup 返回 code 132986 Security policy has been breached）、
 *           Paramount+（302 判区依赖不跟随重定向，两端行为不一致）、
 *           KOP 版 Max 用的 userRegion 字段（上游已不存在）。
 */
const IS_QX = typeof $task !== "undefined";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const TIMEOUT = 6000;

const NODE = (() => {
  const p = (typeof $environment !== "undefined" && $environment.params) || "";
  // QX 的 event-interaction 把入口直接作为字符串塞进 $environment.params（KOP 的写法是 policy: $environment.params），
  // Loon 的 generic 才是对象（params.node / nodeInfo / policyGroup）。两种都要接住，否则面板标题丢掉节点名。
  if (typeof p === "string") return p;
  return p.node || (p.nodeInfo && p.nodeInfo.name) || p.policyGroup || p.policyName || p.nodeName || "";
})();

function request(spec) {
  const headers = Object.assign({ "User-Agent": UA }, spec.headers || {});
  if (IS_QX) {
    return $task.fetch({ url: spec.url, method: spec.method || "GET", headers, body: spec.body, timeout: TIMEOUT })
      .then(r => ({ status: r.responseCode, headers: r.headers || {}, body: r.body || "" }))
      .catch(() => ({ status: 0, headers: {}, body: "" }));
  }
  return new Promise(resolve => {
    $httpClient[spec.method === "POST" ? "post" : "get"](
      { url: spec.url, method: spec.method || "GET", headers, body: spec.body, timeout: TIMEOUT, "auto-redirect": false, node: NODE || undefined },
      (error, response, data) => resolve(error ? { status: 0, headers: {}, body: "" } : { status: response.status, headers: response.headers || {}, body: String(data || "") })
    );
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

const trace = () => request({ url: "https://chat.openai.com/cdn-cgi/trace" }).then(res => {
  const loc = (res.body.match(/(?:^|\n)loc=(\w\w)/) || [])[1] || "";
  const ip = (res.body.match(/(?:^|\n)ip=([\d.:a-fA-F]+)/) || [])[1] || "";
  return { name: "出口", mark: loc ? flag(loc) + " " + loc + " · " + ip : "取不到", ok: !!loc };
});

const chatgpt = () => request({ url: "https://chat.openai.com/cdn-cgi/trace" }).then(res => {
  const loc = (res.body.match(/(?:^|\n)loc=(\w\w)/) || [])[1] || "";
  const blocked = ["CN", "HK", "MO", "IR", "KP", "SY", "RU"].indexOf(loc) >= 0;
  return { name: "ChatGPT", mark: !loc ? "检测失败" : blocked ? "不支持 🚫" : "支持 " + flag(loc) + " " + loc, ok: !!loc && !blocked };
});

const netflix = () => request({ url: "https://www.netflix.com/title/81280274" }).then(res => {
  if (res.status === 403) return { name: "Netflix", mark: "不支持 🚫", ok: false };
  if (res.status === 404) return { name: "Netflix", mark: "仅自制剧集 ⚠️", ok: true };
  if (res.status === 200) {
    const origin = header(res, "X-Originating-URL");
    const seg = (origin.split("/")[3] || "").split("-")[0];
    const region = seg && seg !== "title" ? seg : "us";
    return { name: "Netflix", mark: "完整支持 " + flag(region) + " " + region.toUpperCase(), ok: true };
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
  const plain = rows.map(r => r.name + ": " + r.mark).join("\n");
  if (IS_QX) {
    const html = rows.map(r => "<b>" + r.name + ":</b> " + r.mark).join("<br><br>");
    $done({ title: "解锁检测 · " + head, htmlMessage: "<p style=\"text-align: center; font-family: -apple-system; font-size: large; font-weight: thin\">----------------------<br><br>" + html + "<br><br>----------------------<br>" + head + "</p>" });
  } else {
    $done({ title: "解锁检测", content: head + "\n\n" + plain });
  }
});
