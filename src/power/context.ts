import type { PowerPoint } from './stats';
import type { PowerSource } from './tools';

export interface PowerContext {
  points(): readonly PowerPoint[];
  source(): string;
  current(): PowerSource;
  subscribe(fn: () => void): () => void;
  range(): [number, number] | null;
  select(range: [number, number] | null): void;
  open(tab: string): void;
  save(): Promise<void>;
  exportCsv(): void;
  load(points: PowerPoint[], name: string, range?: [number, number] | null): void;
  resume(): void;
}
