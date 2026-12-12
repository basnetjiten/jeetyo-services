import { randomBytes } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { FieldCryptoService } from '@app/common';
import { AdminPayoutsService } from './admin-payouts.service';
import { csvCell, toCsv } from './payout-csv';

const crypto = new FieldCryptoService({
  get: (k: string) =>
    ({
      KYC_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      KYC_HASH_KEY: randomBytes(32).toString('base64'),
    })[k],
} as unknown as ConfigService);

describe('payout CSV', () => {
  it('quotes commas/quotes/newlines and neutralises spreadsheet formulas', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+977')).toBe("'+977");
    expect(csvCell(null)).toBe('');
    expect(toCsv(['a', 'b'], [[1, 'x']])).toBe('a,b\r\n1,x\r\n');
  });
});

describe('AdminPayoutsService', () => {
  const withdrawalsRepo = {
    createBatch: jest.fn(),
    getBatch: jest.fn(),
    transition: jest.fn(),
    findById: jest.fn(),
    listEvents: jest.fn(),
    markBatchPaid: jest.fn(),
  };
  const fraudRepo = { computeScore: jest.fn(), listFlags: jest.fn(), resolve: jest.fn() };
  let service: AdminPayoutsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AdminPayoutsService(withdrawalsRepo as any, fraudRepo as any, crypto);
  });

  it('createBatch builds a CSV; bank numbers are decrypted only into the file', async () => {
    withdrawalsRepo.createBatch.mockResolvedValue({
      batch: { id: 'b1234567-0000', method: 'bank', created_at: '2026-11-29T10:00:00Z' },
      items: [
        {
          withdrawal_id: 'w1',
          user_email: 'a@x.com',
          method: 'bank',
          account_id: null,
          account_number_encrypted: crypto.encrypt('01234567890123'),
          bank_name: 'Nabil Bank',
          account_name: 'Ram, Thapa',
          amount_npr: 250,
          currency: 'NPR',
          amount: 250,
        },
      ],
    });

    const res = await service.createBatch('admin-1', 'bank');
    expect(withdrawalsRepo.createBatch).toHaveBeenCalledWith({
      method: 'bank',
      actorId: 'admin-1',
      limit: undefined,
    });
    expect(res.filename).toBe('payout-bank-2026-11-29-b1234567.csv');
    expect(res.csv.split('\r\n')[0]).toBe(
      'withdrawal_id,user_email,method,account_id,account_name,bank_name,amount_npr,currency,amount',
    );
    expect(res.csv).toContain('w1,a@x.com,bank,01234567890123,"Ram, Thapa",Nabil Bank,250.00');
  });

  it('getWithdrawal hides the payout snapshot and adds events + live fraud score', async () => {
    withdrawalsRepo.findById.mockResolvedValue({
      id: 'w1',
      user_id: 'u1',
      payout_account_snapshot: { x: 1 },
    });
    withdrawalsRepo.listEvents.mockResolvedValue([{ to_status: 'requested' }]);
    fraudRepo.computeScore.mockResolvedValue({ score: 10 });
    const res = await service.getWithdrawal('w1');
    expect(res).not.toHaveProperty('payout_account_snapshot');
    expect(res).toMatchObject({
      events: [{ to_status: 'requested' }],
      current_fraud: { score: 10 },
    });
  });

  it('transition passes reason / tx_reference / notes to the state machine', async () => {
    await service.transition('admin-1', 'w1', 'mark_paid', { txReference: 'TX1', notes: 'n' });
    expect(withdrawalsRepo.transition).toHaveBeenCalledWith({
      withdrawalId: 'w1',
      action: 'mark_paid',
      actorId: 'admin-1',
      reason: undefined,
      txRef: 'TX1',
      notes: 'n',
    });
  });
});
