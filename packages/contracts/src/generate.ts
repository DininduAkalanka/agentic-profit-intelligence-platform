import { writeFileSync } from 'node:fs';
import { artifacts } from './documents.ts';

for (const [name, document] of Object.entries(artifacts)) {
  writeFileSync(new URL('../v1/' + name, import.meta.url), JSON.stringify(document, null, 2) + '\n');
}
