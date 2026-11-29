// Runs the real handler (src/handler.ts, unchanged) through the durable execution SDK's local
// runner: steps are checkpointed, the batch wait suspends the function, and the handler is
// replayed from the top in new invocations. AWS is replaced by the in-memory fakes in fakes.ts.
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'
import { LocalDurableTestRunner } from '@aws/durable-execution-sdk-js-testing'
import { generateEmails } from '../scripts/emails.ts'
import { installFakes } from './fakes.ts'

// The handler reads its configuration when the module loads.
process.env.BUCKET = 'test-bucket'
process.env.MODEL_ID = 'eu.anthropic.claude-opus-5'
process.env.BATCH_ROLE_ARN = 'arn:aws:iam::123456789012:role/batch'
const { handler } = await import('../src/handler.ts')

interface Summary {
  records: number
  ok: number
  review: number
  failed: number
}

/** Counts handler invocations: more than one means the function was suspended and replayed. */
function counting() {
  const state = { invocations: 0 }
  const lambda = handler as unknown as (event: unknown, context: unknown) => Promise<unknown>
  const counted = (event: unknown, context: unknown) => {
    state.invocations++
    return lambda(event, context)
  }
  return { state, handlerFunction: counted as never }
}

const toJsonl = (emails: { id: string; text: string }[]) =>
  `${emails.map(({ id, text }) => JSON.stringify({ id, text })).join('\n')}\n`

// skipTime: waits complete at once, so minutes of polling take milliseconds.
before(() => LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }))
after(() => LocalDurableTestRunner.teardownTestEnvironment())

describe('the workflow', () => {
  let fakes: ReturnType<typeof installFakes> | undefined
  afterEach(() => fakes?.restore())

  it('uses a batch job for 100 records or more, and survives the replays', async () => {
    const emails = generateEmails(150)
    const misread = new Set(['email-0010', 'email-0020', 'email-0030'])
    const broken = new Set(['email-0042'])
    fakes = installFakes({ emails, misread, broken, pollsBeforeDone: 3 })
    fakes.put('input/emails.jsonl', toJsonl(emails))

    const { state, handlerFunction } = counting()
    const runner = new LocalDurableTestRunner({ handlerFunction })
    const result = await runner.run({ payload: { runId: 'test-batch', inputKey: 'input/emails.jsonl' } })
    const summary = result.getResult() as Summary

    assert.deepEqual(summary, { records: 150, ok: 146, review: 3, failed: 1 })
    // One job, even though the handler ran several times: the submit step was not repeated.
    assert.equal(fakes.counters.submitCalls, 1)
    assert.equal(fakes.counters.jobsCreated, 1)
    assert.equal(fakes.counters.invokes, 0)
    assert.ok(state.invocations > 1, 'the batch wait must suspend the function and replay it')

    // Every record is in the results, matched by id although Bedrock returned them out of order.
    const results = fakes.objects
      .get('runs/test-batch/results.jsonl')
      ?.split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    assert.equal(results?.length, 150)
    const byId = new Map(results?.map((r) => [r.id, r]))
    for (const email of emails) {
      const r = byId.get(email.id)
      if (broken.has(email.id)) {
        assert.equal(r.status, 'failed')
      } else if (misread.has(email.id)) {
        assert.equal(r.status, 'review')
        assert.deepEqual(r.checksFailed, ['lines do not add up to total'])
      } else {
        assert.equal(r.status, 'ok', email.id)
        assert.deepEqual(r.order, email.expected)
      }
    }
  })

  it('marks records a partially completed job never processed as failed', async () => {
    const emails = generateEmails(120)
    const unprocessed = new Set(['email-0100', 'email-0110'])
    fakes = installFakes({ emails, unprocessed })
    fakes.put('input/emails.jsonl', toJsonl(emails))

    const runner = new LocalDurableTestRunner({ handlerFunction: counting().handlerFunction })
    const result = await runner.run({ payload: { runId: 'test-partial', inputKey: 'input/emails.jsonl' } })

    assert.deepEqual(result.getResult(), { records: 120, ok: 118, review: 0, failed: 2 })
    const missing = fakes.objects
      .get('runs/test-partial/results.jsonl')
      ?.split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((r) => r.error === 'no output')
      .map((r) => r.id)
    assert.deepEqual(missing?.sort(), [...unprocessed].sort())
  })

  it('fails the run when the batch job expires', async () => {
    const emails = generateEmails(120)
    fakes = installFakes({ emails, endsAs: 'Expired' })
    fakes.put('input/emails.jsonl', toJsonl(emails))

    const runner = new LocalDurableTestRunner({ handlerFunction: counting().handlerFunction })
    const result = await runner.run({ payload: { runId: 'test-expired', inputKey: 'input/emails.jsonl' } })

    assert.match(result.getError().errorMessage ?? '', /ended as Expired/)
    assert.equal(fakes.objects.has('runs/test-expired/results.jsonl'), false)
  })

  it('calls the model on demand below 100 records', async () => {
    const emails = generateEmails(20)
    fakes = installFakes({ emails, broken: new Set(['email-0007']) })
    fakes.put('input/small.jsonl', toJsonl(emails))

    const { handlerFunction } = counting()
    const runner = new LocalDurableTestRunner({ handlerFunction })
    const result = await runner.run({ payload: { runId: 'test-small', inputKey: 'input/small.jsonl' } })

    assert.deepEqual(result.getResult(), { records: 20, ok: 19, review: 0, failed: 1 })
    assert.equal(fakes.counters.jobsCreated, 0)
    assert.equal(fakes.counters.invokes, 20)
  })
})
