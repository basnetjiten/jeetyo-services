import { Injectable } from '@nestjs/common';
import cluster from 'cluster';
import * as os from 'os';

const numCPUs = Math.max(1, os.cpus().length - 1);

@Injectable()
export class ClusterService {
  static clusterize(callback: () => void): void {
    if (process.env.NODE_ENV !== 'production') {
      callback();
      return;
    }

    if (cluster.isPrimary) {
      console.log(`Master process is running with PID: ${process.pid}`);
      console.log(`Forking ${numCPUs} workers...`);

      for (let i = 0; i < numCPUs; i++) {
        cluster.fork();
      }

      cluster.on('exit', (worker, code, signal) => {
        console.log(
          `Worker ${worker.process.pid} died (code=${code}, signal=${signal}). Reforking...`,
        );
        cluster.fork();
      });
    } else {
      callback();
    }
  }
}
