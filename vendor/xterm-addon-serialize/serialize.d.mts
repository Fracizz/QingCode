export declare class SerializeAddon {
  activate(terminal: unknown): void
  serialize(options?: { scrollback?: number }): string
  dispose(): void
}
