import * as cdk from 'aws-cdk-lib'
import { BatchStack } from './stack.ts'

const app = new cdk.App()

// Override with: cdk deploy -c modelId=... -c inferenceProfile=us
// The model must support batch inference on Bedrock: check its model card.
const modelId = app.node.tryGetContext('modelId') ?? 'anthropic.claude-opus-5'
const inferenceProfile = app.node.tryGetContext('inferenceProfile') ?? 'eu'

new BatchStack(app, 'BedrockBatchDurableExample', {
  modelId,
  inferenceProfile,
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
})
