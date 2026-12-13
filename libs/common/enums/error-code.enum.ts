import { HttpStatus } from '@nestjs/common';

export enum ErrorCode {
  AUTH_INVALID_CREDENTIALS = 'AUTH_INVALID_CREDENTIALS',
  AUTH_TOKEN_EXPIRED = 'AUTH_TOKEN_EXPIRED',
  AUTH_EMAIL_UNVERIFIED = 'AUTH_EMAIL_UNVERIFIED',
  ACCOUNT_SUSPENDED = 'ACCOUNT_SUSPENDED',
  ACCOUNT_BANNED = 'ACCOUNT_BANNED',
  ACCOUNT_PENDING_DELETION = 'ACCOUNT_PENDING_DELETION',
  ACCOUNT_NOT_ACTIVE = 'ACCOUNT_NOT_ACTIVE',
  INSUFFICIENT_BALANCE = 'INSUFFICIENT_BALANCE',
  INVALID_AMOUNT = 'INVALID_AMOUNT',
  ALREADY_CLAIMED = 'ALREADY_CLAIMED',
  RATE_LIMITED = 'RATE_LIMITED',
  DAILY_CAP_REACHED = 'DAILY_CAP_REACHED',
  GAME_COOLDOWN_ACTIVE = 'GAME_COOLDOWN_ACTIVE',
  INVALID_STATE_TRANSITION = 'INVALID_STATE_TRANSITION',
  DUPLICATE_TX = 'DUPLICATE_TX',
  IDEMPOTENCY_KEY_REUSED = 'IDEMPOTENCY_KEY_REUSED',
  INVALID_SIGNATURE = 'INVALID_SIGNATURE',
  KYC_REQUIRED = 'KYC_REQUIRED',
  KYC_PENDING = 'KYC_PENDING',
  KYC_REJECTED = 'KYC_REJECTED',
  FRAUD_FLAGGED = 'FRAUD_FLAGGED',
  DUPLICATE_DEVICE = 'DUPLICATE_DEVICE',
  DUPLICATE_ACCOUNT = 'DUPLICATE_ACCOUNT',
  PROVIDER_DISABLED = 'PROVIDER_DISABLED',
  OFFER_UNAVAILABLE = 'OFFER_UNAVAILABLE',
  NOT_FOUND = 'NOT_FOUND',
  FORBIDDEN = 'FORBIDDEN',
  VALIDATION_ERROR = 'VALIDATION_ERROR',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
  MISSION_EXPIRED = 'MISSION_EXPIRED',
  NOT_STARTED = 'NOT_STARTED',
  NOT_COMPLETED = 'NOT_COMPLETED',
  INVALID_INCREMENT = 'INVALID_INCREMENT',
  INVALID_WEIGHT_CONFIG = 'INVALID_WEIGHT_CONFIG',
  INVALID_REFERRAL_CODE = 'INVALID_REFERRAL_CODE',
  SELF_REFERRAL = 'SELF_REFERRAL',
  ALREADY_REFERRED = 'ALREADY_REFERRED',
  REFERRALS_DISABLED = 'REFERRALS_DISABLED',
  WITHDRAWAL_IN_PROGRESS = 'WITHDRAWAL_IN_PROGRESS',
  OTP_INVALID = 'OTP_INVALID',
  OTP_EXPIRED = 'OTP_EXPIRED',
  PHONE_IN_USE = 'PHONE_IN_USE',
}

export interface ErrorCatalogEntry {
  status: HttpStatus;
  message: string;
  messageNe: string;
}

export const ERROR_CATALOG: Record<ErrorCode, ErrorCatalogEntry> = {
  [ErrorCode.AUTH_INVALID_CREDENTIALS]: {
    status: HttpStatus.UNAUTHORIZED,
    message: 'Invalid email, password, or authentication token.',
    messageNe: 'अमान्य इमेल, पासवर्ड वा प्रमाणीकरण टोकन।',
  },
  [ErrorCode.AUTH_TOKEN_EXPIRED]: {
    status: HttpStatus.UNAUTHORIZED,
    message: 'Your session has expired. Please sign in again.',
    messageNe: 'तपाईंको सत्र समाप्त भयो। कृपया पुन: लगइन गर्नुहोस्।',
  },
  [ErrorCode.AUTH_EMAIL_UNVERIFIED]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Please verify your email address to continue.',
    messageNe: 'जारी राख्न कृपया आफ्नो इमेल प्रमाणित गर्नुहोस्।',
  },
  [ErrorCode.ACCOUNT_SUSPENDED]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Your account is temporarily suspended.',
    messageNe: 'तपाईंको खाता अस्थायी रूपमा निलम्बन गरिएको छ।',
  },
  [ErrorCode.ACCOUNT_BANNED]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Your account has been permanently banned.',
    messageNe: 'तपाईंको खाता स्थायी रूपमा प्रतिबन्धित गरिएको छ।',
  },
  [ErrorCode.ACCOUNT_PENDING_DELETION]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Your account is scheduled for deletion. Cancel deletion to continue.',
    messageNe: 'तपाईंको खाता मेटाउनको लागि तय गरिएको छ।',
  },
  [ErrorCode.INSUFFICIENT_BALANCE]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Not enough coins available for this operation.',
    messageNe: 'यस कार्यको लागि पर्याप्त सिक्का छैन।',
  },
  [ErrorCode.INVALID_AMOUNT]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The specified coin amount is invalid or below minimum.',
    messageNe: 'सिक्का रकम अमान्य छ वा न्यूनतम भन्दा कम छ।',
  },
  [ErrorCode.ALREADY_CLAIMED]: {
    status: HttpStatus.CONFLICT,
    message: 'This reward has already been claimed for the current period.',
    messageNe: 'यो पुरस्कार पहिले नै दाबी गरिसकिएको छ।',
  },
  [ErrorCode.RATE_LIMITED]: {
    status: HttpStatus.TOO_MANY_REQUESTS,
    message: 'Too many requests. Please wait a moment and try again.',
    messageNe: 'धेरै अनुरोधहरू पठाइयो। कृपया एकछिन पछि पुन: प्रयास गर्नुहोस्।',
  },
  [ErrorCode.DAILY_CAP_REACHED]: {
    status: HttpStatus.TOO_MANY_REQUESTS,
    message: 'Daily limit reached. Come back tomorrow (NPT).',
    messageNe: 'दैनिक सीमा पूरा भयो। भोलि फेरि प्रयास गर्नुहोस्।',
  },
  [ErrorCode.GAME_COOLDOWN_ACTIVE]: {
    status: HttpStatus.TOO_MANY_REQUESTS,
    message: 'Your next game play is not ready yet. Wait for the remaining time.',
    messageNe: 'अर्को खेल्ने समय भएको छैन। कृपया बाँकी समय पर्खनुहोस्।',
  },
  [ErrorCode.INVALID_STATE_TRANSITION]: {
    status: HttpStatus.CONFLICT,
    message: 'This action is not valid for the current item state.',
    messageNe: 'वर्तमान अवस्थामा यो कार्य मान्य छैन।',
  },
  [ErrorCode.DUPLICATE_TX]: {
    status: HttpStatus.CONFLICT,
    message: 'Duplicate transaction detected.',
    messageNe: 'दोहोरिएको कारोबार फेला पर्‍यो।',
  },
  [ErrorCode.IDEMPOTENCY_KEY_REUSED]: {
    status: HttpStatus.CONFLICT,
    message: 'Idempotency key was reused with a different request payload.',
    messageNe: 'Idempotency-Key फरक विवरणसँग पुन: प्रयोग गरियो।',
  },
  [ErrorCode.INVALID_SIGNATURE]: {
    status: HttpStatus.UNAUTHORIZED,
    message: 'Webhook signature verification failed.',
    messageNe: 'वेबहुक हस्ताक्षर प्रमाणीकरण असफल भयो।',
  },
  [ErrorCode.KYC_REQUIRED]: {
    status: HttpStatus.FORBIDDEN,
    message: 'KYC verification is required before withdrawing.',
    messageNe: 'निकासी गर्नुअघि केवाईसी प्रमाणीकरण आवश्यक छ।',
  },
  [ErrorCode.KYC_PENDING]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Your KYC submission is still under review.',
    messageNe: 'तपाईंको केवाईसी समीक्षाधीन छ।',
  },
  [ErrorCode.KYC_REJECTED]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Your KYC was rejected. Please submit updated documents.',
    messageNe: 'तपाईंको केवाईसी अस्वीकृत भयो। कृपया पुन: पेश गर्नुहोस्।',
  },
  [ErrorCode.FRAUD_FLAGGED]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Action blocked by automated risk controls.',
    messageNe: 'सुरक्षा जाँचका कारण यो कार्य रोकिएको छ।',
  },
  [ErrorCode.DUPLICATE_DEVICE]: {
    status: HttpStatus.FORBIDDEN,
    message: 'This device is already linked to another account.',
    messageNe: 'यो डिभाइस पहिले नै अर्को खातामा जोडिएको छ।',
  },
  [ErrorCode.DUPLICATE_ACCOUNT]: {
    status: HttpStatus.CONFLICT,
    message: 'An account with this email already exists.',
    messageNe: 'यो इमेलमा पहिले नै खाता अवस्थित छ।',
  },
  [ErrorCode.PROVIDER_DISABLED]: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    message: 'This earning provider is currently unavailable.',
    messageNe: 'यो सेवा प्रदायक हाल उपलब्ध छैन।',
  },
  [ErrorCode.OFFER_UNAVAILABLE]: {
    status: HttpStatus.NOT_FOUND,
    message: 'The requested offer is no longer available.',
    messageNe: 'अनुरोध गरिएको अफर अब उपलब्ध छैन।',
  },
  [ErrorCode.NOT_FOUND]: {
    status: HttpStatus.NOT_FOUND,
    message: 'Requested resource was not found.',
    messageNe: 'अनुरोध गरिएको विवरण फेला परेन।',
  },
  [ErrorCode.FORBIDDEN]: {
    status: HttpStatus.FORBIDDEN,
    message: 'You do not have permission to perform this action.',
    messageNe: 'तपाईंसँग यो कार्य गर्ने अनुमति छैन।',
  },
  [ErrorCode.VALIDATION_ERROR]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Request validation failed.',
    messageNe: 'अनुरोध डेटा मान्य छैन।',
  },
  [ErrorCode.INTERNAL_ERROR]: {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    message: 'An unexpected error occurred. Please try again later.',
    messageNe: 'अप्रत्याशित त्रुटि देखा पर्‍यो। कृपया पछि पुन: प्रयास गर्नुहोस्।',
  },
  [ErrorCode.ACCOUNT_NOT_ACTIVE]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Your account is not active. Please contact support.',
    messageNe: 'तपाईंको खाता सक्रिय छैन। कृपया सपोर्टसँग सम्पर्क गर्नुहोस्।',
  },
  [ErrorCode.MISSION_EXPIRED]: {
    status: HttpStatus.GONE,
    message: 'This mission is no longer available.',
    messageNe: 'यो मिशन अब उपलब्ध छैन।',
  },
  [ErrorCode.NOT_STARTED]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Mission progress not found. Start the mission first.',
    messageNe: 'मिशन प्रगति फेला परेन। पहिले मिशन सुरु गर्नुहोस्।',
  },
  [ErrorCode.NOT_COMPLETED]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Mission target not yet reached. Complete the requirements first.',
    messageNe: 'मिशन लक्ष्य पुरा भएको छैन। पहिले आवश्यकताहरू पूरा गर्नुहोस्।',
  },
  [ErrorCode.INVALID_INCREMENT]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Invalid progress increment value.',
    messageNe: 'अमान्य प्रगति वृद्धि मान।',
  },
  [ErrorCode.INVALID_WEIGHT_CONFIG]: {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    message: 'Spin wheel weight configuration is invalid.',
    messageNe: 'स्पिन ह्वील वजन कन्फिगरेसन अमान्य छ।',
  },
  [ErrorCode.INVALID_REFERRAL_CODE]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'This referral code is not valid.',
    messageNe: 'यो रेफरल कोड मान्य छैन।',
  },
  [ErrorCode.SELF_REFERRAL]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'You cannot use your own referral code.',
    messageNe: 'तपाईं आफ्नै रेफरल कोड प्रयोग गर्न सक्नुहुन्न।',
  },
  [ErrorCode.ALREADY_REFERRED]: {
    status: HttpStatus.CONFLICT,
    message: 'A referral code has already been applied to this account.',
    messageNe: 'यो खातामा पहिले नै रेफरल कोड लागू गरिएको छ।',
  },
  [ErrorCode.REFERRALS_DISABLED]: {
    status: HttpStatus.FORBIDDEN,
    message: 'Referrals are currently unavailable.',
    messageNe: 'रेफरल हाल उपलब्ध छैन।',
  },
  [ErrorCode.WITHDRAWAL_IN_PROGRESS]: {
    status: HttpStatus.CONFLICT,
    message: 'You already have a withdrawal in progress.',
    messageNe: 'तपाईंको एउटा निकासी पहिले नै प्रक्रियामा छ।',
  },
  [ErrorCode.OTP_INVALID]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The verification code is incorrect.',
    messageNe: 'प्रमाणीकरण कोड गलत छ।',
  },
  [ErrorCode.OTP_EXPIRED]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The verification code has expired. Please request a new one.',
    messageNe: 'प्रमाणीकरण कोडको म्याद सकियो। कृपया नयाँ कोड माग्नुहोस्।',
  },
  [ErrorCode.PHONE_IN_USE]: {
    status: HttpStatus.CONFLICT,
    message: 'This phone number is already verified on another account.',
    messageNe: 'यो फोन नम्बर अर्को खातामा पहिले नै प्रमाणित छ।',
  },
};
