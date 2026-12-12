import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as admin from 'firebase-admin';
import type { MulticastMessage } from 'firebase-admin/messaging';

/**
 * FCM push sender:
 * - Firebase credentials are optional; when missing, sends are skipped (isEnabled() = false).
 * - Returns per-token results so callers can deactivate dead tokens.
 * - Never throws on send failure; the notification queue worker decides retries.
 */
export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export interface PushSendResult {
  successCount: number;
  failureCount: number;
  /** Tokens FCM reported as permanently invalid; deactivate them. */
  invalidTokens: string[];
  error?: string;
}

const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

@Injectable()
export class FcmService {
  private readonly logger = new Logger(FcmService.name);
  private enabled = false;

  constructor(private readonly configService: ConfigService) {
    try {
      const projectId = this.configService.get<string>('FIREBASE_PROJECT_ID');
      const clientEmail = this.configService.get<string>('FIREBASE_CLIENT_EMAIL');
      const privateKey = this.configService
        .get<string>('FIREBASE_PRIVATE_KEY')
        ?.replace(/\\n/g, '\n');

      if (projectId && clientEmail && privateKey?.includes('BEGIN PRIVATE KEY')) {
        if (!admin.apps.length) {
          admin.initializeApp({
            credential: admin.credential.cert({ projectId, clientEmail, privateKey }),
          });
        }
        this.enabled = true;
        this.logger.log('Firebase Admin SDK initialized.');
      } else {
        this.logger.warn('Firebase credentials missing; push delivery disabled.');
      }
    } catch (error: any) {
      this.logger.error(`Failed to initialize Firebase Admin SDK: ${error?.message || error}`);
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  async sendPushNotifications(tokens: string[], payload: PushPayload): Promise<PushSendResult> {
    const validTokens = [
      ...new Set((tokens || []).filter((t) => typeof t === 'string' && t.trim().length > 0)),
    ];
    if (!validTokens.length) {
      return { successCount: 0, failureCount: 0, invalidTokens: [], error: 'NO_TOKENS' };
    }
    if (!this.enabled) {
      return {
        successCount: 0,
        failureCount: validTokens.length,
        invalidTokens: [],
        error: 'PUSH_NOT_CONFIGURED',
      };
    }

    // FCM requires all data values to be strings
    const data: Record<string, string> = {};
    for (const [key, value] of Object.entries(payload.data || {})) {
      if (value === undefined || value === null) continue;
      data[key] = typeof value === 'string' ? value : JSON.stringify(value);
    }

    const message: MulticastMessage = {
      tokens: validTokens,
      data,
      notification: { title: payload.title, body: payload.body },
      android: {
        priority: 'high',
        notification: { sound: 'default', defaultSound: true },
      },
      apns: { payload: { aps: { sound: 'default', badge: 1 } } },
      webpush: {
        headers: { Urgency: 'high' },
        notification: { title: payload.title, body: payload.body, silent: false },
      },
    };

    try {
      const response = await admin.messaging().sendEachForMulticast(message);
      const invalidTokens: string[] = [];
      response.responses.forEach((resp, idx) => {
        if (resp.success) return;
        const code = resp.error?.code || '';
        if (INVALID_TOKEN_CODES.has(code)) invalidTokens.push(validTokens[idx]);
        this.logger.warn(`FCM failure for token #${idx}: ${code} - ${resp.error?.message}`);
      });

      this.logger.log(
        `FCM push dispatched: ${response.successCount} ok, ${response.failureCount} failed.`,
      );
      return {
        successCount: response.successCount,
        failureCount: response.failureCount,
        invalidTokens,
      };
    } catch (error: any) {
      const msg = error?.message || String(error);
      this.logger.error(`Error sending push notification: ${msg}`);
      return { successCount: 0, failureCount: validTokens.length, invalidTokens: [], error: msg };
    }
  }
}
