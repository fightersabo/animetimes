/**
 * Cloudflare Pages Function
 * File: /functions/translate.js
 * Route: /translate
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

const GEMINI_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent';

const SEPARATOR = '|||__SEPARATOR__|||';
const MAX_RETRIES = 3;

// ─────────────────────────────────────────────────────────────

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: CORS,
  });
}

// Better cache key using SHA-256
async function cacheKey(text, lang) {
  const data = new TextEncoder().encode(text.trim());

  const hashBuffer = await crypto.subtle.digest('SHA-256', data);

  const hashArray = Array.from(new Uint8Array(hashBuffer));

  const hash = hashArray
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  return `${lang}:${hash}`;
}

// Build Gemini prompt
function buildPrompt(texts, targetLang) {
  const lang = targetLang === 'ar' ? 'Arabic' : 'English';

  const rules =
    targetLang === 'ar'
      ? `
- Translate into natural fluent Arabic.
- Keep anime titles EXACTLY the same.
- Keep character names EXACTLY the same.
- Do NOT add explanations.
- Do NOT summarize.
- Preserve punctuation and formatting.
`
      : `
- Translate into natural fluent English.
- Keep anime titles EXACTLY the same.
- Keep character names EXACTLY the same.
- Do NOT add explanations.
- Preserve punctuation and formatting.
`;

  return `
Translate each field below into ${lang}.

Rules:
${rules}

IMPORTANT:
- Return ONLY translated text.
- Keep separator token EXACTLY unchanged.
- Separator token is: ${SEPARATOR}

Text fields:
${texts.join(`\n${SEPARATOR}\n`)}
`.trim();
}

// Gemini API call
async function callGemini(apiKey, prompt) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const response = await fetch(`${GEMINI_URL}?key=${apiKey}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: prompt,
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 4000,
        },
      }),
    });

    // Retry rate limits
    if (response.status === 429) {
      await new Promise(resolve =>
        setTimeout(resolve, 1200 * attempt)
      );
      continue;
    }

    let data;

    try {
      data = await response.json();
    } catch {
      throw new Error(`Invalid Gemini response (${response.status})`);
    }

    if (!response.ok) {
      throw new Error(
        data?.error?.message ||
          `Gemini request failed (${response.status})`
      );
    }

    const text =
      data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();

    if (!text) {
      throw new Error('Gemini returned empty response');
    }

    return text;
  }

  throw new Error('Gemini failed after retries');
}

// Batch translate with KV cache
async function batchTranslate(kv, apiKey, fields, targetLang) {
  const results = new Array(fields.length).fill('');

  const uncached = [];

  // Check KV cache
  for (let i = 0; i < fields.length; i++) {
    const original = String(fields[i] || '').trim();

    if (!original) continue;

    const key = await cacheKey(original, targetLang);

    const cached = await kv.get(key);

    if (cached !== null) {
      results[i] = cached;
    } else {
      uncached.push({
        index: i,
        text: original,
        key,
      });
    }
  }

  // Everything cached
  if (uncached.length === 0) {
    return results;
  }

  // Request Gemini
  const prompt = buildPrompt(
    uncached.map(x => x.text),
    targetLang
  );

  const raw = await callGemini(apiKey, prompt);

  const parts = raw
    .split(SEPARATOR)
    .map(x => x.trim());

  // Store results
  for (let i = 0; i < uncached.length; i++) {
    const item = uncached[i];

    const translated =
      parts[i] && parts[i].length > 0
        ? parts[i]
        : item.text;

    results[item.index] = translated;

    // Permanent KV cache
    await kv.put(item.key, translated);
  }

  return results;
}

// ─────────────────────────────────────────────────────────────
// POST /translate
// ─────────────────────────────────────────────────────────────

export async function onRequestPost(context) {
  const { env, request } = context;

  // Validate env
  if (!env.GEMINI_API_KEY) {
    return json(
      {
        error:
          'Missing GEMINI_API_KEY environment variable',
      },
      500
    );
  }

  if (!env.TRANSLATION_CACHE) {
    return json(
      {
        error:
          'Missing TRANSLATION_CACHE KV binding',
      },
      500
    );
  }

  // Parse request body
  let body;

  try {
    body = await request.json();
  } catch {
    return json(
      {
        error: 'Invalid JSON body',
      },
      400
    );
  }

  const {
    genres = [],
    synopsis = '',
    targetLang = 'ar',
  } = body;

  // Validate language
  if (!['ar', 'en'].includes(targetLang)) {
    return json(
      {
        error: 'targetLang must be "ar" or "en"',
      },
      400
    );
  }

  const genreList = Array.isArray(genres)
    ? genres.filter(Boolean)
    : [];

  const synopsisText =
    typeof synopsis === 'string'
      ? synopsis.trim()
      : '';

  if (!genreList.length && !synopsisText) {
    return json(
      {
        error:
          'Provide genres or synopsis',
      },
      400
    );
  }

  try {
    // Combine all fields
    const fields = [
      ...genreList,
      ...(synopsisText ? [synopsisText] : []),
    ];

    // Translate
    const translated = await batchTranslate(
      env.TRANSLATION_CACHE,
      env.GEMINI_API_KEY,
      fields,
      targetLang
    );

    // Split back
    const translatedGenres =
      translated.slice(0, genreList.length);

    const translatedSynopsis =
      synopsisText
        ? translated[genreList.length]
        : '';

    return json({
      ok: true,
      targetLang,
      genres: translatedGenres,
      synopsis: translatedSynopsis,
    });
  } catch (error) {
    return json(
      {
        error:
          error?.message ||
          'Translation failed',
      },
      502
    );
  }
}

// ─────────────────────────────────────────────────────────────
// OPTIONS /translate
// ─────────────────────────────────────────────────────────────

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: CORS,
  });
}
