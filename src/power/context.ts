import type { PowerPoint } from './stats';
import type { PowerSource } from './tools';
import type { PowerWindow } from './window';

export interface PowerContext {
  points(): readonly PowerPoint[];
  source(): string;
  current(): PowerSource;
  isReplay(): boolean;
  clearCapture(): void;
  subscribe(fn: () => void): () => void;
  range(): [number, number] | null;
  select(range: [number, number] | null): void;
  clearSelection(): void;
  setView(bounds: [number, number] | null): void;
  window(): PowerWindow | null;
  setWindow(choice: PowerWindow): void;
  open(tab: string): void;
  save(): Promise<void>;
  exportCsv(): void;
  load(points: PowerPoint[], name: string, range?: [number, number] | null): void;
  resume(): void;
}
