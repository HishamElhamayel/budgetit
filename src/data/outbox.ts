/**
 * Expenses on their way to the server.
 *
 * Logging an expense writes it here and returns, so the sheet closes at once and
 * works with no signal. Sending happens afterwards, oldest first, and repeats
 * until the server answers. Because the id is made here and the insert ignores
 * one it has already seen, sending twice is harmless — which is what makes it
 * safe to retry when a reply was lost rather than the request.
 *
 * Storage is the source of truth, not memory: it is re-read before every
 * change, so two open tabs add to one queue instead of overwriting each other's.
 */

import type { ExpenseInput } from '@/data/repository';
import { newId, nowIso } from '@/db/ids';
import { OfflineError } from '@/lib/connection';
import { kv } from '@/lib/kv';

export interface PendingExpense {
  id: string;
  createdAt: string;
  input: ExpenseInput;
  /** Set when the server refused it. It stays until the user retries or discards it. */
  error?: string;
}

type Entry =
  | ({ kind: 'create' } & PendingExpense)
  /** An undo that arrived after the expense had already been sent. */
  | { kind: 'delete'; id: string };

export interface OutboxTarget {
  createExpense(expense: PendingExpense): Promise<void>;
  deleteExpense(id: string): Promise<void>;
}

/** Codes that mean "this row can never be stored", as opposed to "not now". */
const REFUSED = /^(22|23)/;

export class Outbox {
  private readonly key: string;
  private readonly listeners = new Set<() => void>();
  private snapshot: Entry[];
  /** Used only when the browser won't store anything, so nothing is lost silently. */
  private storable = true;
  private sending: string | null = null;
  private flushing: Promise<boolean> | null = null;

  constructor(userId: string) {
    this.key = `budgetit:outbox:${userId}`;
    this.snapshot = this.read();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    const stop = kv.onExternalChange((key) => {
      if (key === this.key) {
        this.snapshot = this.read();
        listener();
      }
    });
    return () => {
      this.listeners.delete(listener);
      stop();
    };
  };

  /** Stable between changes, as `useSyncExternalStore` requires. */
  entries = (): Entry[] => this.snapshot;

  pending(): PendingExpense[] {
    return this.snapshot.filter((entry) => entry.kind === 'create');
  }

  isDeleted(id: string): boolean {
    return this.snapshot.some((entry) => entry.kind === 'delete' && entry.id === id);
  }

  add(input: ExpenseInput): string {
    const id = newId();
    this.write([...this.read(), { kind: 'create', id, createdAt: nowIso(), input }]);
    return id;
  }

  /** Take an expense back, whether or not it has been sent yet. */
  remove(id: string): void {
    const entries = this.read();
    const waiting = entries.some((entry) => entry.kind === 'create' && entry.id === id);
    if (waiting && this.sending !== id) {
      this.write(entries.filter((entry) => entry.id !== id));
    } else if (!entries.some((entry) => entry.kind === 'delete' && entry.id === id)) {
      this.write([...entries, { kind: 'delete', id }]);
    }
  }

  /** False when the expense is no longer waiting here, so the server has it. */
  update(id: string, input: Partial<ExpenseInput>): boolean {
    const entries = this.read();
    const waiting = entries.some((entry) => entry.kind === 'create' && entry.id === id);
    if (!waiting || this.sending === id) return false;
    this.write(
      entries.map((entry) =>
        entry.kind === 'create' && entry.id === id
          ? { ...entry, input: { ...entry.input, ...input }, error: undefined }
          : entry
      )
    );
    return true;
  }

  retry(id: string): void {
    this.update(id, {});
  }

  /** Resolves once nothing is mid-send. */
  async settled(): Promise<void> {
    await this.flushing;
  }

  clear(): void {
    this.write([]);
  }

  /** Send what is waiting. Resolves true when the server's data changed. */
  flush(target: OutboxTarget): Promise<boolean> {
    // One at a time. A second caller joins the run in progress, which picks up
    // whatever was added since it started.
    this.flushing ??= this.run(target).finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async run(target: OutboxTarget): Promise<boolean> {
    let changed = false;

    for (;;) {
      const next = this.read().find((entry) => entry.kind === 'delete' || !entry.error);
      if (!next) return changed;

      this.sending = next.id;
      try {
        if (next.kind === 'create') await target.createExpense(next);
        else await target.deleteExpense(next.id);
        this.drop(next);
        changed = true;
      } catch (error) {
        const code = causeCode(error);
        if (error instanceof OfflineError || !code || !REFUSED.test(code)) {
          // No network, or an expired session. Keep it and try again later.
          return changed;
        }
        if (next.kind === 'delete') {
          this.drop(next);
        } else {
          this.write(
            this.read().map((entry) =>
              entry.kind === 'create' && entry.id === next.id
                ? { ...entry, error: (error as Error).message }
                : entry
            )
          );
        }
      } finally {
        this.sending = null;
      }
    }
  }

  private drop(done: Entry): void {
    this.write(this.read().filter((entry) => entry.id !== done.id || entry.kind !== done.kind));
  }

  private read(): Entry[] {
    if (!this.storable) return this.snapshot;
    const stored = kv.get(this.key);
    if (!stored) return [];
    try {
      return JSON.parse(stored) as Entry[];
    } catch {
      return [];
    }
  }

  private write(entries: Entry[]): void {
    this.storable = kv.set(this.key, JSON.stringify(entries));
    this.snapshot = entries;
    for (const listener of this.listeners) listener();
  }
}

function causeCode(error: unknown): string | null {
  const cause = error instanceof Error ? (error.cause as { code?: string } | undefined) : undefined;
  return cause?.code || null;
}
