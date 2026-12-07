import { Debug } from "../utils";
import Deque = require("denque");

const debug = Debug("delayqueue");

export interface DelayQueueOptions {
  callback?: Function;
  timeout: number;
  onCancel?: Function;
}

interface DelayQueueEntry {
  item: Function;
  onCancel?: Function;
}

/**
 * Queue that runs items after specified duration
 */
export default class DelayQueue {
  private queues: { [key: string]: Deque<DelayQueueEntry> } = {};
  private timeouts: { [key: string]: NodeJS.Timeout | null } = {};
  private generation = 0;

  /**
   * Add a new item to the queue
   *
   * @param bucket bucket name
   * @param item function that will run later
   * @param options
   */
  push(bucket: string, item: Function, options: DelayQueueOptions): void {
    const callback = options.callback || process.nextTick;
    if (!this.queues[bucket]) {
      this.queues[bucket] = new Deque();
    }

    const queue = this.queues[bucket];
    queue.push({ item, onCancel: options.onCancel });

    if (!this.timeouts[bucket]) {
      const generation = this.generation;
      this.timeouts[bucket] = setTimeout(() => {
        callback(() => {
          if (this.generation !== generation) {
            return;
          }
          this.timeouts[bucket] = null;
          this.execute(bucket);
        });
      }, options.timeout);
    }
  }

  /**
   * Cancel all scheduled timers and drop any queued items.
   */
  clear(): void {
    this.generation += 1;
    for (const bucket of Object.keys(this.timeouts)) {
      const timer = this.timeouts[bucket];
      if (timer) {
        clearTimeout(timer);
        this.timeouts[bucket] = null;
      }
    }

    const queues = this.queues;
    this.queues = {};
    for (const bucket of Object.keys(queues)) {
      const queue = queues[bucket];
      if (!queue) {
        continue;
      }
      while (queue.length > 0) {
        const entry = queue.shift();
        if (entry && entry.onCancel) {
          entry.onCancel();
        }
      }
    }
  }

  private execute(bucket: string): void {
    const queue = this.queues[bucket];
    if (!queue) {
      return;
    }
    const { length } = queue;
    if (!length) {
      return;
    }
    debug("send %d commands in %s queue", length, bucket);

    this.queues[bucket] = null;
    while (queue.length > 0) {
      queue.shift().item();
    }
  }
}
