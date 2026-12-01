import { createEntry } from '../src/memory-repo/index.ts';

const [, , repo, n] = process.argv;
if (!repo || !n) {
  console.error('usage: add-entry-child.ts <repo> <n>');
  process.exit(2);
}
try {
  const entry = createEntry(repo, {
    title: `concurrent ${n}`,
    summary: `concurrent entry ${n}`,
    type: 'fact',
    scope: 'agent',
    body: `concurrent body ${n}`,
  });
  process.stdout.write(entry.meta.id);
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
