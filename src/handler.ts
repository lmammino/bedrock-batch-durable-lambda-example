// Extracts purchase orders from free-form supplier emails with Claude on Bedrock batch inference
// (half the on-demand price), orchestrated by a Lambda durable function.
//
// Input:  s3://$BUCKET/<inputKey>, one {"id": "...", "text": "<email body>"} per line
// Output: s3://$BUCKET/runs/<runId>/results.jsonl, one order per email, marked ok or review
import { type DurableContext, withDurableExecution } from '@aws/durable-execution-sdk-js'
import {
  BedrockClient,
  CreateModelInvocationJobCommand,
  GetModelInvocationJobCommand,
} from '@aws-sdk/client-bedrock'
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime'
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'

const BUCKET = process.env.BUCKET ?? ''
const MODEL_ID = process.env.MODEL_ID ?? '' // an inference profile, e.g. eu.anthropic.claude-...
const BATCH_ROLE_ARN = process.env.BATCH_ROLE_ARN ?? '' // the role Bedrock assumes to read/write S3

const MIN_BATCH_RECORDS = 100 // Bedrock rejects smaller batch jobs
const TERMINAL = new Set(['Completed', 'PartiallyCompleted', 'Failed', 'Stopped', 'Expired'])

const s3 = new S3Client({})
const bedrock = new BedrockClient({})
const runtime = new BedrockRuntimeClient({})

interface Event {
  runId: string // letters, digits and dashes: it ends up in the job name
  inputKey: string
}
interface Email {
  id: string
  text: string
}
interface Order {
  supplier: string
  orderNumber: string | null
  currency: string
  deliveryDate: string | null
  lines: { sku: string | null; description: string; quantity: number; unitPrice: number }[]
  total: number
}
interface OutputRecord {
  recordId: string
  modelOutput?: { content: { text: string }[] }
  error?: { errorMessage?: string }
}

// --- S3 helpers -------------------------------------------------------------

const getText = async (key: string) =>
  (await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))).Body?.transformToString() ??
  ''
const putText = (key: string, body: string) =>
  s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body }))
const listKeys = async (prefix: string) =>
  ((await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }))).Contents ?? [])
    .map((o) => o.Key ?? '')
    .filter(Boolean)
const parseJsonl = <T>(text: string): T[] =>
  text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T)

// --- The model request, identical for batch and on demand -------------------

const buildRequest = (text: string) => ({
  anthropic_version: 'bedrock-2023-05-31',
  max_tokens: 2000,
  system: `Extract the purchase order from the supplier email. The email may quote earlier messages:
the latest correction wins. Answer only with JSON of this shape:
{"supplier": string, "orderNumber": string | null, "currency": "ISO 4217 code",
 "deliveryDate": "YYYY-MM-DD" | null,
 "lines": [{"sku": string | null, "description": string, "quantity": number, "unitPrice": number}],
 "total": number}`,
  messages: [{ role: 'user', content: text }],
})

// --- Deterministic checks: the model extracts, code decides what to trust ---

function check(order: Order): string[] {
  const failed: string[] = []
  const sum = order.lines.reduce((n, l) => n + l.quantity * l.unitPrice, 0)
  if (order.lines.length === 0) failed.push('no lines')
  if (Math.abs(sum - order.total) > 0.01) failed.push('lines do not add up to total')
  if (!/^[A-Z]{3}$/.test(order.currency)) failed.push('bad currency')
  if (order.deliveryDate && Number.isNaN(Date.parse(order.deliveryDate))) failed.push('bad date')
  return failed
}

// --- The workflow -----------------------------------------------------------

export const handler = withDurableExecution(async (event: Event, ctx: DurableContext) => {
  const dir = `runs/${event.runId}`

  // 1. Write one batch record per email. The data stays in S3: the checkpoint holds only a count.
  const records = await ctx.step('prepare', async () => {
    const emails = parseJsonl<Email>(await getText(event.inputKey))
    const lines = emails.map((e) =>
      JSON.stringify({ recordId: e.id, modelInput: buildRequest(e.text) }),
    )
    await putText(`${dir}/input/records.jsonl`, `${lines.join('\n')}\n`)
    return emails.length
  })

  if (records >= MIN_BATCH_RECORDS) {
    // 2a. Submit the job. The deterministic name doubles as idempotency token, so if a retried
    // step repeats the call, Bedrock ignores it instead of starting (and billing) a second job.
    const jobArn = await ctx.step('submit', async () => {
      const name = `orders-${event.runId}`.slice(0, 63)
      const res = await bedrock.send(
        new CreateModelInvocationJobCommand({
          jobName: name,
          clientRequestToken: name,
          roleArn: BATCH_ROLE_ARN,
          modelId: MODEL_ID,
          inputDataConfig: {
            s3InputDataConfig: { s3Uri: `s3://${BUCKET}/${dir}/input/`, s3InputFormat: 'JSONL' },
          },
          outputDataConfig: { s3OutputDataConfig: { s3Uri: `s3://${BUCKET}/${dir}/output/` } },
          timeoutDurationInHours: 24,
        }),
      )
      if (!res.jobArn) {
        throw new Error('Bedrock returned no job ARN')
      }
      return res.jobArn
    })

    // 3a. Poll until the job is done. Between two polls the function is suspended: no invocation
    // runs and no Lambda compute is billed, even if the job takes hours.
    const job = await ctx.waitForCondition(
      'wait-for-job',
      async () => {
        const res = await bedrock.send(new GetModelInvocationJobCommand({ jobIdentifier: jobArn }))
        const status = res.status ?? 'Unknown'
        return { status, done: TERMINAL.has(status) }
      },
      {
        initialState: { status: 'Submitted', done: false },
        waitStrategy: (state, attempt) =>
          state.done
            ? { shouldContinue: false }
            : { shouldContinue: true, delay: { seconds: attempt <= 10 ? 60 : 300 } },
      },
    )
    // Failed, Stopped or Expired: there is nothing (or nothing reliable) to collect.
    if (job.status !== 'Completed' && job.status !== 'PartiallyCompleted') {
      throw new Error(`Batch job ${jobArn} ended as ${job.status}`)
    }
  } else {
    // 2b. Too few records for a batch job: call the model directly, and write the answers in the
    // same format a batch job would, so the next step does not care which path made them.
    await ctx.step('on-demand', async () => {
      const input = parseJsonl<{ recordId: string; modelInput: unknown }>(
        await getText(`${dir}/input/records.jsonl`),
      )
      const lines: string[] = []
      for (const r of input) {
        try {
          const res = await runtime.send(
            new InvokeModelCommand({
              modelId: MODEL_ID,
              contentType: 'application/json',
              body: JSON.stringify(r.modelInput),
            }),
          )
          const modelOutput = JSON.parse(Buffer.from(res.body).toString('utf8'))
          lines.push(JSON.stringify({ recordId: r.recordId, modelOutput }))
        } catch (err) {
          lines.push(
            JSON.stringify({ recordId: r.recordId, error: { errorMessage: String(err) } }),
          )
        }
      }
      await putText(`${dir}/output/direct/records.jsonl.out`, `${lines.join('\n')}\n`)
    })
  }

  // 4. Parse and check the answers. Batch output lands in output/<job id>/records.jsonl.out, in
  // no particular order. A failed record is an error line; an unprocessed one is missing.
  return ctx.step('collect', async () => {
    const results: string[] = []
    const count = { ok: 0, review: 0, failed: 0 }
    const seen = new Set<string>()
    for (const key of (await listKeys(`${dir}/output/`)).filter((k) => k.endsWith('.jsonl.out'))) {
      for (const r of parseJsonl<OutputRecord>(await getText(key))) {
        seen.add(r.recordId)
        const text = r.modelOutput?.content[0]?.text
        let order: Order | undefined
        try {
          order = text ? (JSON.parse(text) as Order) : undefined
        } catch {
          order = undefined // not JSON: counts as failed, like an error record
        }
        if (!order) {
          count.failed++
          results.push(JSON.stringify({ id: r.recordId, status: 'failed', error: r.error }))
          continue
        }
        const checksFailed = check(order)
        const status = checksFailed.length ? 'review' : 'ok'
        count[status]++
        results.push(JSON.stringify({ id: r.recordId, status, checksFailed, order }))
      }
    }
    // Records with no output line at all (e.g. a job that timed out as PartiallyCompleted).
    for (const { recordId } of parseJsonl<{ recordId: string }>(
      await getText(`${dir}/input/records.jsonl`),
    )) {
      if (!seen.has(recordId)) {
        count.failed++
        results.push(JSON.stringify({ id: recordId, status: 'failed', error: 'no output' }))
      }
    }
    await putText(`${dir}/results.jsonl`, `${results.join('\n')}\n`)
    return { records, ...count }
  })
})
