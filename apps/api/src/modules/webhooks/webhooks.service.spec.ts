import { createHmac } from 'crypto';
import { ErrorCode } from '@app/common';
import { WebhooksService } from './webhooks.service';

describe('WebhooksService', () => {
  const providersRepo = {
    getProviderWithSecrets: jest.fn(),
    processPostback: jest.fn(),
  };

  let service: WebhooksService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new WebhooksService(providersRepo as any);
  });

  it('rejects postbacks when vendor signature is invalid', async () => {
    providersRepo.getProviderWithSecrets.mockResolvedValue({
      code: 'cpx',
      is_enabled: true,
      secret_key: 'super-secret',
      ip_allowlist: null,
    });

    await expect(
      service.handleProviderPostback({
        provider: 'cpx',
        txId: 'tx-100',
        userId: 'user-1',
        payoutCoins: 250,
        signature: 'wrong-sig',
        rawPayload: {},
      }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_SIGNATURE });

    expect(providersRepo.processPostback).not.toHaveBeenCalled();
  });

  it('fails closed: a provider with no signing secret never credits (security regression)', async () => {
    providersRepo.getProviderWithSecrets.mockResolvedValue({
      code: 'cpx',
      is_enabled: true,
      secret_key: null,
      ip_allowlist: null,
    });

    await expect(
      service.handleProviderPostback({
        provider: 'cpx',
        txId: 'tx-unsigned',
        userId: 'user-1',
        payoutCoins: 100000,
        signature: '',
        rawPayload: {},
      }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_SIGNATURE });
    expect(providersRepo.processPostback).not.toHaveBeenCalled();
  });

  it('rejects postbacks when provider is disabled', async () => {
    providersRepo.getProviderWithSecrets.mockResolvedValue({
      code: 'cpx',
      is_enabled: false,
      secret_key: 'super-secret',
    });

    await expect(
      service.handleProviderPostback({
        provider: 'cpx',
        txId: 'tx-100',
        userId: 'user-1',
        payoutCoins: 250,
        signature: 'anything',
        rawPayload: {},
      }),
    ).rejects.toMatchObject({ code: ErrorCode.PROVIDER_DISABLED });
  });

  it('processes valid HMAC-SHA256 postback via atomic RPC', async () => {
    providersRepo.getProviderWithSecrets.mockResolvedValue({
      code: 'cpx',
      is_enabled: true,
      secret_key: 'super-secret',
      ip_allowlist: null,
    });
    providersRepo.processPostback.mockResolvedValue({ duplicate: false });

    const validSig = createHmac('sha256', 'super-secret').update('tx-100:user-1:250').digest('hex');

    const res = await service.handleProviderPostback({
      provider: 'cpx',
      txId: 'tx-100',
      userId: 'user-1',
      offerId: 'offer-1',
      payoutCoins: 250,
      signature: validSig,
      rawPayload: { tx_id: 'tx-100' },
    });

    expect(res).toEqual({ duplicate: false });
    expect(providersRepo.processPostback).toHaveBeenCalledWith(
      expect.objectContaining({
        providerCode: 'cpx',
        providerTxId: 'tx-100',
        userId: 'user-1',
        payoutCoins: 250,
        signatureValid: true,
      }),
    );
  });
});
