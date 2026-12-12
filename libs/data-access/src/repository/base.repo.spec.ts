import { SupabaseService } from '@app/supabase';
import { BaseRepo } from './base.repo';
import { Order } from './pagination.enum';

describe('BaseRepo', () => {
  const createMockSupabase = () => {
    const chain: Record<string, jest.Mock> = {};
    chain.select = jest.fn().mockReturnValue(chain);
    chain.insert = jest.fn().mockReturnValue(chain);
    chain.update = jest.fn().mockReturnValue(chain);
    chain.delete = jest.fn().mockReturnValue(chain);
    chain.eq = jest.fn().mockReturnValue(chain);
    chain.is = jest.fn().mockReturnValue(chain);
    chain.neq = jest.fn().mockReturnValue(chain);
    chain.not = jest.fn().mockReturnValue(chain);
    chain.in = jest.fn().mockReturnValue(chain);
    chain.or = jest.fn().mockReturnValue(chain);
    chain.order = jest.fn().mockReturnValue(chain);
    chain.limit = jest.fn().mockReturnValue(chain);
    chain.range = jest.fn();
    chain.maybeSingle = jest.fn();
    chain.single = jest.fn();

    const from = jest.fn().mockReturnValue(chain);
    const supabase = { admin: { from }, callRpc: jest.fn() } as unknown as SupabaseService;
    return { supabase, from, chain };
  };

  it('applies soft-delete filters automatically on findOne when softDelete is enabled', async () => {
    const { supabase, from, chain } = createMockSupabase();
    chain.maybeSingle.mockResolvedValue({ data: { id: 'u-1' }, error: null });

    const repo = new BaseRepo<{ id: string }>(supabase, 'users', { softDelete: true });
    const row = await repo.findById('u-1');

    expect(from).toHaveBeenCalledWith('users');
    expect(chain.eq).toHaveBeenCalledWith('is_deleted', false);
    expect(chain.is).toHaveBeenCalledWith('deleted_at', null);
    expect(chain.eq).toHaveBeenCalledWith('id', 'u-1');
    expect(row).toEqual({ id: 'u-1' });
  });

  it('bypasses soft-delete filters in findByIdIncludingDeleted', async () => {
    const { supabase, chain } = createMockSupabase();
    chain.maybeSingle.mockResolvedValue({ data: { id: 'u-1', is_deleted: true }, error: null });

    const repo = new BaseRepo<{ id: string; is_deleted: boolean }>(supabase, 'users', {
      softDelete: true,
    });
    const row = await repo.findByIdIncludingDeleted('u-1');

    expect(chain.eq).not.toHaveBeenCalledWith('is_deleted', false);
    expect(chain.eq).toHaveBeenCalledWith('id', 'u-1');
    expect(row?.is_deleted).toBe(true);
  });

  it('returns pagination metadata in findWithPaginate', async () => {
    const { supabase, chain } = createMockSupabase();
    chain.range.mockResolvedValue({
      data: [{ id: '1' }, { id: '2' }],
      count: 15,
      error: null,
    });

    const repo = new BaseRepo<{ id: string }>(supabase, 'missions', { softDelete: true });
    const result = await repo.findWithPaginate(
      { is_active: true },
      { skip: 0, limit: 2, orderBy: 'sort_order', order: Order.ASC, searchText: 'daily' },
      '*',
      ['title', 'code'],
    );

    expect(chain.or).toHaveBeenCalledWith('title.ilike."%daily%",code.ilike."%daily%"');
    expect(chain.order).toHaveBeenCalledWith('sort_order', { ascending: true });
    expect(chain.range).toHaveBeenCalledWith(0, 1);
    expect(result).toEqual({
      data: [{ id: '1' }, { id: '2' }],
      pagination: {
        total: 15,
        hasNextPage: true,
      },
    });
  });

  it('marks hasNextPage false when total fits within skip + limit', async () => {
    const { supabase, chain } = createMockSupabase();
    chain.range.mockResolvedValue({ data: [{ id: '3' }], count: 5, error: null });

    const repo = new BaseRepo<{ id: string }>(supabase, 'ledger_entries', { softDelete: false });
    const result = await repo.findWithPaginate({}, { skip: 4, limit: 2 });

    expect(result.pagination).toEqual({ total: 5, hasNextPage: false });
  });
});
