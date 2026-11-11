// Test harness: make the CLI believe it runs on an interactive TTY.
// The production CLI always reads the real process streams; this file is only
// spawned by tests so the normal management path can be exercised on CI.
Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
await import('../../src/cli.ts');
