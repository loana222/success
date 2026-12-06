// Серверная функция Success (Netlify Edge Function).
// Ключ ИИ хранится только в переменных окружения Netlify и никогда не попадает в браузер.
// Поддерживаются Google Gemini и Groq (есть бесплатные лимиты), а также Claude и OpenAI.
// Можно задать несколько ключей: если один сервис не ответит, запрос уйдёт к следующему.

const WIN = 10 * 60 * 1000; // окно для лимита, 10 минут
const hits = new Map();
let day = { d: "", n: 0 };

const env = (k) => {
  try { return (globalThis.Netlify?.env?.get(k)) ?? globalThis.Deno?.env?.get(k) ?? globalThis.process?.env?.[k]; }
  catch { return undefined; }
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

function limited(ip) {
  const perIp = +(env("PER_IP_LIMIT") || 40), daily = +(env("DAILY_LIMIT") || 2000);
  const now = Date.now(), t = new Date().toDateString();
  if (day.d !== t) day = { d: t, n: 0 };
  if (++day.n > daily) return "Дневной лимит запросов исчерпан. Попробуйте завтра.";
  const a = (hits.get(ip) || []).filter((x) => now - x < WIN);
  a.push(now); hits.set(ip, a);
  if (hits.size > 5000) hits.clear();
  return a.length > perIp ? "Слишком много запросов. Подождите несколько минут." : null;
}

// Склеивает подряд идущие сообщения одной роли и гарантирует, что первое и последнее — от ученика.
function normalize(m) {
  const out = [];
  for (const x of m) {
    if (out.length && out[out.length - 1].role === x.role) out[out.length - 1].content += "\n\n" + x.content;
    else out.push({ role: x.role, content: x.content });
  }
  while (out.length && out[0].role !== "user") out.shift();
  while (out.length && out[out.length - 1].role !== "user") out.pop();
  return out;
}

async function callAnthropic(key, messages) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: env("ANTHROPIC_MODEL") || "claude-haiku-4-5", max_tokens: 3000, messages }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = String(d?.error?.message || "");
    console.log("Anthropic error", r.status, msg);
    if (r.status === 401) throw new Error("Неверный ключ ANTHROPIC_API_KEY.");
    if (/credit|balance|billing/i.test(msg)) throw new Error("На счёте Anthropic недостаточно средств. Пополните баланс в console.anthropic.com.");
    if (r.status === 404 || /model/i.test(msg)) throw new Error("Модель недоступна. Проверьте переменную ANTHROPIC_MODEL.");
    if (r.status === 429 || r.status === 529) throw new Error("ИИ перегружен или превышен лимит. Повторите через минуту.");
    throw new Error("ИИ-сервис вернул ошибку (" + r.status + ").");
  }
  return (d.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
}

// Любой сервис с OpenAI-совместимым API: OpenAI, Google Gemini, Groq.
async function callCompat(p, key, messages) {
  const r = await fetch(p.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({ model: env(p.modelVar) || p.model, messages, max_tokens: 4000, temperature: 0.7 }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e0 = Array.isArray(d) ? d[0]?.error : d?.error;
    const msg = String(e0?.message || "");
    console.log(p.name + " error", r.status, msg);
    if (r.status === 401 || r.status === 403 || /api key/i.test(msg)) throw new Error("Неверный ключ " + p.keyVar + ".");
    if (r.status === 429 || /quota|rate/i.test(msg)) throw new Error("Бесплатный лимит " + p.name + " исчерпан. Подождите минуту.");
    if (r.status === 404 || /model/i.test(msg)) throw new Error("Модель недоступна. Проверьте переменную " + p.modelVar + ".");
    throw new Error(p.name + " вернул ошибку (" + r.status + ").");
  }
  return d.choices?.[0]?.message?.content || "";
}

// Порядок: сначала бесплатные Gemini и Groq, потом платные Claude и OpenAI.
// gatewayVar: Netlify сам подставляет ключ-заглушку для своего ИИ-шлюза и вместе с ним задаёт эту
// переменную адреса. Если она задана, значит ключ не ваш, и такой сервис пропускается
// (шлюз расходует кредиты Netlify, а при их нехватке Netlify может приостановить сайт).
const PROVIDERS = [
  { name: "Gemini", keyVar: "GEMINI_API_KEY", gatewayVar: "GOOGLE_GEMINI_BASE_URL", modelVar: "GEMINI_MODEL", model: "gemini-flash-latest", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" },
  { name: "Groq", keyVar: "GROQ_API_KEY", modelVar: "GROQ_MODEL", model: "openai/gpt-oss-120b", url: "https://api.groq.com/openai/v1/chat/completions" },
  { name: "Claude", keyVar: "ANTHROPIC_API_KEY", gatewayVar: "ANTHROPIC_BASE_URL", run: (k, m) => callAnthropic(k, m) },
  { name: "OpenAI", keyVar: "OPENAI_API_KEY", gatewayVar: "OPENAI_BASE_URL", modelVar: "OPENAI_MODEL", model: "gpt-4o-mini", url: "https://api.openai.com/v1/chat/completions" },
];
const ownKey = (p) => { const k = env(p.keyVar); return k && !(p.gatewayVar && env(p.gatewayVar)) ? k : null; };

// Пробует сервисы по очереди: если один не ответил (лимит, сбой), запрос уходит к следующему.
async function ask(messages) {
  const list = PROVIDERS.map((p) => ({ p, key: ownKey(p) })).filter((x) => x.key);
  console.log("AI providers:", list.map((x) => x.p.name).join(", ") || "none");
  let first = null;
  for (const { p, key } of list) {
    try {
      const text = p.run ? await p.run(key, messages) : await callCompat(p, key, messages);
      if (text) return text;
      first = first || new Error(p.name + " вернул пустой ответ.");
    } catch (e) { first = first || e; }
  }
  throw first || new Error("ИИ-сервис недоступен.");
}

export default async (req, context) => {
  if (req.method !== "POST") return json({ error: "Метод не поддерживается" }, 405);
  if (!PROVIDERS.some(ownKey))
    return json({ error: "На сервере не задан ключ ИИ (GEMINI_API_KEY, GROQ_API_KEY, ANTHROPIC_API_KEY или OPENAI_API_KEY). После добавления ключа сделайте новый деплой." }, 500);
  const ip = context?.ip || req.headers.get("x-nf-client-connection-ip") || "anon";
  const lim = limited(ip);
  if (lim) return json({ error: lim }, 429);
  let body = null;
  try { body = await req.json(); } catch {}
  const m = body && body.messages;
  if (!Array.isArray(m) || !m.length || m.length > 16 ||
      !m.every((x) => x && ["user", "assistant"].includes(x.role) && typeof x.content === "string" && x.content.length <= 8000) ||
      m.reduce((s, x) => s + x.content.length, 0) > 24000)
    return json({ error: "Некорректный запрос" }, 400);
  const msgs = normalize(m);
  if (!msgs.length) return json({ error: "Некорректный запрос" }, 400);
  try {
    const text = await ask(msgs);
    return json({ text });
  } catch (e) {
    return json({ error: e.message || "ИИ-сервис недоступен. Попробуйте ещё раз." }, 502);
  }
};

export const config = { path: "/api/ai" };
