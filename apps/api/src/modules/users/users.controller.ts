import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { AuthenticatedUser, CurrentUser, Public } from '@app/common';
import { UsersService } from './users.service';

export class UpdateProfileDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  full_name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @ApiPropertyOptional({ enum: ['en', 'ne'] })
  @IsOptional()
  @IsIn(['en', 'ne'])
  locale?: 'en' | 'ne';

  @ApiPropertyOptional({ enum: ['NPR', 'USD', 'INR'] })
  @IsOptional()
  @IsIn(['NPR', 'USD', 'INR'])
  payout_currency?: 'NPR' | 'USD' | 'INR';
}

export class UpdatePayoutCurrencyDto {
  @ApiProperty({
    enum: ['NPR', 'USD', 'INR'],
    description: 'NPR → eSewa/Khalti/bank, USD → PayPal, INR → UPI',
  })
  @IsIn(['NPR', 'USD', 'INR'])
  payout_currency!: 'NPR' | 'USD' | 'INR';
}

export class UpdateLocaleDto {
  @IsIn(['en', 'ne'])
  locale!: 'en' | 'ne';
}

@ApiTags('users')
@Controller('v1')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({ summary: 'Get authenticated user profile' })
  getMe(@CurrentUser() user: AuthenticatedUser) {
    return this.usersService.getMe(user.id);
  }

  @ApiBearerAuth()
  @Patch('me')
  @ApiOperation({ summary: 'Update profile fields' })
  updateMe(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpdateProfileDto) {
    return this.usersService.updateMe(user.id, dto);
  }

  @ApiBearerAuth()
  @Post('me/locale')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update preferred locale (en | ne)' })
  setLocale(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpdateLocaleDto) {
    return this.usersService.setLocale(user.id, dto.locale);
  }

  @ApiBearerAuth()
  @Post('me/payout-currency')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Set the payout currency (NPR | USD | INR) used for display and withdrawals' })
  setPayoutCurrency(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpdatePayoutCurrencyDto) {
    return this.usersService.setPayoutCurrency(user.id, dto.payout_currency);
  }

  @ApiBearerAuth()
  @Post('me/delete-request')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Schedule account for soft deletion' })
  requestDeletion(@CurrentUser() user: AuthenticatedUser) {
    return this.usersService.requestDeletion(user.id);
  }

  @ApiBearerAuth()
  @Post('me/delete-cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel pending account deletion' })
  cancelDeletion(@CurrentUser() user: AuthenticatedUser) {
    return this.usersService.cancelDeletion(user.id);
  }

  @Public()
  @Get('config')
  @ApiOperation({ summary: 'Get public economy rules, coin rate, and client configuration' })
  getPublicConfig() {
    return this.usersService.getPublicConfig();
  }
}
