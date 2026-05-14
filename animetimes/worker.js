/**
 * Anime Translation Worker
 * Cloudflare Worker — Gemini API + KV Cache
 * Translates anime Genres and Synopsis between English ↔ Arabic
 */

// ─── CORS Headers ──────────────────────────────────────────────────────────
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}

function corsPreFlight() {
  return new Response(null, { status: 204, headers: CORS });
}

// ─── Cache Key ─────────────────────────────────────────────────────────────
function cacheKey(text, targetLang) {
  // Stable, compact key from first 120 chars + lang
  const slug = text.trim().slice(0, 120).replace(/\s+/g, ' ');
  return `${targetLang}::${slug}`;
}

// ─── Gemini API Call ───────────────────────────────────────────────────────
const GEMINI_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent';

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1200;

async function callGemini(apiKey, prompt) {
  let lastErr;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(`${GEMINI_URL}?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.3,   // low temp = more consistent translations
            maxOutputTokens: 1500,
          },
        }),
      });

      if (res.status === 429) {
        // Rate limited — wait and retry
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS * attempt));
        lastErr = new Error('Rate limited');
        continue;
      }

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
      }

      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (!text) throw new Error('Empty response from Gemini');

      return text;

    } catch (err) {
      lastErr = err;
      if (attempt < MAX_RETRIES) {
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS * attempt));
      }
    }
  }

  throw lastErr || new Error('Translation failed after retries');
}

// ─── Build Prompt ──────────────────────────────────────────────────────────
function buildPrompt(fields, targetLang) {
  const langName  = targetLang === 'ar' ? 'Arabic' : 'English';
  const separator = '---FIELD_SEPARATOR---';

  if (targetLang === 'ar') {
    return `You are a professional anime translator specializing in Arabic.

Translate ONLY the following content into natural, fluent Arabic.
Rules:
- DO NOT translate anime titles or character names — keep them exactly as-is.
- DO NOT add any explanation, notes, or extra text.
- Keep the meaning natural and accurate, not word-for-word literal.
- Preserve punctuation and paragraph structure.
- Each field is separated by "${separator}" — keep the same separator between your translations.
- Return ONLY the translated fields in the same order, separated by "${separator}".

Fields to translate:
${fields.map(f => f.text).join(`\n${separator}\n`)}`;
  } else {
    return `You are a professional anime translator specializing in English.

Translate ONLY the following Arabic content into natural, fluent English.
Rules:
- DO NOT translate anime titles or character names — keep them exactly as-is.
- DO NOT add any explanation, notes, or extra text.
- Keep the meaning natural and accurate, not word-for-word literal.
- Preserve punctuation and paragraph structure.
- Each field is separated by "${separator}" — keep the same separator between your translations.
- Return ONLY the translated fields in the same order, separated by "${separator}".

Fields to translate:
${fields.map(f => f.text).join(`\n${separator}\n`)}`;
  }
}

// ─── Translate with KV Cache ───────────────────────────────────────────────
async function translateWithCache(env, text, targetLang) {
  if (!text || !text.trim()) return '';

  const key = cacheKey(text, targetLang);

  // 1. Check KV cache
  const cached = await env.TRANSLATION_CACHE.get(key);
  if (cached !== null) {
    return cached;
  }

  // 2. Call Gemini
  const prompt = buildPrompt([{ text }], targetLang);
  const result = await callGemini(env.GEMINI_API_KEY, prompt);

  // Strip the separator if it leaks into a single-field response
  const clean = result.replace(/---FIELD_SEPARATOR---/g, '').trim();

  // 3. Save to KV (no TTL = permanent unless manually deleted)
  await env.TRANSLATION_CACHE.put(key, clean);

  return clean;
}

// Batch translate multiple fields in one Gemini call, with per-field KV caching
async function batchTranslate(env, fields, targetLang) {
  const SEPARATOR = '---FIELD_SEPARATOR---';
  const results   = new Array(fields.length).fill('');
  const toFetch   = []; // {index, text, key}

  // 1. Check cache for each field
  for (let i = 0; i < fields.length; i++) {
    const text = (fields[i] || '').trim();
    if (!text) { results[i] = ''; continue; }

    const key    = cacheKey(text, targetLang);
    const cached = await env.TRANSLATION_CACHE.get(key);

    if (cached !== null) {
      results[i] = cached;
    } else {
      toFetch.push({ index: i, text, key });
    }
  }

  if (toFetch.length === 0) return results;

  // 2. Batch uncached fields into one Gemini call
  const prompt   = buildPrompt(toFetch, targetLang);
  const raw      = await callGemini(env.GEMINI_API_KEY, prompt);
  const parts    = raw.split(SEPARATOR).map(p => p.trim());

  // 3. Map results back & save to KV
  for (let j = 0; j < toFetch.length; j++) {
    const translated = parts[j] || toFetch[j].text; // fallback to original
    results[toFetch[j].index] = translated;
    await env.TRANSLATION_CACHE.put(toFetch[j].key, translated);
  }

  return results;
}

// ─── Main Handler ──────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === 'OPTIONS') return corsPreFlight();

    // ── POST /translate ────────────────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/translate') {
      // Validate env
      if (!env.GEMINI_API_KEY) {
        return json({ error: 'GEMINI_API_KEY environment variable not set' }, 500);
      }
      if (!env.TRANSLATION_CACHE) {
        return json({ error: 'TRANSLATION_CACHE KV namespace not bound' }, 500);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'Invalid JSON body' }, 400);
      }

      const { genres, synopsis, targetLang } = body;

      if (!targetLang || !['ar', 'en'].includes(targetLang)) {
        return json({ error: 'targetLang must be "ar" or "en"' }, 400);
      }

      // Genres is an array of strings; synopsis is a single string
      const genreList   = Array.isArray(genres)   ? genres.filter(Boolean)   : [];
      const synopsisStr = typeof synopsis === 'string' ? synopsis.trim() : '';

      if (genreList.length === 0 && !synopsisStr) {
        return json({ error: 'Provide at least genres or synopsis' }, 400);
      }

      try {
        // Batch: genres + synopsis in one call if both present
        const allTexts    = [...genreList, ...(synopsisStr ? [synopsisStr] : [])];
        const translated  = await batchTranslate(env, allTexts, targetLang);

        const translatedGenres   = translated.slice(0, genreList.length);
        const translatedSynopsis = synopsisStr ? translated[genreList.length] : '';

        return json({
          ok: true,
          genres:   translatedGenres,
          synopsis: translatedSynopsis,
          cached:   false, // individual field caching is transparent
          targetLang,
        });

      } catch (err) {
        return json({ error: err.message || 'Translation failed' }, 502);
      }
    }

    // ── GET /cache-stats ────────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/cache-stats') {
      try {
        const list = await env.TRANSLATION_CACHE.list({ limit: 1000 });
        return json({ totalCachedKeys: list.keys.length });
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }

    // ── GET /health ─────────────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true, service: 'anime-translation-worker' });
    }

    return json({ error: 'Not found' }, 404);
  },
};
