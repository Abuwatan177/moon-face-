import assert from 'node:assert/strict';
import test from 'node:test';
import { executeAssistantTool } from './assistantTools.js';

function fakeSupabase(catalog) {
  const pending = [];
  let liveWrites = 0;
  return {
    pending,
    get liveWrites() { return liveWrites; },
    from(table) {
      const query = {
        key: null,
        inserted: null,
        select() { return this; },
        delete() { return this; },
        eq(key, value) { if (key === 'key') this.key = value; return this; },
        lt: async () => ({ error: null }),
        maybeSingle: async function () { return { data: table === 'store_settings' && this.key === 'products' ? { value: catalog } : null, error: null }; },
        insert(value) { this.inserted = value; if (table !== 'assistant_pending_actions') liveWrites += 1; return this; },
        single: async function () {
          pending.push(this.inserted);
          return { data: { id: '12edc105-e218-4f2a-8903-57d58f42dd1b', expires_at: new Date(Date.now() + 60_000).toISOString() }, error: null };
        },
      };
      return query;
    },
  };
}

test('create product draft returns a preview without mutating the live catalog', async () => {
  const catalog = [{ id: 1, name: 'حجاب', category: 'حجاب', price: 20, status: 'published' }];
  const original = structuredClone(catalog);
  const supabase = fakeSupabase(catalog);
  const result = await executeAssistantTool('create_product_draft', {
    name: 'منتج تجريبي',
    price: 35,
    description: 'وصف',
    category_id: 'حجاب',
    stock: 4,
    image_urls: ['https://cdn.example.com/image.webp'],
  }, { supabase, actorId: 'owner-id' });

  assert.equal(result.pending_action.preview.product.status, 'draft');
  assert.equal(supabase.pending.length, 1);
  assert.equal(supabase.pending[0].action_type, 'create_product_draft');
  assert.equal(supabase.liveWrites, 0);
  assert.deepEqual(catalog, original);
});

test('write tool rejects invalid input before touching storage', async () => {
  const supabase = fakeSupabase([]);
  await assert.rejects(
    executeAssistantTool('update_site_setting', { key: 'arbitrary', value: {} }, { supabase, actorId: 'owner-id' }),
    (error) => error.status === 400,
  );
  assert.equal(supabase.pending.length, 0);
  assert.equal(supabase.liveWrites, 0);
});

test('product updates return a before/after preview and defer mutation', async () => {
  const catalog = [{ id: 8, name: 'منتج', nameAr: 'منتج', category: 'حجاب', price: 20, status: 'published' }];
  const original = structuredClone(catalog);
  const supabase = fakeSupabase(catalog);
  const result = await executeAssistantTool('update_product', { product_id: 8, price: 25 }, { supabase, actorId: 'owner-id' });

  assert.equal(result.pending_action.preview.before.price, 20);
  assert.equal(result.pending_action.preview.after.price, 25);
  assert.equal(supabase.pending.length, 1);
  assert.equal(supabase.liveWrites, 0);
  assert.deepEqual(catalog, original);
});
