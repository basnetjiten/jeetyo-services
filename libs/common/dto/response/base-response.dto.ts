import { ApiPropertyOptional } from '@nestjs/swagger';
import { BasePaginationResponse } from './base-pagination.response';

export class BaseResponse {
  @ApiPropertyOptional()
  message?: string;

  @ApiPropertyOptional({ type: BasePaginationResponse })
  pagination?: BasePaginationResponse;
}
