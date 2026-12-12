import { ArgumentMetadata, Injectable, PipeTransform } from '@nestjs/common';

@Injectable()
export class TrimPipe implements PipeTransform {
  transform(value: any, _metadata: ArgumentMetadata): any {
    if (!this.isPlainObject(value)) {
      return value;
    }
    return this.trimObject(value, new WeakSet());
  }

  private trimObject(obj: any, visited: WeakSet<object>): any {
    if (Array.isArray(obj)) {
      return obj.map((item) => this.trimObject(item, visited));
    }
    if (this.isPlainObject(obj)) {
      if (visited.has(obj)) {
        return obj;
      }
      visited.add(obj);

      return Object.keys(obj).reduce<Record<string, any>>((acc, key) => {
        const val = obj[key];
        acc[key] = typeof val === 'string' ? val.trim() : this.trimObject(val, visited);
        return acc;
      }, {});
    }
    return obj;
  }

  private isPlainObject(obj: any): boolean {
    return Boolean(obj && typeof obj === 'object' && obj.constructor === Object);
  }
}
