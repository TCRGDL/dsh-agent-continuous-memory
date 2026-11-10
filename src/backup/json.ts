/**
 * Small strict-JSON helpers shared by the archive verifier and the workspace
 * schema reader. They stay free of domain rules so both callers can use them
 * without a dependency cycle.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isCanonicalUtc(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return false;
  }
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

/**
 * JSON.parse keeps the last duplicate key silently. Manifests and workspace
 * files are trust boundaries, so reject duplicates instead of letting two
 * readers disagree.
 */
export function findDuplicateJsonKey(text: string): string | null {
  const containers: Array<{ object: boolean; keys: Set<string> }> = [];
  let i = 0;

  const skipWhitespace = (): void => {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
  };

  while (i < text.length) {
    const char = text[i]!;
    if (char === '"') {
      const start = i;
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\') i += 2;
        else if (text[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      const raw = text.slice(start, i);
      let decoded: string;
      try {
        decoded = JSON.parse(raw) as string;
      } catch {
        return null; // let JSON.parse report the real syntax error
      }

      let j = i;
      while (j < text.length && /\s/.test(text[j]!)) j += 1;
      if (text[j] !== ':') continue; // this string is a value, not a key

      const top = containers[containers.length - 1];
      if (top !== undefined && top.object) {
        if (top.keys.has(decoded)) return decoded;
        top.keys.add(decoded);
      }
      continue;
    }

    if (char === '{') {
      containers.push({ object: true, keys: new Set() });
      i += 1;
      continue;
    }
    if (char === '[') {
      containers.push({ object: false, keys: new Set() });
      i += 1;
      continue;
    }
    if (char === '}' || char === ']') {
      containers.pop();
      i += 1;
      continue;
    }
    i += 1;
  }
  return null;
}
