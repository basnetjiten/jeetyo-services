import { sanitizeOrderFields, StoreService } from './store.service';

describe('StoreService', () => {
  const storeRepo = {
    listActiveItems: jest.fn(),
    createOrder: jest.fn(),
    listOrders: jest.fn(),
    findOrder: jest.fn(),
  };
  let service: StoreService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new StoreService(storeRepo as any);
  });

  it('places an order via the debit-immediately RPC with sanitized fields and idempotency key', async () => {
    storeRepo.createOrder.mockResolvedValue({
      order: { id: 'o1', status: 'pending' },
      replayed: false,
    });
    await service.createOrder(
      'u1',
      { item_id: 'i1', fields: { player_tag: 123456, 'bad key': 'x', nested: { a: 1 } } as any },
      '  key-1  ',
    );
    expect(storeRepo.createOrder).toHaveBeenCalledWith({
      userId: 'u1',
      itemId: 'i1',
      quantity: 1,
      fields: { player_tag: '123456' },
      idempotencyKey: 'key-1',
    });
  });

  it('sanitizeOrderFields caps keys and value length', () => {
    const many = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, 'v']));
    expect(Object.keys(sanitizeOrderFields(many))).toHaveLength(10);
    expect(sanitizeOrderFields({ a: 'x'.repeat(500) }).a).toHaveLength(200);
  });

  it('scopes order reads to the caller', async () => {
    await service.getMyOrder('u1', 'o1');
    expect(storeRepo.findOrder).toHaveBeenCalledWith('o1', 'u1');
    await service.listMyOrders('u1', {}, 'fulfilled');
    expect(storeRepo.listOrders).toHaveBeenCalledWith(
      { limit: 20, skip: 0 },
      { userId: 'u1', status: 'fulfilled' },
    );
  });
});
