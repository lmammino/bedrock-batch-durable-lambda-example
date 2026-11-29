# Bedrock batch inference, orchestrated with Lambda durable functions

Companion code for the article
[Orchestrating Bedrock batch inference with Lambda durable functions](https://loige.co/orchestrating-bedrock-batch-inference-with-lambda-durable-functions).

One durable Lambda function extracts structured purchase orders from free-form supplier emails
with Claude on [Amazon Bedrock batch inference](https://docs.aws.amazon.com/bedrock/latest/userguide/batch-inference.html),
at half the on-demand price:

1. **`prepare`** turns the input emails into a batch JSONL file in S3.
2. **`submit`** creates the Bedrock batch job. The job name doubles as the idempotency token, so
   if a retried step repeats the call, Bedrock ignores it instead of starting a second job.
3. **`wait-for-job`** polls the job with `waitForCondition`. Between polls the function is
   suspended: no invocation runs and no Lambda compute is billed, even if the job takes hours.
   If the job ends `Failed`, `Stopped` or `Expired`, the run fails instead of reporting an
   empty success.
4. **`on-demand`** replaces steps 2 and 3 when there are fewer than 100 records (Bedrock rejects
   smaller batch jobs). It writes the answers in the same format a batch job would.
5. **`collect`** parses every answer, runs deterministic checks (lines add up to the total, valid
   currency and date) and marks each order `ok`, `review` or `failed`. Records the job never
   processed (a `PartiallyCompleted` job ran out of time) are `failed` too.

## Layout

| Path                       | What it is                                                              |
| -------------------------- | ----------------------------------------------------------------------- |
| `src/handler.ts`           | The durable function: the whole workflow (the listing in the article)  |
| `infra/`                   | The CDK stack: work bucket, the role Bedrock assumes, the function      |
| `test/handler.test.ts`     | Runs the real handler in the durable SDK's local runner, replays included |
| `test/fakes.ts`            | In-memory S3 and Bedrock (batch jobs and on-demand calls)              |
| `scripts/emails.ts`        | Generates messy fake supplier emails and the orders they contain       |
| `scripts/generate-emails.ts` | Writes those emails to a JSONL file you can upload                   |

## Requirements

- Node.js 24 or later and pnpm (`corepack enable` gives you the version in `package.json`).
- For deploying: an AWS account, credentials for it, a [CDK-bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html)
  region, and access to a model that **supports batch inference** on Bedrock (check its model
  card: not every model does).

```sh
pnpm install
```

## Run the tests (no AWS needed)

```sh
pnpm test
pnpm typecheck
```

The tests run `src/handler.ts` unchanged inside `LocalDurableTestRunner`, with AWS replaced by
in-memory fakes ([aws-sdk-client-mock](https://github.com/m-radzikowski/aws-sdk-client-mock)).
With `skipTime: true` the polling waits finish at once, but the function is still suspended
and replayed, so the tests check what matters for your bill:

- 150 emails go through **one** batch job, even though the handler runs several times.
- Results are matched by `recordId` although the fake Bedrock returns them out of order, and an
  error record or a misread total ends up as `failed` or `review` instead of breaking the run.
- Records a `PartiallyCompleted` job never processed are reported as `failed`, and an
  `Expired` job fails the run.
- 20 emails skip batch and make exactly 20 on-demand calls.

The test script uses `--test-isolation=none`: with the default per-file subprocess, the
`node:test` runner stops reporting the durable tests after the first wait.

## Deploy

The stack defaults to Claude Opus 5 through the `eu` cross-region inference profile. Override
either with CDK context:

```sh
pnpm run deploy                                     # anthropic.claude-opus-5, eu profile
pnpm run deploy -c inferenceProfile=us              # a different geography
pnpm run deploy -c modelId=anthropic.<another-model> # a different model (it must support batch)
```

The outputs are the bucket name and the ARN of the `live` alias. A durable function can't be
invoked by its bare name, so always use the alias.

## Run it

```sh
# 150 emails: enough for the batch path (100 records minimum). Fewer than 100 go on demand.
pnpm generate 150 emails.jsonl
aws s3 cp emails.jsonl s3://<BucketName>/input/emails.jsonl

aws lambda invoke \
  --function-name <FunctionArn> \
  --invocation-type Event \
  --cli-binary-format raw-in-base64-out \
  --payload '{"runId":"run-01","inputKey":"input/emails.jsonl"}' \
  /dev/null
```

Use a new `runId` for every run (letters, digits and dashes: it ends up in the job name). The
results appear at `s3://<BucketName>/runs/<runId>/results.jsonl` when the run finishes. A batch
job takes from minutes to hours; Bedrock gives no SLA.

```sh
aws s3 cp s3://<BucketName>/runs/run-01/results.jsonl -
```

Everything a run writes lives under `runs/<runId>/` and expires after 30 days.

## Cost

You pay for the tokens (batch at 50% of the on-demand price for the models that support it), a
few seconds of Lambda compute per invocation, durable operations and checkpoint storage, and S3.
While the function waits for the batch job it is suspended, so no Lambda compute is billed. A run of 150 short emails costs cents, but check the
[Bedrock pricing](https://aws.amazon.com/bedrock/pricing/) for your model before running large
inputs.

## Clean up

```sh
pnpm run destroy
```

The bucket and everything in it are deleted with the stack.

## What this example leaves out

It is deliberately small. A real pipeline would add:

- **Chunking and several jobs**: one step per chunk of input, a 1-second `ctx.wait` every few
  steps so no invocation runs into the timeout, and jobs split under the size quotas.
- **Escalation passes**: retry the `review` items with a bigger or better request.
- **Schema validation** of the model's JSON (or tool use with a JSON schema), and pagination of
  `ListObjectsV2` beyond 1,000 output files.
- **Concurrency** for the on-demand calls.

The article covers these patterns.

## License

[MIT](LICENSE)
