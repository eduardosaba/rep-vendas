/** @jest-environment node */
import { createHash } from 'node:crypto';
import { POST } from '@/app/api/settings/save/route';
import { createClient } from '@/lib/supabase/server';

jest.mock('@/lib/supabase/server', () => ({ createClient: jest.fn() }));
jest.mock('@/inngest/client', () => ({ inngest: {} }));
jest.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ limit: async () => ({ data: [] }) }) }) }),
  }),
}));

it('saves the edited catalog link and password even when the form includes old values', async () => {
  const oldHash = createHash('sha256').update('anterior').digest('hex');
  let settings = { catalog_slug: 'antigo', price_password_hash: oldHash, name: 'Loja' };
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({ data: settings }),
    upsert: (patch: Partial<typeof settings>) => {
      settings = { ...settings, ...patch };
      return query;
    },
  };
  (createClient as jest.Mock).mockResolvedValue({
    auth: { getUser: async () => ({ data: { user: { id: 'rep' } } }) },
    from: (table: string) => table === 'settings' ? query : {
      upsert: () => ({ select: () => ({ maybeSingle: async () => ({ data: { id: 'rep' } }) }) }),
    },
  });

  const save = (body: Record<string, string>) => POST(new Request('http://localhost/api/settings/save', {
    method: 'POST',
    body: JSON.stringify(body),
  }));
  const response = await save({
    catalog_slug: 'novo', slug: 'antigo', price_password: 'nova', price_password_hash: oldHash,
  });
  expect(response.status).toBe(200);
  const newHash = createHash('sha256').update('nova').digest('hex');
  expect(settings).toMatchObject({ catalog_slug: 'novo', price_password_hash: newHash });

  expect((await save({ save_scope: 'tab', name: 'Outro nome' })).status).toBe(200);
  expect(settings).toMatchObject({ catalog_slug: 'novo', price_password_hash: newHash });
});
