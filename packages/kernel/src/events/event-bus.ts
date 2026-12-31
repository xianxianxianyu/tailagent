import type { KernelEvent } from "../types.ts";

export type KernelEventListener = (event: KernelEvent) => void;

export class KernelEventBus {
  private readonly listeners = new Set<KernelEventListener>();

  subscribe(listener: KernelEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: KernelEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber exceptions so one bad consumer never stalls the bus.
      }
    }
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}
