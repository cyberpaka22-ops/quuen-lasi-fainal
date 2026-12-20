import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { encryptJSON, decryptJSON, validateEncryptedJSON } = require('../bot/lib/nexaSecure.js');

const [command, inputArg, outputArg] = process.argv.slice(2);
const secret = process.env.NEXA_SECURE_KEY || '';

function printUsage() {
  console.error(
    [
      'NEXA-SECURE CLI',
      'Usage (set NEXA_SECURE_KEY in env first — never pass secrets as CLI args):',
      '  NEXA_SECURE_KEY="..." node scripts/nexa-secure.mjs encrypt <input.json> [output.json]',
      '  NEXA_SECURE_KEY="..." node scripts/nexa-secure.mjs decrypt <input.json> [output.json]',
      '  node scripts/nexa-secure.mjs validate <input.json>'
    ].join('\n')
  );
}

if (!command || !inputArg || !['encrypt', 'decrypt', 'validate'].includes(command)) {
  printUsage();
  process.exit(1);
}

const inputPath = path.resolve(process.cwd(), inputArg);
if (!fs.existsSync(inputPath)) {
  console.error(`File not found: ${inputPath}`);
  process.exit(1);
}

const rawText = fs.readFileSync(inputPath, 'utf8');
let parsed;
try {
  parsed = JSON.parse(rawText);
} catch {
  console.error('Input file is not valid JSON.');
  process.exit(1);
}

if (command === 'validate') {
  const result = validateEncryptedJSON(parsed);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.valid ? 0 : 1);
}

if (!secret) {
  console.error('Missing NEXA_SECURE_KEY environment variable.');
  process.exit(1);
}

try {
  const result = command === 'encrypt' ? encryptJSON(parsed, secret) : decryptJSON(parsed, secret);
  const outputText = `${JSON.stringify(result, null, 2)}\n`;
  if (outputArg) {
    const outPath = path.resolve(process.cwd(), outputArg);
    fs.writeFileSync(outPath, outputText, 'utf8');
    console.log(`${command === 'encrypt' ? 'Encrypted' : 'Decrypted'} JSON saved to ${outPath}`);
  } else {
    process.stdout.write(outputText);
  }
} catch (err) {
  console.error(err?.message || 'Operation failed.');
  process.exit(1);
}
