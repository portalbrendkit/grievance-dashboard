// Report to Dashboard — AI connector (Cloudflare Worker)
// Keeps the AI key on the server so the public page never sees it.
//
// Settings (Cloudflare > your Worker > Settings > Variables and Secrets):
//   PROVIDER         "groq" (default) or "claude"
//   GROQ_API_KEY     secret, from console.groq.com > API Keys
//   GROQ_MODEL       optional, default "openai/gpt-oss-120b"
//   ANTHROPIC_API_KEY secret, only when PROVIDER is "claude"
//   CLAUDE_MODEL     optional, default "claude-sonnet-5-5"
//   ALLOWED_ORIGINS  the site(s) allowed to use this worker, comma separated,
//                    e.g. "https://portalbrendkit.github.io"
//   ACCESS_CODE      optional; if set, visitors must type this code once
//   HOURLY_LIMIT     optional, AI requests per visitor per hour, default 60

const hits = new Map(); // basic per-visitor limit (per worker instance)

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
    const originOk = !allowed.length || allowed.includes(origin);
    const cors = {
      "Access-Control-Allow-Origin": originOk && origin ? origin : allowed[0] || "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Access-Code",
      "Access-Control-Expose-Headers": "Retry-After",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    const json = (obj, status = 200, extra = {}) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json", ...extra } });

    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!originOk) return json({ error: "This website is not allowed to use this service." }, 403);

    const provider = (env.PROVIDER || "groq").toLowerCase();

    // GET: tells the page how to split reports for this provider
    if (req.method === "GET") {
      return json({
        provider,
        chunk: provider === "groq" ? 14000 : 60000, // Groq free plan: about 8,000 tokens per minute
        condense: provider === "groq",              // keep only lines with figures, to save tokens
        needsCode: !!env.ACCESS_CODE,
      });
    }
    if (req.method !== "POST") return json({ error: "Use POST" }, 405);

    if (env.ACCESS_CODE && req.headers.get("X-Access-Code") !== env.ACCESS_CODE) {
      return json({ error: "access_code" }, 401);
    }

    // Basic per-visitor hourly limit
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    const now = Date.now(), limit = +(env.HOURLY_LIMIT || 60);
    const h = hits.get(ip) || { n: 0, reset: now + 3600e3 };
    if (now > h.reset) { h.n = 0; h.reset = now + 3600e3; }
    if (++h.n > limit) {
      hits.set(ip, h);
      return json({ error: "Too many requests from this device. Try again later." }, 429, { "Retry-After": String(Math.ceil((h.reset - now) / 1000)) });
    }
    hits.set(ip, h);

    let body;
    try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
    const prompt = String(body.prompt || "");
    const maxOut = Math.min(Math.max(+body.max || 2500, 200), 8000);
    if (!prompt) return json({ error: "Empty request" }, 400);
    if (prompt.length > (provider === "groq" ? 30000 : 250000)) return json({ error: "This part of the report is too long" }, 413);

    try {
      const text = provider === "claude" ? await callClaude(env, prompt, maxOut) : await callGroq(env, prompt, maxOut);
      return json({ result: parseJSON(text) });
    } catch (e) {
      if (e.status === 429) return json({ error: "rate_limited" }, 429, { "Retry-After": e.retryAfter || "20" });
      return json({ error: e.message || "AI error" }, 502);
    }
  },
};

async function callGroq(env, prompt, maxOut) {
  if (!env.GROQ_API_KEY) throw new Error("The Groq key is missing in the worker settings");
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: env.GROQ_MODEL || "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: "You return only one valid JSON object, nothing else." },
        { role: "user", content: prompt },
      ],
      response_format: { type: "json_object" },
      temperature: 0.2,
      max_completion_tokens: maxOut,
      reasoning_effort: "low",
    }),
  });
  if (r.status === 429) throw Object.assign(new Error("rate_limited"), { status: 429, retryAfter: r.headers.get("retry-after") });
  if (!r.ok) throw new Error(`Groq error ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const d = await r.json();
  return d.choices?.[0]?.message?.content || "";
}

async function callClaude(env, prompt, maxOut) {
  if (!env.ANTHROPIC_API_KEY) throw new Error("The Claude key is missing in the worker settings");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
    body: JSON.stringify({
      model: env.CLAUDE_MODEL || "claude-sonnet-5-5",
      max_tokens: maxOut,
      system: "You return only one valid JSON object, nothing else.",
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (r.status === 429) throw Object.assign(new Error("rate_limited"), { status: 429, retryAfter: r.headers.get("retry-after") });
  if (!r.ok) throw new Error(`Claude error ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const d = await r.json();
  return (d.content || []).map(b => b.text || "").join("");
}

function parseJSON(text) {
  try { return JSON.parse(text); } catch {}
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) throw new Error("The AI did not return dashboard data");
  return JSON.parse(m[0]);
}
