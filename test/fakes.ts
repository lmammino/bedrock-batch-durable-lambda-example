// In-memory fakes for S3, the Bedrock control plane (batch jobs) and the Bedrock runtime
// (on-demand calls). aws-sdk-client-mock patches every client instance, including the ones the
// handler creates at module level, so the handler under test is exactly the one we deploy.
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
import { mockClient } from 'aws-sdk-client-mock'
import type { Order, SampleEmail } from '../scripts/emails.ts'

export interface FakeOptions {
  emails: SampleEmail[]
  /** Emails the "model" misreads: it answers with a total that doesn't add up. */
  misread?: Set<string>
  /** Emails that come back as an error record (batch) or a failed call (on demand). */
  broken?: Set<string>
  /** Emails a batch job never gets to: missing from the output (the job ran out of time). */
  unprocessed?: Set<string>
  /** Polls that report InProgress before a batch job completes. */
  pollsBeforeDone?: number
  /** Force a final status with no output at all, e.g. 'Expired' or 'Failed'. */
  endsAs?: string
}

const bucketKey = (uri: string) => uri.replace(/^s3:\/\/[^/]+\//, '')

export function installFakes(options: FakeOptions) {
  const misread = options.misread ?? new Set()
  const broken = options.broken ?? new Set()
  const unprocessed = options.unprocessed ?? new Set()
  const pollsBeforeDone = options.pollsBeforeDone ?? 2
  const byText = new Map(options.emails.map((e) => [e.text, e]))

  const objects = new Map<string, string>()
  const jobs = new Map<string, { arn: string; inputUri: string; outputUri: string; polls: number }>()
  const counters = { submitCalls: 0, jobsCreated: 0, invokes: 0 }

  /** What the model answers for one request: the expected order, or a misread one. */
  const answer = (modelInput: { messages: { content: string }[] }) => {
    const email = byText.get(modelInput.messages[0].content)
    if (!email) {
      throw new Error('the fake model got an email it does not know')
    }
    const order: Order = misread.has(email.id)
      ? { ...email.expected, total: email.expected.total + 10 }
      : email.expected
    return { email, modelOutput: { content: [{ type: 'text', text: JSON.stringify(order) }] } }
  }

  // --- S3 ---
  const s3 = mockClient(S3Client)
  s3.on(GetObjectCommand).callsFake(async ({ Key }) => {
    const text = objects.get(Key)
    if (text === undefined) {
      throw Object.assign(new Error(`NoSuchKey: ${Key}`), { name: 'NoSuchKey' })
    }
    return { Body: { transformToString: async () => text } }
  })
  s3.on(PutObjectCommand).callsFake(async ({ Key, Body }) => {
    objects.set(Key, String(Body))
    return {}
  })
  s3.on(ListObjectsV2Command).callsFake(async ({ Prefix }) => ({
    Contents: [...objects.keys()].filter((k) => k.startsWith(Prefix)).map((Key) => ({ Key })),
  }))

  // --- Bedrock batch jobs ---
  const bedrock = mockClient(BedrockClient)
  bedrock.on(CreateModelInvocationJobCommand).callsFake(async (input) => {
    counters.submitCalls++
    // Like Bedrock, a repeated request with the same token does not create a second job.
    const existing = jobs.get(input.clientRequestToken)
    if (existing) {
      return { jobArn: existing.arn }
    }
    counters.jobsCreated++
    const arn = `arn:aws:bedrock:eu-west-1:123456789012:model-invocation-job/job${counters.jobsCreated}`
    jobs.set(input.clientRequestToken, {
      arn,
      inputUri: input.inputDataConfig.s3InputDataConfig.s3Uri,
      outputUri: input.outputDataConfig.s3OutputDataConfig.s3Uri,
      polls: 0,
    })
    return { jobArn: arn }
  })
  bedrock.on(GetModelInvocationJobCommand).callsFake(async ({ jobIdentifier }) => {
    const job = [...jobs.values()].find((j) => j.arn === jobIdentifier)
    if (!job) {
      throw new Error(`unknown job ${jobIdentifier}`)
    }
    job.polls++
    if (job.polls <= pollsBeforeDone) {
      return { status: 'InProgress' }
    }
    if (options.endsAs) {
      return { status: options.endsAs }
    }
    // Done: write the answers the way Bedrock does, in a folder named after the job, one
    // .jsonl.out per input file, plus a manifest. Records come back in a different order, a
    // failed record is an error line, and an unprocessed one is simply not there.
    const jobId = job.arn.split('/').pop()
    const inputPrefix = bucketKey(job.inputUri)
    const outputPrefix = `${bucketKey(job.outputUri)}${jobId}/`
    let total = 0
    for (const [key, text] of [...objects].filter(([k]) => k.startsWith(inputPrefix))) {
      const lines = text
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as { recordId: string; modelInput: never })
        .filter((record) => !unprocessed.has(record.recordId))
        .map((record) => {
          total++
          const { email, modelOutput } = answer(record.modelInput)
          return broken.has(email.id)
            ? { recordId: record.recordId, error: { errorCode: 400, errorMessage: 'broken' } }
            : { recordId: record.recordId, modelInput: record.modelInput, modelOutput }
        })
        .reverse()
      const name = key.slice(inputPrefix.length)
      objects.set(`${outputPrefix}${name}.out`, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
    }
    objects.set(`${outputPrefix}manifest.json.out`, JSON.stringify({ totalRecordCount: total }))
    // Record errors still end as Completed: PartiallyCompleted means some records never ran.
    return { status: unprocessed.size ? 'PartiallyCompleted' : 'Completed' }
  })

  // --- Bedrock on-demand calls ---
  const runtime = mockClient(BedrockRuntimeClient)
  runtime.on(InvokeModelCommand).callsFake(async ({ body }) => {
    counters.invokes++
    const { email, modelOutput } = answer(JSON.parse(String(body)))
    if (broken.has(email.id)) {
      throw Object.assign(new Error('the model call failed'), { name: 'ServiceUnavailableException' })
    }
    return { body: new TextEncoder().encode(JSON.stringify(modelOutput)) }
  })

  return {
    objects,
    counters,
    put: (key: string, text: string) => objects.set(key, text),
    restore() {
      s3.restore()
      bedrock.restore()
      runtime.restore()
    },
  }
}
