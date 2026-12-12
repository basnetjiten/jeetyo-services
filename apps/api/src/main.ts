import * as dotenv from 'dotenv';
dotenv.config({ path: './apps/api/.env' });

import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json, Request, Response } from 'express';
import helmet from 'helmet';
import { TrimPipe } from '@app/common';
import { AppModule } from './app.module';
import { ClusterService } from './cluster.service';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  const isProd = process.env.NODE_ENV === 'production';
  const rawUrls = process.env.FRONTEND_URLS || '';
  const allowedOrigins: (string | RegExp)[] = rawUrls
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (!isProd) {
    allowedOrigins.push(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/);
  }

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const allowed = allowedOrigins.some((o) =>
        o instanceof RegExp ? o.test(origin) : o === origin,
      );
      callback(null, allowed);
    },
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-Request-Id',
      'X-Signature',
      'Accept',
    ],
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  });

  app.use(helmet());
  app.use(json({ limit: '2mb' }));
  app.useGlobalPipes(new TrimPipe());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Jeetyo API')
    .setDescription('API-first NestJS + Supabase services for Jeetyo')
    .setVersion('1.0')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document);
  app
    .getHttpAdapter()
    .getInstance()
    .get('/openapi.json', (_req: Request, res: Response) => {
      res.json(document);
    });

  const port = Number(process.env.PORT || 3000);
  await app.listen(port);
  console.log(`Jeetyo API listening on port ${port}`);
}

ClusterService.clusterize(bootstrap);
