import { IncomingMessage } from 'http';

/**
 * Extracts real client IP behind Cloudflare, Nginx, or AWS ALB proxies.
 */
export function extractClientIp(req: IncomingMessage | Record<string, any>): string {
  const headers = (req as any)?.headers || {};

  const cfIp = headers['cf-connecting-ip'];
  if (cfIp) return String(cfIp).split(',')[0].trim();

  const realIp = headers['x-real-ip'];
  if (realIp) return String(realIp).split(',')[0].trim();

  const forwarded = headers['x-forwarded-for'];
  if (forwarded) return String(forwarded).split(',')[0].trim();

  return (req as any)?.ip || (req as any)?.socket?.remoteAddress || 'unknown';
}
