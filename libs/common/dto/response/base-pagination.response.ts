import { ApiProperty } from '@nestjs/swagger';

export class BasePaginationResponse {
  @ApiProperty()
  total!: number;

  @ApiProperty()
  hasNextPage!: boolean;
}
