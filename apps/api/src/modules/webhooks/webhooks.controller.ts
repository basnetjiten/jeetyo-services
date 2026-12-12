import { All, Controller, Headers, HttpCode, HttpStatus, Param, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Request } from 'express';
import { ErrorCode, Public } from '@app/common';
import { AppException } from '@app/common/exceptions/app.exception';
import { WebhooksService } from './webhooks.service';

@ApiTags('webhooks')
@Public()
@SkipThrottle()
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooksService: WebhooksService) {}

  @All('providers/:provider')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Signature-verified, idempotent offerwall postback webhook (GET/POST)' })
  handleProviderPostback(
    @Param('provider') provider: string,
    @Req() req: Request,
    @Headers('x-signature') xSignature?: string,
  ) {
    const payload = {
      ...(req.query || {}),
      ...(req.body && typeof req.body === 'object' ? req.body : {}),
    };
    const txId = String(payload.tx_id || payload.trans_id || payload.transaction_id || '');
    const userId = String(payload.user_id || payload.sub_id || payload.uid || '');
    const coins = Number(payload.amount_coins ?? payload.amount ?? payload.payout ?? 0);
    const offerId = payload.offer_id ? String(payload.offer_id) : undefined;
    const signature =
      payload.sig || payload.signature || payload.hash
        ? String(payload.sig || payload.signature || payload.hash)
        : undefined;

    return this.webhooksService.handleProviderPostback({
      provider,
      txId,
      userId,
      offerId,
      payoutCoins: Math.trunc(coins),
      signature,
      headerSignature: xSignature,
      ip: req.ip,
      rawPayload: payload,
    });
  }

  @All('ads/admob-ssv')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Google AdMob Server-Side Verification callback (GET/POST)' })
  handleAdmobSsv(@Req() req: Request, @Headers('x-signature') xSignature?: string) {
    const payload = {
      ...(req.query || {}),
      ...(req.body && typeof req.body === 'object' ? req.body : {}),
    };
    const txId = String(payload.transaction_id || '');
    const userId = String(payload.user_id || '');
    const coins = Number(payload.reward_amount || 0);

    if (!payload.signature && !xSignature) {
      throw new AppException(ErrorCode.INVALID_SIGNATURE, 'AdMob SSV signature is required.');
    }

    return this.webhooksService.handleProviderPostback({
      provider: 'admob_ssv',
      txId,
      userId,
      offerId: payload.ad_unit ? String(payload.ad_unit) : undefined,
      payoutCoins: Math.trunc(coins),
      signature: payload.signature ? String(payload.signature) : undefined,
      headerSignature: xSignature,
      ip: req.ip,
      rawPayload: payload,
    });
  }
}
