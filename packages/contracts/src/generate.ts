import { writeFileSync } from 'node:fs';
import { artifacts } from './documents.ts';
import { proposalVectors } from './proposal-vectors.ts';

for (const [name, document] of Object.entries(artifacts)) {
  writeFileSync(new URL('../v1/' + name, import.meta.url), JSON.stringify(document, null, 2) + '\n');
}
// The Python worker builds alone, so it gets its own copy of the shared proposal vectors.
writeFileSync(new URL('../../../services/intelligence/tests/proposal-contract-v1.json', import.meta.url),
  JSON.stringify(proposalVectors, null, 2) + '\n');
