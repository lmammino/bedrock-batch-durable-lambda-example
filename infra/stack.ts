// Everything the example needs: a bucket for inputs, batch files and results, the role Bedrock
// assumes to read and write that bucket, and the durable Lambda function that runs the workflow.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as cdk from 'aws-cdk-lib'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs'
import * as s3 from 'aws-cdk-lib/aws-s3'
import type { Construct } from 'constructs'

export interface BatchStackProps extends cdk.StackProps {
  /** Foundation model id without the geography prefix. It must support batch inference. */
  modelId: string
  /** Geography prefix of the cross-region inference profile, e.g. "eu" or "us". */
  inferenceProfile: string
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

export class BatchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: BatchStackProps) {
    super(scope, id, props)
    const profileId = `${props.inferenceProfile}.${props.modelId}`
    // An inference profile routes requests to several regions, so the policies need the profile
    // ARN *and* the foundation model ARN with a region wildcard.
    const modelArns = [
      `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/${profileId}`,
      `arn:aws:bedrock:*::foundation-model/${props.modelId}`,
    ]

    // An example stack: the bucket and its contents go away with `cdk destroy`.
    const bucket = new s3.Bucket(this, 'WorkBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ prefix: 'runs/', expiration: cdk.Duration.days(30) }],
    })

    // The role Bedrock assumes to read the input and write the output.
    const batchRole = new iam.Role(this, 'BatchRole', {
      assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: {
            'aws:SourceArn': `arn:aws:bedrock:${this.region}:${this.account}:model-invocation-job/*`,
          },
        },
      }),
    })
    bucket.grantReadWrite(batchRole, 'runs/*')
    batchRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['bedrock:InvokeModel'], resources: modelArns }),
    )

    const fn = new NodejsFunction(this, 'Workflow', {
      entry: join(ROOT, 'src', 'handler.ts'),
      depsLockFilePath: join(ROOT, 'pnpm-lock.yaml'),
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      timeout: cdk.Duration.minutes(15), // per invocation (Lambda allows up to 30)
      durableConfig: {
        // The whole execution, waits included: longer than the 24-hour batch job timeout.
        executionTimeout: cdk.Duration.hours(72),
        retentionPeriod: cdk.Duration.days(30),
      },
      environment: {
        BUCKET: bucket.bucketName,
        MODEL_ID: profileId,
        BATCH_ROLE_ARN: batchRole.roleArn,
        NODE_OPTIONS: '--enable-source-maps',
      },
      bundling: {
        format: OutputFormat.ESM,
        target: 'node24',
        sourceMap: true,
        // The Lambda runtime ships the AWS SDK.
        externalModules: ['@aws-sdk/*'],
      },
    })

    // Checkpoints and replay state for the durable execution.
    fn.role?.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName(
        'service-role/AWSLambdaBasicDurableExecutionRolePolicy',
      ),
    )
    bucket.grantReadWrite(fn)
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        // InvokeModel for the on-demand path (fewer than 100 records).
        actions: ['bedrock:InvokeModel'],
        resources: modelArns,
      }),
    )
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:CreateModelInvocationJob'],
        resources: [
          `arn:aws:bedrock:${this.region}:${this.account}:model-invocation-job/*`,
          ...modelArns,
        ],
      }),
    )
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:GetModelInvocationJob', 'bedrock:StopModelInvocationJob'],
        resources: [`arn:aws:bedrock:${this.region}:${this.account}:model-invocation-job/*`],
      }),
    )
    // The function hands the batch role to Bedrock when it creates a job.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [batchRole.roleArn],
        conditions: { StringEquals: { 'iam:PassedToService': 'bedrock.amazonaws.com' } },
      }),
    )

    // A durable function is invoked through a version or alias, never the bare function name.
    const alias = new lambda.Alias(this, 'LiveAlias', {
      aliasName: 'live',
      version: fn.currentVersion,
    })

    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName })
    new cdk.CfnOutput(this, 'FunctionArn', {
      value: alias.functionArn,
      description: 'Invoke this ARN (the live alias) to start a run',
    })
  }
}
