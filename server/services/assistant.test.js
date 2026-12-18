import assert from 'node:assert/strict';
import test from 'node:test';
import { handleAssistantChat } from './assistant.js';
import { DEFAULT_GEMINI_MODEL, transcribeGeminiAudio } from './geminiApi.js';

function fakeSupabase() {
  return {
    from(table) {
      const filters = {};
      return {
        select() { return this; },
        eq(field, value) { filters[field] = value; return this; },
        async maybeSingle() {
          return {
            data: table === 'store_settings' && filters.key === 'products' ? { value: [] } : null,
            error: null,
          };
        },
        async order() { return { data: [], error: null }; },
      };
    },
  };
}

test('assistant uses Gemini function calling and returns the final model response', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousModel = process.env.GEMINI_MODEL;
  const previousFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  delete process.env.GEMINI_MODEL;
  let requestCount = 0;
  globalThis.fetch = async (url, options) => {
    requestCount += 1;
    assert.equal(url, `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`);
    assert.equal(options.headers['x-goog-api-key'], 'test-gemini-key');
    const request = JSON.parse(options.body);
    assert.equal(request.tools[0].functionDeclarations.length, 11);
    assert.equal(request.tools[0].functionDeclarations[0].name, 'get_store_summary');
    assert.equal(request.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);
    if (requestCount === 1) {
      return new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'list_categories', args: {} } }] } }],
      }), { status: 200 });
    }

    assert.equal(request.contents[1].role, 'model');
    assert.equal(request.contents[2].parts[0].functionResponse.name, 'list_categories');
    return new Response(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'لا توجد تصنيفات حالياً.' }] } }],
    }), { status: 200 });
  };

  try {
    const result = await handleAssistantChat({
      supabase: fakeSupabase(),
      actorId: 'owner-id',
      input: { message: 'اعرض التصنيفات' },
    });
    assert.equal(requestCount, 2);
    assert.equal(result.reply, 'لا توجد تصنيفات حالياً.');
    assert.deepEqual(result.pending_actions, []);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
    if (previousModel === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = previousModel;
  }
});

test('missing Gemini key returns a clear Arabic setup error without making a provider request', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousFetch = globalThis.fetch;
  delete process.env.GEMINI_API_KEY;
  globalThis.fetch = async () => { throw new Error('Gemini must not be called without a key.'); };
  try {
    await assert.rejects(
      handleAssistantChat({ supabase: fakeSupabase(), actorId: 'owner-id', input: { message: 'مرحبا' } }),
      (error) => error.status === 503 && error.message.includes('GEMINI_API_KEY') && error.message.includes('.env'),
    );
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test('audio transcription sends base64 audio to the configured Gemini model', async () => {
  const previousFetch = globalThis.fetch;
  let requestPayload;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`);
    assert.equal(options.headers['x-goog-api-key'], 'test-gemini-key');
    requestPayload = JSON.parse(options.body);
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'غيّر سعر المنتج' }] } }],
    }), { status: 200 });
  };
  try {
    const result = await transcribeGeminiAudio({
      apiKey: 'test-gemini-key',
      model: DEFAULT_GEMINI_MODEL,
      audioType: 'audio/webm',
      audioBuffer: Buffer.from('audio bytes'),
    });
    assert.equal(result, 'غيّر سعر المنتج');
    assert.equal(requestPayload.contents[0].parts[1].inlineData.mimeType, 'audio/webm');
    assert.equal(requestPayload.contents[0].parts[1].inlineData.data, Buffer.from('audio bytes').toString('base64'));
    assert.equal(requestPayload.generationConfig.temperature, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
