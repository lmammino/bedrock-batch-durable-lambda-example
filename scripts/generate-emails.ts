// Writes a JSONL file of fake supplier emails, the input format the handler expects.
//
//   node scripts/generate-emails.ts [count] [output file]
//   node scripts/generate-emails.ts 150 emails.jsonl
//
// Then upload it to the bucket the stack created:
//   aws s3 cp emails.jsonl s3://<bucket>/input/emails.jsonl
import { writeFileSync } from 'node:fs'
import { generateEmails } from './emails.ts'

const count = Number(process.argv[2] ?? 150)
const out = process.argv[3] ?? 'emails.jsonl'
if (!Number.isInteger(count) || count < 1) {
  console.error('usage: node scripts/generate-emails.ts [count] [output file]')
  process.exit(1)
}

const lines = generateEmails(count).map(({ id, text }) => JSON.stringify({ id, text }))
writeFileSync(out, `${lines.join('\n')}\n`)
console.log(
  `wrote ${count} emails to ${out} (${count >= 100 ? 'batch' : 'on-demand'} path: Bedrock batch needs at least 100 records)`,
)
