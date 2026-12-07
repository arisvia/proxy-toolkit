/**
 * 汇率日报：CNY → USD / HKD / JPY / EUR / GBP
 *
 * 取代 Peng-YM/QuanX Tasks/exchange.js：该仓库最后提交 2022-06-22，且取数依赖
 * api.exchangerate-api.com/v4 的免 key 端点（响应里已带 WARNING_UPGRADE_TO_V6）。
 * 这里换成 frankfurter（ECB 参考汇率，免 key、无配额），失败再退 open.er-api.com/v6。
 * 运行端：Quantumult X 用 $task.fetch，Loon 用 $httpClient.get，同一份脚本两端通用。
 * 通知策略：与上次快照逐项比对，只有变动才推送（ECB 周末不更新，避免重复打扰）。
 */
const BASE = "CNY";
const SYMBOLS = ["USD", "HKD", "JPY", "EUR", "GBP"];
const CURRENCIES = {
  USD: ["美元", "🇺🇸"],
  HKD: ["港币", "🇭🇰"],
  JPY: ["日元", "🇯🇵"],
  EUR: ["欧元", "🇪🇺"],
  GBP: ["英镑", "🇬🇧"],
};
const STORE_KEY = "proxy-toolkit.exchange";
const DIGITS = 4;
const IS_QX = typeof $task !== "undefined";

function httpGet(url) {
  const options = { url: url, headers: { "User-Agent": "Mozilla/5.0" } };
  if (IS_QX) {
    return $task.fetch(options).then(r => ({ status: r.responseCode, body: r.body }));
  }
  return new Promise(resolve => {
    $httpClient.get(options, (error, response, body) => {
      resolve(error ? { status: 0, body: "" } : { status: response.statusCode, body: body });
    });
  });
}

const SOURCES = [
  "https://api.frankfurter.dev/v1/latest?base=" + BASE + "&symbols=" + SYMBOLS.join(","),
  "https://open.er-api.com/v6/latest/" + BASE,
];

function fetchRates(i) {
  if (i >= SOURCES.length) return Promise.resolve(null);
  return httpGet(SOURCES[i]).then(r => {
    if (r.status !== 200) return fetchRates(i + 1);
    let rates = null;
    try { rates = JSON.parse(r.body).rates; } catch (e) { rates = null; }
    if (!rates || !SYMBOLS.every(s => typeof rates[s] === "number")) return fetchRates(i + 1);
    return rates;
  });
}

function readSnapshot() {
  try { return JSON.parse($persistentStore.read(STORE_KEY) || "{}"); } catch (e) { return {}; }
}

const prev = readSnapshot();

fetchRates(0).then(rates => {
  if (!rates) {
    $notification.post("汇率日报", "取数失败", "frankfurter 与 open.er-api 均未返回可用汇率");
    return;
  }
  const changed = [];
  const lines = SYMBOLS.map(s => {
    const meta = CURRENCIES[s], rate = rates[s], old = prev[s];
    if (typeof old !== "number" || Math.abs(rate - old) > 1e-6) changed.push(s);
    const delta = typeof old === "number"
      ? "  " + (rate > old ? "▲" : rate < old ? "▼" : "=") + " " + Math.abs(rate - old).toFixed(DIGITS)
      : "";
    return meta[1] + " " + meta[0] + " " + rate.toFixed(DIGITS) + delta;
  });
  if (!changed.length) {
    console.log("汇率与上次一致，跳过通知");
    return;
  }
  $persistentStore.write(JSON.stringify(rates), STORE_KEY);
  $notification.post("汇率日报 1 " + BASE, changed.length + " 个币种变动", lines.join("\n"));
}).catch(e => {
  $notification.post("汇率日报", "脚本异常", String(e));
}).then(() => $done());
