/**
 * Cloudflare Pages Function
 * File: functions/translate.js
 * URL:  /translate
 *
 * Handles POST /translate — proxies to Gemini API with KV caching
 * Environment variables needed (set in Cloudflare Pages → Settings → Variables):
 *   GEMINI_API_KEY      → Your Google AI Studio API key
 *   TRANSLATION_CACHE   → KV namespace binding
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

const GEMINI_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent';

const SEPARATOR  = '---SEP---';
const MAX_RETRIES = 3;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}

function cacheKey(text, lang) {
  return `${lang}::${text.trim().slice(0, 120).replace(/\s+/g, ' ')}`;
}

function buildPrompt(texts, targetLang) {
  const lang = targetLang === 'ar' ? 'Arabic' : 'English';
  const rules = targetLang === 'ar'
    ? `- Translate into natural, fluent Arabic (Modern Standard Arabic is fine).
- DO NOT translate anime titles or character names — keep them exactly.
- DO NOT add any explanation or extra text.
- Preserve meaning, punctuation, and paragraph breaks.`
    : `- Translate into natural, fluent English.
- DO NOT translate anime titles or character names — keep them exactly.
- DO NOT add any explanation or extra text.
- Preserve meaning and punctuation.`;

  return `Translate each field below into ${lang}. Rules:\n${rules}
Each field is separated by "${SEPARATOR}". Return ONLY the translations in the same order, separated by "${SEPARATOR}".

${texts.join(`\n${SEPARATOR}\n`)}`;
}

async function callGemini(apiKey, prompt) {
  for (let i = 1; i <= MAX_RETRIES; i++) {
    const res = await fetch(`${GEMINI_URL}?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 1500 },
      }),
    });

    if (res.status === 429) {
      await new Promise(r => setTimeout(r, 1200 * i));
      continue;
    }

    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `Gemini ${res.status}`);

    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!text) throw new Error('Empty Gemini response');
    return text;
  }
  throw new Error('Gemini failed after retries');
}

async function batchTranslate(kv, apiKey, fields, targetLang) {
  const results  = new Array(fields.length).fill('');
  const toFetch  = [];

  for (let i = 0; i < fields.length; i++) {
    const text = (fields[i] || '').trim();
    if (!text) continue;
    const key    = cacheKey(text, targetLang);
    const cached = await kv.get(key);
    if (cached !== null) {
      results[i] = cached;
    } else {
      toFetch.push({ i, text, key });
    }
  }

  if (toFetch.length === 0) return results;

  const prompt = buildPrompt(toFetch.map(f => f.text), targetLang);
  const raw    = await callGemini(apiKey, prompt);
  const parts  = raw.split(SEPARATOR).map(p => p.trim());

  for (let j = 0; j < toFetch.length; j++) {
    const translated = parts[j] || toFetch[j].text;
    results[toFetch[j].i] = translated;
    await kv.put(toFetch[j].key, translated); // permanent cache
  }

  return results;
}

// ── POST handler ──────────────────────────────────────────────────────────
export async function onRequestPost(context) {
  const { env, request } = context;

  if (!env.GEMINI_API_KEY)    return json({ error: 'GEMINI_API_KEY not set' }, 500);
  if (!env.TRANSLATION_CACHE) return json({ error: 'TRANSLATION_CACHE KV not bound' }, 500);

  let body;
  try { body = await request.json(); }
  catch { return json({ error: 'Invalid JSON' }, 400); }

  const { genres = [], synopsis = '', targetLang = 'ar' } = body;

  if (!['ar', 'en'].includes(targetLang)) {
    return json({ error: 'targetLang must be "ar" or "en"' }, 400);
  }

  const genreList   = Array.isArray(genres) ? genres.filter(Boolean) : [];
  const synopsisStr = typeof synopsis === 'string' ? synopsis.trim() : '';

  if (!genreList.length && !synopsisStr) {
    return json({ error: 'Provide genres or synopsis' }, 400);
  }

  try {
    const allFields    = [...genreList, ...(synopsisStr ? [synopsisStr] : [])];
    const translated   = await batchTranslate(env.TRANSLATION_CACHE, env.GEMINI_API_KEY, allFields, targetLang);
    const outGenres    = translated.slice(0, genreList.length);
    const outSynopsis  = synopsisStr ? translated[genreList.length] : '';

    return json({ ok: true, genres: outGenres, synopsis: outSynopsis, targetLang });
  } catch (err) {
    return json({ error: err.message }, 502);
  }
}

// ── OPTIONS (CORS preflight) ──────────────────────────────────────────────
export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}
