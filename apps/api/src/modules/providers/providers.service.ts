import { Injectable } from '@nestjs/common';
import { BasePaginationParams } from '@app/common';
import { ProvidersRepository, OfferRecord } from '@app/data-access';
import { OfferSegmentDto, ClickOfferResponseDto } from './dto/offers.dto';

@Injectable()
export class ProvidersService {
  constructor(private readonly providersRepo: ProvidersRepository) {}

  listEnabledProviders() {
    return this.providersRepo.listEnabledProviders();
  }

  async listOffers(
    pageMeta: BasePaginationParams,
    filters: { provider?: string; country?: string; type?: string },
  ) {
    const result = await this.providersRepo.listOffers(
      {
        limit: pageMeta.limit ?? 20,
        skip: pageMeta.skip ?? 0,
        orderBy: pageMeta.orderBy,
        order: pageMeta.order,
        searchText: pageMeta.searchText,
      },
      filters,
    );

    // Transform to response DTO (exclude payout_usd, internal fields)
    const transformedData: OfferSegmentDto[] = result.data.map((offer: OfferRecord) => ({
      id: offer.id,
      title: offer.title,
      description: offer.description,
      type: offer.type as OfferSegmentDto['type'],
      payout_coins: offer.payout_coins,
      icon_url: offer.icon_url,
      categories: offer.categories || [],
      sort_order: offer.sort_order,
    }));

    return {
      data: transformedData,
      pagination: result.pagination,
    };
  }

  async clickOffer(
    userId: string,
    offerId: string,
    ip?: string,
    userAgent?: string,
  ): Promise<ClickOfferResponseDto> {
    const click = await this.providersRepo.recordClick({
      userId,
      offerId,
      providerCode: '', // Will be filled by recordClick via offer lookup
      ip,
      userAgent,
    });

    // Get offer for payout_coins
    const offer = await this.providersRepo.getOfferById(offerId);

    return {
      click_id: click.click_id,
      launch_url: click.tracking_url,
      payout_coins: offer.payout_coins,
    };
  }
}
