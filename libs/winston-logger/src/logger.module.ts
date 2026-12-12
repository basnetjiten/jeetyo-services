import { Global, Module } from '@nestjs/common';
import { WinstonModule } from 'nest-winston';
import * as winston from 'winston';
import 'winston-daily-rotate-file';
import { RequestLoggerMiddleware } from './middleware/request-logger.middleware';

@Global()
@Module({
  imports: [
    WinstonModule.forRoot({
      transports: [
        new winston.transports.Console({
          format: winston.format.combine(
            winston.format.colorize(),
            winston.format.timestamp(),
            winston.format.printf(({ level, message, timestamp }) => {
              return `${String(timestamp)} [${level}]: ${String(message)}`;
            }),
          ),
        }),
        ...(process.env.NODE_ENV !== 'test'
          ? [
              new winston.transports.DailyRotateFile({
                filename: 'logs/application-%DATE%.log',
                datePattern: 'YYYY-MM-DD',
                zippedArchive: true,
                maxSize: '20m',
                maxFiles: '14d',
                format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
              }),
            ]
          : []),
      ],
    }),
  ],
  providers: [RequestLoggerMiddleware],
  exports: [WinstonModule, RequestLoggerMiddleware],
})
export class LoggerModule {}
