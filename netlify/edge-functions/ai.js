// Серверная функция Success (Netlify Edge Function).
// Ключ ИИ хранится только в переменных окружения Netlify и никогда не попадает в браузер.
// Поддерживаются два провайдера: Anthropic (Claude) и OpenAI. Используется тот, чей ключ задан.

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

async function callOpenAI(key, messages) {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({ model: env("OPENAI_MODEL") || "gpt-4o-mini", messages, max_tokens: 3000, temperature: 0.7 }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = String(d?.error?.message || "");
    console.log("OpenAI error", r.status, msg);
    if (r.status === 401) throw new Error("Неверный ключ OPENAI_API_KEY.");
    if (/quota|billing/i.test(msg)) throw new Error("На счёте OpenAI недостаточно средств. Пополните баланс.");
    if (r.status === 404 || /model/i.test(msg)) throw new Error("Модель недоступна. Проверьте переменную OPENAI_MODEL.");
    if (r.status === 429) throw new Error("Превышен лимит запросов к ИИ. Повторите через минуту.");
    throw new Error("ИИ-сервис вернул ошибку (" + r.status + ").");
  }
  return d.choices?.[0]?.message?.content || "";
}

export default async (req, context) => {
  if (req.method !== "POST") return json({ error: "Метод не поддерживается" }, 405);
  const ak = env("ANTHROPIC_API_KEY"), ok = env("OPENAI_API_KEY");
  if (!ak && !ok) return json({ error: "На сервере не задан ключ ИИ (ANTHROPIC_API_KEY или OPENAI_API_KEY). После добавления ключа сделайте новый деплой." }, 500);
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
    const text = ak ? await callAnthropic(ak, msgs) : await callOpenAI(ok, msgs);
    return json({ text });
  } catch (e) {
    return json({ error: e.message || "ИИ-сервис недоступен. Попробуйте ещё раз." }, 502);
  }
};

export const config = { path: "/api/ai" };
