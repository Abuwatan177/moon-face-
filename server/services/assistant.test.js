import assert from 'node:assert/strict';
import test from 'node:test';
import { handleAssistantChat } from './assistant.js';
import { DEFAULT_GEMINI_MODEL, requestGemini, transcribeGeminiAudio } from './geminiApi.js';
import { assistantToolDefinitions, clearAssistantContextCache, getAssistantContext, withAssistantDbTimeout } from './assistantTools.js';

function fakeSupabase(catalog = []) {
  return {
    from(table) {
      const filters = {};
      return {
        select() { return this; },
        eq(field, value) { filters[field] = value; return this; },
        abortSignal() { return this; },
        async maybeSingle() {
          if (table === 'store_settings' && filters.key === 'products') return { data: { value: catalog }, error: null };
          if (table === 'store_settings' && filters.key === 'site_content') return { data: { value: {} }, error: null };
          return { data: null, error: null };
        },
        async order() { return { data: [], error: null }; },
      };
    },
  };
}

function fakeBatchSupabase(catalog) {
  const pending = [];
  return {
    pending,
    from(table) {
      const filters = {};
      let inserted;
      const query = {
        select() { return this; },
        eq(field, value) { filters[field] = value; return this; },
        is() { return this; },
        gt() { return this; },
        order() { return this; },
        delete() { return this; },
        lt() { return this; },
        insert(value) { inserted = value; return this; },
        abortSignal() { return this; },
        async maybeSingle() {
          if (table === 'store_settings' && filters.key === 'products') return { data: { value: catalog }, error: null };
          if (table === 'store_settings' && filters.key === 'site_content') return { data: { value: {} }, error: null };
          return { data: null, error: null };
        },
        async single() {
          const row = {
            ...inserted,
            id: `12edc105-e218-4f2a-8903-57d58f42dd${String(pending.length + 1).padStart(2, '0')}`,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            created_at: new Date(Date.now() + pending.length).toISOString(),
          };
          pending.push(row);
          return { data: row, error: null };
        },
        then(resolve, reject) {
          const data = table === 'assistant_pending_actions'
            ? pending.filter((action) => action.actor_id === filters.actor_id && action.batch_id === filters.batch_id)
            : [];
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        },
      };
      return query;
    },
  };
}

test('assistant sends tool results back to Gemini before producing a natural reply', async () => {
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
    assert.equal(request.tools[0].functionDeclarations.length, assistantToolDefinitions.length);
    assert.equal(request.tools[0].functionDeclarations[0].name, 'get_store_summary');
    assert.equal(request.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);
    const inspectSchema = (schema) => {
      if (!schema || typeof schema !== 'object') return;
      assert.equal('additionalProperties' in schema, false);
      assert.equal('anyOf' in schema, false);
      if (schema.type === 'object') assert.ok(Object.keys(schema.properties || {}).length > 0);
      if (schema.properties) Object.values(schema.properties).forEach(inspectSchema);
      if (schema.items) inspectSchema(schema.items);
    };
    request.tools[0].functionDeclarations.forEach(({ parameters }) => {
      if (parameters) inspectSchema(parameters);
    });
    const declaredNames = request.tools[0].functionDeclarations.map(({ name }) => name);
    for (const requiredTool of [
      'create_category', 'rename_category', 'delete_category', 'list_orders', 'update_order_status', 'update_order_details',
      'get_admin_activity', 'moderate_product_comment', 'delete_product_comment', 'update_store_content',
      'update_loyalty_config', 'update_wheel_config', 'prepare_store_notification',
    ]) assert.ok(declaredNames.includes(requiredTool), `Missing tool declaration: ${requiredTool}`);
    assert.equal('parameters' in request.tools[0].functionDeclarations.find(({ name }) => name === 'list_categories'), false);
    assert.equal('parameters' in request.tools[0].functionDeclarations.find(({ name }) => name === 'undo_last_change'), false);
    const sizeAvailability = request.tools[0].functionDeclarations
      .find(({ name }) => name === 'create_product_draft')
      .parameters.properties.colors.items.properties.sizeAvailability;
    assert.equal(sizeAvailability.type, 'array');
    assert.equal(request.tools[0].functionDeclarations.find(({ name }) => name === 'update_store_content').parameters.properties.value.type, 'string');
    const searchTool = request.tools[0].functionDeclarations.find(({ name }) => name === 'search_products');
    assert.equal(searchTool.parameters.required, undefined);
    assert.equal(request.tools[0].functionDeclarations.find(({ name }) => name === 'list_products').name, 'list_products');
    assert.equal(request.generationConfig.maxOutputTokens, 4096);
    assert.equal(request.generationConfig.thinkingConfig, undefined);
    if (requestCount === 2) {
      assert.deepEqual(request.contents.at(-1), {
        role: 'user',
        parts: [{ functionResponse: { name: 'list_categories', response: { result: [] } } }],
      });
      return new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'ما في تصنيفات مضافة حالياً.' }] } }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'list_categories', args: {} } }] } }],
    }), { status: 200 });
  };

  try {
    const result = await handleAssistantChat({
      supabase: fakeSupabase(),
      actorId: 'owner-id',
      input: { message: 'اعرض التصنيفات' },
    });
    assert.equal(requestCount, 2);
    assert.equal(result.reply, 'ما في تصنيفات مضافة حالياً.');
    assert.deepEqual(result.pending_actions, []);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
    if (previousModel === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = previousModel;
  }
});

test('multiple Gemini tool calls become one staged pending-actions response', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousModel = process.env.GEMINI_MODEL;
  const previousFetch = globalThis.fetch;
  const batchId = 'f46b10a0-5034-47a2-9802-445b08a08e18';
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  delete process.env.GEMINI_MODEL;
  let requestCount = 0;
  globalThis.fetch = async (_url, options) => {
    requestCount += 1;
    const request = JSON.parse(options.body);
    assert.equal(request.generationConfig.maxOutputTokens, 4096);
    if (requestCount === 2) {
      assert.equal(request.contents.at(-1).parts.length, 2);
      return new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'حضّرت معاينتين لتعديل السعرين.' }] } }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      candidates: [{
        content: {
          role: 'model',
          parts: [
            { functionCall: { name: 'update_product', args: { product_id: 8, price: 25 } } },
            { functionCall: { name: 'update_product', args: { product_id: 9, price: 35 } } },
          ],
        },
      }],
    }), { status: 200 });
  };
  const supabase = fakeBatchSupabase([
    { id: 8, name: 'منتج أول', nameAr: 'منتج أول', category: 'حجاب', price: 20, status: 'published' },
    { id: 9, name: 'منتج ثانٍ', nameAr: 'منتج ثانٍ', category: 'حجاب', price: 30, status: 'published' },
  ]);
  try {
    const result = await handleAssistantChat({
      supabase,
      actorId: 'owner-id',
      input: { message: 'عدّل سعر المنتجين', attachedUrls: [], batchId },
    });
    assert.equal(requestCount, 2);
    assert.equal(result.reply, 'حضّرت معاينتين لتعديل السعرين.');
    assert.equal(result.pending_actions.length, 2);
    assert.equal(result.pending_action, undefined);
    assert.equal(supabase.pending[1].payload.expectedState[0].price, 25);
    assert.equal(supabase.pending[1].payload.nextState[1].price, 35);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
    if (previousModel === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = previousModel;
  }
});

test('full conversation, current prompt, media URLs, and inline images reach Gemini', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  const message = `تعديل كبير\n${'وصف المنتج '.repeat(700)}`;
  const attachedUrls = Array.from({ length: 15 }, (_, index) => `${index === 0 ? 'http' : 'https'}://cdn.example.com/${index}.webp?signature=${'a'.repeat(1200)}`);
  const history = Array.from({ length: 10 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'model',
    text: `history-${index}`,
    images: index === 0 ? [{ mimeType: 'image/png', data: 'aW1hZ2U=' }] : [],
  }));
  const attachedImages = [{ mimeType: 'image/webp', data: 'Y3VycmVudA==' }];
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    assert.equal(request.contents.length, 11);
    assert.deepEqual(request.contents.slice(0, 10).map((item) => item.parts[0].text), Array.from({ length: 10 }, (_, index) => `history-${index}`));
    assert.deepEqual(request.contents[0].parts[1].inlineData, { mimeType: 'image/png', data: 'aW1hZ2U=' });
    const currentText = request.contents[10].parts[0].text;
    assert.ok(currentText.startsWith(message));
    for (const url of attachedUrls) assert.ok(currentText.includes(url));
    assert.deepEqual(request.contents[10].parts[1].inlineData, { mimeType: 'image/webp', data: 'Y3VycmVudA==' });
    return new Response(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'تمت مراجعة الطلب.' }] } }],
    }), { status: 200 });
  };
  try {
    const result = await handleAssistantChat({
      supabase: fakeSupabase(),
      actorId: 'owner-id',
      input: { message, attachedUrls, history, attachedImages },
    });
    assert.equal(result.reply, 'تمت مراجعة الطلب.');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test('assistant rejects unsafe or credential-bearing external URLs', async () => {
  for (const attachedUrl of ['javascript:alert(1)', 'http://user:password@example.com/image.png']) {
    await assert.rejects(
      handleAssistantChat({
        supabase: fakeSupabase(),
        actorId: 'owner-id',
        input: { message: 'استخدم هذا الرابط', attachedUrls: [attachedUrl] },
      }),
      (error) => error.status === 400,
    );
  }
});

test('natural Arabic requests always reach Gemini and execute its selected tools', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousModel = process.env.GEMINI_MODEL;
  const previousFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  delete process.env.GEMINI_MODEL;
  clearAssistantContextCache();
  const scenarios = [
    {
      message: 'غير سعرهم ل ٦٠',
      history: [{ role: 'user', text: 'المنتج رقم 8' }, { role: 'model', text: 'سأعمل على المنتج رقم 8.' }],
      functionCall: { name: 'update_product', args: { product_id: 8, price: 60 } },
    },
    {
      message: 'اعطيني كل المنتجات',
      functionCall: { name: 'list_products', args: {} },
    },
    {
      message: 'كم عندي منتجات وأسعارهم',
      functionCall: { name: 'list_products', args: {} },
    },
  ];
  const catalog = [
    { id: 8, name: 'حجاب وردي', category: 'حجاب', price: 20, stock: 3, status: 'published', image: 'https://cdn.example.com/hijab.webp' },
    { id: 9, name: 'فستان سهرة', category: 'فساتين', price: 75, stock: 1, status: 'draft', image: 'https://cdn.example.com/dress.webp' },
  ];
  let requestCount = 0;
  globalThis.fetch = async (_url, options) => {
    requestCount += 1;
    const request = JSON.parse(options.body);
    assert.equal(request.tools[0].functionDeclarations.length, assistantToolDefinitions.length);
    const requestText = request.contents.flatMap((item) => item.parts)
      .map((part) => part.text || '').join('\n');
    const scenario = scenarios.find(({ message }) => requestText.includes(message));
    assert.ok(scenario, 'Gemini should receive the unmodified current user message.');
    if (requestCount === 1 && scenario.message === 'غير سعرهم ل ٦٠') {
      assert.deepEqual(request.contents.slice(-3).map((item) => item.parts[0].text), [
        'المنتج رقم 8',
        'سأعمل على المنتج رقم 8.',
        scenario.message,
      ]);
    }
    if (requestCount % 2 === 0) {
      return new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'راجعت المنتجات المطلوبة.' }] } }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ functionCall: scenario.functionCall }] } }],
    }), { status: 200 });
  };
  try {
    for (const scenario of scenarios) {
      const supabase = fakeBatchSupabase(catalog);
      const result = await handleAssistantChat({
        supabase,
        actorId: 'owner-id',
        input: { message: scenario.message, history: scenario.history },
      });
      assert.equal(requestCount, (scenarios.indexOf(scenario) + 1) * 2);
      if (scenario.functionCall.name === 'update_product') {
        assert.equal(result.pending_actions.length, 1);
        assert.equal(result.pending_actions[0].preview.after.price, 60);
      } else {
        assert.equal(result.reply, 'راجعت المنتجات المطلوبة.');
        assert.ok(result.images.some(({ url }) => url === 'https://cdn.example.com/hijab.webp'));
      }
    }
  } finally {
    globalThis.fetch = previousFetch;
    clearAssistantContextCache();
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
    if (previousModel === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = previousModel;
  }
});

test('Gemini can inspect a product and prepare an inferred edit in the same turn', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  clearAssistantContextCache();
  let requestCount = 0;
  globalThis.fetch = async (_url, options) => {
    requestCount += 1;
    const request = JSON.parse(options.body);
    if (requestCount === 1) {
      assert.match(request.contents.at(-1).parts[0].text, /ارفع سعر الحجاب الوردي/);
      return new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'list_products', args: {} } }] } }],
      }), { status: 200 });
    }
    if (requestCount === 2) {
      const readResult = request.contents.at(-1).parts[0].functionResponse.response.result;
      assert.equal(readResult[0].image, 'https://cdn.example.com/hijab.webp');
      return new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'update_product', args: { product_id: 8, price: 60 } } }] } }],
      }), { status: 200 });
    }
    const actionResult = request.contents.at(-1).parts[0].functionResponse.response.result;
    assert.equal(actionResult.pending_action.preview.after.price, 60);
    return new Response(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'حضّرت معاينة رفع السعر إلى ٦٠ شيكلاً.' }] } }],
    }), { status: 200 });
  };
  const supabase = fakeBatchSupabase([{
    id: 8,
    name: 'حجاب وردي',
    category: 'حجاب',
    price: 20,
    stock: 3,
    status: 'published',
    image: 'https://cdn.example.com/hijab.webp',
  }]);
  try {
    const result = await handleAssistantChat({
      supabase,
      actorId: 'owner-id',
      input: { message: 'ارفع سعر الحجاب الوردي إلى ٦٠ شيكلاً' },
    });
    assert.equal(requestCount, 3);
    assert.equal(result.pending_actions.length, 1);
    assert.equal(result.pending_actions[0].preview.after.price, 60);
    assert.equal(result.reply, 'حضّرت معاينة رفع السعر إلى ٦٠ شيكلاً.');
  } finally {
    globalThis.fetch = previousFetch;
    clearAssistantContextCache();
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test('undo messages reach Gemini and return a confirmation preview', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  let requestCount = 0;
  globalThis.fetch = async (_url, options) => {
    requestCount += 1;
    const request = JSON.parse(options.body);
    if (requestCount === 1) assert.equal(request.contents.at(-1).parts[0].text, 'تراجع عن آخر تعديل');
    if (requestCount > 1) {
      return new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'جهزت معاينة التراجع، ولن يُطبّق قبل التأكيد.' }] } }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'undo_last_change', args: {} } }] } }],
    }), { status: 200 });
  };
  const supabase = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        is() { return this; },
        neq() { return this; },
        order() { return this; },
        limit() { return this; },
        delete() { return this; },
        lt() { return Promise.resolve({ error: null }); },
        insert() { return this; },
        abortSignal() { return this; },
        async maybeSingle() {
          return table === 'change_logs'
            ? { data: { id: 7, action_type: 'update_product', target_table: 'store_settings', target_id: 'products', previous_state: [], new_state: [], created_at: new Date().toISOString() }, error: null }
            : { data: null, error: null };
        },
        async single() {
          return { data: { id: '12edc105-e218-4f2a-8903-57d58f42dd1b', expires_at: new Date(Date.now() + 60_000).toISOString() }, error: null };
        },
      };
    },
  };
  try {
    const result = await handleAssistantChat({
      supabase,
      actorId: 'owner-id',
      input: { message: 'تراجع عن آخر تعديل' },
    });
    assert.equal(requestCount, 2);
    assert.equal(result.pending_actions.length, 1);
    assert.equal(result.pending_actions[0].type, 'undo_last_change');
    assert.match(result.reply, /لن يُطبّق قبل التأكيد/);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test('Gemini retries transient failures and falls back to the configured backup model', async () => {
  const previousFetch = globalThis.fetch;
  let fallbackCalls = 0;
  globalThis.fetch = async (url) => {
    if (url.includes('primary-model')) {
      return new Response(JSON.stringify({ error: { message: 'model not found' } }), { status: 404 });
    }
    fallbackCalls += 1;
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'fallback response' }] } }],
    }), { status: 200 });
  };
  try {
    const fallbackResult = await requestGemini({
      apiKey: 'key',
      model: 'primary-model',
      fallbackModel: 'backup-model',
      timeoutMs: 100,
      payload: {},
    });
    assert.equal(fallbackResult.candidates[0].content.parts[0].text, 'fallback response');
    assert.equal(fallbackCalls, 1);

    globalThis.fetch = async () => new Response(JSON.stringify({
      error: { message: 'API key not valid. Please pass a valid API key.' },
    }), { status: 400 });
    await assert.rejects(
      requestGemini({ apiKey: 'invalid-key', model: DEFAULT_GEMINI_MODEL, fallbackModel: 'backup-model', timeoutMs: 100, payload: {} }),
      (error) => error.status === 503 && error.message.includes('GEMINI_API_KEY'),
    );

    let attempts = 0;
    globalThis.fetch = async () => {
      attempts += 1;
      if (attempts < 3) return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'retried' }] } }] }), { status: 200 });
    };
    const retryResult = await requestGemini({
      apiKey: 'key',
      model: 'primary-model',
      fallbackModel: 'backup-model',
      timeoutMs: 100,
      payload: {},
    });
    assert.equal(attempts, 3);
    assert.equal(retryResult.candidates[0].content.parts[0].text, 'retried');

    let timeoutAttempts = 0;
    globalThis.fetch = (url, options) => {
      if (url.includes('backup-model')) {
        return Promise.resolve(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'fallback after timeout' }] } }] }), { status: 200 }));
      }
      timeoutAttempts += 1;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), { once: true });
      });
    };
    const timeoutResult = await requestGemini({
      apiKey: 'key',
      model: 'primary-model',
      fallbackModel: 'backup-model',
      timeoutMs: 1,
      payload: {},
    });
    assert.equal(timeoutAttempts, 3);
    assert.equal(timeoutResult.candidates[0].content.parts[0].text, 'fallback after timeout');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('Gemini schema errors retain provider details and do not retry an identical fallback request', async () => {
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      error: { message: 'Invalid JSON payload: parameters.properties.value.properties must contain at least one entry.' },
    }), { status: 400 });
  };
  try {
    await assert.rejects(
      requestGemini({
        apiKey: 'secret-test-key',
        model: DEFAULT_GEMINI_MODEL,
        fallbackModel: 'backup-model',
        timeoutMs: 100,
        payload: {},
      }),
      (error) => error.status === 502
        && error.code === 'GEMINI_BAD_REQUEST'
        && error.providerStatus === 400
        && error.debugDetails.includes('properties must contain at least one entry'),
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('exhausted primary and fallback failures report both upstream causes', async () => {
  const previousFetch = globalThis.fetch;
  const requestedModels = [];
  globalThis.fetch = async (url) => {
    requestedModels.push(url.includes('backup-model') ? 'backup-model' : 'primary-model');
    return new Response(JSON.stringify({
      error: { message: requestedModels.at(-1) === 'backup-model' ? 'fallback unavailable' : 'primary overloaded' },
    }), { status: 503 });
  };
  try {
    await assert.rejects(
      requestGemini({
        apiKey: 'key',
        model: 'primary-model',
        fallbackModel: 'backup-model',
        timeoutMs: 100,
        payload: {},
      }),
      (error) => error.status === 503
        && error.code === 'GEMINI_UPSTREAM_FAILURE'
        && error.debugDetails.includes('primary overloaded')
        && error.debugDetails.includes('fallback unavailable'),
    );
    assert.deepEqual(requestedModels, ['primary-model', 'primary-model', 'primary-model', 'backup-model']);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('database calls are bounded and fail with a timeout response', async () => {
  await assert.rejects(
    withAssistantDbTimeout(new Promise(() => {}), 2),
    (error) => error.status === 504 && error.message.includes('قاعدة البيانات'),
  );
});

test('assistant context caches categories for 60 seconds but continues reading live settings', async () => {
  clearAssistantContextCache();
  const originalNow = Date.now;
  let catalogReads = 0;
  let settingsReads = 0;
  const supabase = {
    from(table) {
      let key;
      return {
        select() { return this; },
        eq(field, value) { if (field === 'key') key = value; return this; },
        abortSignal() { return this; },
        async maybeSingle() {
          if (table === 'store_settings' && key === 'products') {
            catalogReads += 1;
            return { data: { value: [{ category: 'تصنيف واحد' }] }, error: null };
          }
          return { data: { value: {} }, error: null };
        },
        async order() {
          settingsReads += 1;
          return { data: [], error: null };
        },
      };
    },
  };
  try {
    const first = await getAssistantContext(supabase);
    const second = await getAssistantContext(supabase);
    assert.deepEqual(first.categories, [{ id: 'تصنيف واحد', name: 'تصنيف واحد' }]);
    assert.deepEqual(second.categories, first.categories);
    assert.equal(catalogReads, 1);
    assert.equal(settingsReads, 2);

    Date.now = () => originalNow() + 60_001;
    await getAssistantContext(supabase);
    assert.equal(catalogReads, 2);
  } finally {
    Date.now = originalNow;
    clearAssistantContextCache();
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
