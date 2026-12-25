/** Run the app's own field parser over a text file and print the result. */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseDocument } = require('../../lib/textParser.js');

const text = readFileSync(process.argv[2], 'utf8');
const result = parseDocument(text, process.argv[3] || 'doc.pdf');
const fields = {};
for (const [key, entry] of Object.entries(result.fields)) fields[key] = entry.value;
process.stdout.write(
  JSON.stringify(
    {
      documentType: result.documentType,
      fieldCount: Object.keys(fields).length,
      fields,
      experiences: result.experiences.length,
      experienceList: result.experiences.map((item) => ({
        organization: item.organization,
        designation: item.designation,
        from: item.from,
        to: item.to
      }))
    },
    null,
    2
  )
);
